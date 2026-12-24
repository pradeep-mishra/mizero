use crate::agent::compact::{RESERVE, compact, estimate};
use crate::agent::events::AgentEvent;
use crate::agent::status::{StatusInput, status_line};
use crate::jsnum::{js_number, normalize_numbers};
use crate::llm::retry::{EMPTY_TRIES, MAX_TRIES, RetryError, RetryInfo, random_jitter, with_retry};
use crate::llm::types::{
    ErrorKind, Finish, Message, Provider, ProviderError, Request, StreamEvent, ToolCall, ToolSpec,
};
use crate::nodecompat::push_joining_surrogates;
use crate::session::journal::{journal, now_ms};
use crate::session::store::{Meta, save_meta};
use crate::session::transcript::{insert_tool_result, last_good, reload, save_transcript};
use crate::tools::bash::{
    BashArgs, BashCtx, BashOutcome, parse_bash_args, run_bash, unless_exiting,
};
use serde_json::{Map, Value, json};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(25);
const CUT_OFF_NOTE: &str =
    "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped.";

#[derive(Default)]
pub struct Live {
    pub last_input: Option<f64>,
    pub input: f64,
    pub output: f64,
    pub cwd: PathBuf,
}

fn guarded_journal(dir: &Path, kind: &str, fields: Value) {
    unless_exiting(|| journal(dir, kind, fields));
}

pub struct Session {
    pub provider: Box<dyn Provider + Send>,
    pub model: Value,
    pub system: String,
    pub max_output_tokens: Value,
    pub context_window: f64,
    pub messages: Vec<Message>,
    pub dir: PathBuf,
    pub cwd: PathBuf,
    pub turn: u64,
    pub timeout_s: f64,
    pub max_chars: f64,
    pub key_var: Option<String>,
    pub last_input_tokens: Option<f64>,
    pub meta: Meta,
    pub live: Arc<Mutex<Live>>,
}

impl Session {
    pub fn publish(&self) {
        *self.live.lock().unwrap() = Live {
            last_input: self.last_input_tokens,
            input: self.meta.input_tokens,
            output: self.meta.output_tokens,
            cwd: self.cwd.clone(),
        };
    }
}

#[derive(Debug)]
pub enum AgentError {
    Provider(ProviderError),
    Io(String),
    Compaction(String),
    Aborted,
}

impl fmt::Display for AgentError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            AgentError::Provider(error) => write!(out, "{}", error_message(error)),
            AgentError::Io(message) | AgentError::Compaction(message) => write!(out, "{message}"),
            AgentError::Aborted => write!(out, "aborted"),
        }
    }
}

impl std::error::Error for AgentError {}

pub fn error_message(error: &ProviderError) -> String {
    let message = &error.message;
    match error.kind {
        ErrorKind::Auth => format!(
            "the provider refused the API key ({message}); set MIZERO_API_KEY or apiKey in ~/.mizero/config.json"
        ),
        ErrorKind::Retryable => format!(
            "{message} after {MAX_TRIES} tries; try again later, or check baseURL in ~/.mizero/config.json or MIZERO_BASE_URL"
        ),
        ErrorKind::Empty => format!(
            "the model returned an empty reply {EMPTY_TRIES} times; try again, or check model in ~/.mizero/config.json"
        ),
        ErrorKind::Overflow => {
            "the conversation is too long for the model; start a new run with a shorter prompt"
                .to_string()
        }
        ErrorKind::RejectedInput | ErrorKind::Fatal => format!(
            "the provider rejected the request ({message}); check model and baseURL in ~/.mizero/config.json"
        ),
    }
}

pub fn bash_spec() -> ToolSpec {
    ToolSpec {
        name: "bash".to_string(),
        description: "Run a bash command".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "command": { "type": "string" },
                "description": { "type": "string", "description": "5-10 words, for the UI" },
                "timeout_s": { "type": "integer", "description": "default 120" }
            },
            "required": ["command", "description"]
        }),
    }
}

struct Answer {
    content: String,
    reasoning: String,
    tool_calls: Vec<ToolCall>,
    finish: Finish,
    input: Option<f64>,
    output: f64,
}

fn fatal(message: &str) -> ProviderError {
    ProviderError {
        kind: ErrorKind::Fatal,
        status: None,
        retry_after_ms: None,
        message: message.to_string(),
    }
}

fn ask(
    session: &Session,
    abort: &Arc<AtomicBool>,
    emit: &dyn Fn(AgentEvent),
) -> Result<Answer, ProviderError> {
    guarded_journal(
        &session.dir,
        "request",
        json!({ "turn": session.turn, "messages": session.messages.len(), "tools": 1 }),
    );
    let receiver = session.provider.stream(Request {
        model: normalize_numbers(&session.model),
        system: session.system.clone(),
        messages: session.messages.clone(),
        tools: vec![bash_spec()],
        max_output_tokens: normalize_numbers(&session.max_output_tokens),
        abort: Arc::clone(abort),
    });
    let mut answer = Answer {
        content: String::new(),
        reasoning: String::new(),
        tool_calls: Vec::new(),
        finish: Finish::Other,
        input: None,
        output: 0.0,
    };
    loop {
        if abort.load(Ordering::SeqCst) {
            return Err(fatal("aborted"));
        }
        let event = match receiver.recv_timeout(POLL) {
            Ok(event) => event?,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        match event {
            StreamEvent::Text { delta } => {
                push_joining_surrogates(&mut answer.content, &delta);
                emit(AgentEvent::Text { delta });
            }
            StreamEvent::Reasoning { delta } => {
                push_joining_surrogates(&mut answer.reasoning, &delta);
                emit(AgentEvent::Reasoning { delta });
            }
            StreamEvent::ToolCall { call } => answer.tool_calls.push(call),
            StreamEvent::Usage {
                input,
                output,
                cached_input,
            } => {
                answer.input = Some(input.as_f64().unwrap_or(0.0));
                answer.output = output.as_f64().unwrap_or(0.0);
                let mut fields = Map::new();
                fields.insert("input".into(), input);
                fields.insert("output".into(), output);
                if let Some(cached) = cached_input {
                    fields.insert("cachedInput".into(), cached);
                }
                guarded_journal(&session.dir, "usage", Value::Object(fields));
            }
            StreamEvent::Done { finish } => answer.finish = finish,
        }
    }
    if answer.content.is_empty() && answer.tool_calls.is_empty() {
        return Err(ProviderError {
            kind: ErrorKind::Empty,
            status: None,
            retry_after_ms: None,
            message: "the model returned an empty reply".to_string(),
        });
    }
    Ok(answer)
}

fn save_transcript_and_meta(session: &mut Session, saved: &mut usize) -> Result<(), AgentError> {
    let io = |error: std::io::Error| AgentError::Io(error.to_string());
    session.meta.transcript_hash =
        save_transcript(&session.dir.join("transcript.json"), &session.messages).map_err(io)?;
    *saved = session.messages.len();
    save_meta(&session.dir, &session.meta).map_err(io)
}

fn reload_edits(session: &mut Session, saved: usize, notes: &mut Vec<Message>) -> bool {
    let Some(reloaded) = reload(
        &session.dir,
        &session.meta.transcript_hash,
        &session.messages,
        saved,
    ) else {
        return false;
    };
    session.messages = reloaded.messages;
    session.last_input_tokens = None;
    session.publish();
    notes.push(Message::User {
        content: reloaded.note,
    });
    true
}

fn repair(messages: &mut Vec<Message>) -> bool {
    let mut repaired = Vec::new();
    let mut index = 0;
    while index < messages.len() {
        let message = &messages[index];
        index += 1;
        let calls = match message.plain() {
            Message::Tool { .. } => continue,
            Message::Assistant {
                tool_calls: Some(calls),
                ..
            } => calls,
            _ => {
                repaired.push(message.clone());
                continue;
            }
        };
        repaired.push(message.clone());
        let mut ids: Vec<&str> = Vec::new();
        for call in calls {
            if !ids.contains(&call.id.as_str()) {
                ids.push(&call.id);
            }
        }
        while let Some(result) = messages.get(index) {
            let Message::Tool { tool_call_id, .. } = result.plain() else {
                break;
            };
            if let Some(at) = ids.iter().position(|id| id == tool_call_id) {
                ids.remove(at);
                repaired.push(result.clone());
            }
            index += 1;
        }
        repaired.extend(ids.into_iter().map(|id| Message::Tool {
            tool_call_id: id.to_string(),
            content: "[interrupted]".to_string(),
        }));
    }
    let changed = repaired != *messages;
    *messages = repaired;
    changed
}

fn note(content: String, cwd: &Path) -> BashOutcome {
    BashOutcome {
        cwd: cwd.to_path_buf(),
        content,
        fatal: None,
        exit: None,
        seconds: 0.0,
        killed: false,
        path: PathBuf::new(),
    }
}

fn run_tool(
    session: &mut Session,
    tool_call: &ToolCall,
    call: &mut u32,
    emit: &dyn Fn(AgentEvent),
    approve: Option<&dyn Fn(&str) -> bool>,
    abort: &Arc<AtomicBool>,
) -> Result<(String, BashOutcome), AgentError> {
    let parsed = parse_bash_args(&tool_call.arguments);
    let (description, command) = match &parsed {
        Ok(args) => (args.description.clone(), args.command.clone()),
        Err(_) => (String::new(), String::new()),
    };
    emit(AgentEvent::ToolStart {
        id: tool_call.id.clone(),
        description,
        command: command.clone(),
    });
    if tool_call.name != "bash" {
        let unknown = note(
            format!("error: unknown tool {}", tool_call.name),
            &session.cwd,
        );
        return Ok((command, unknown));
    }
    let args: BashArgs = match parsed {
        Ok(args) => args,
        Err(message) => {
            *call += 1;
            return Ok((command, note(message, &session.cwd)));
        }
    };
    if approve.is_some_and(|approve| !approve(&command)) {
        return Ok((command, note("[refused by user]".to_string(), &session.cwd)));
    }
    *call += 1;
    let ctx = BashCtx {
        session_dir: session.dir.clone(),
        cwd: session.cwd.clone(),
        turn: session.turn as u32,
        call: *call,
        timeout_s: session.timeout_s,
        max_chars: session.max_chars,
        key_var: session.key_var.clone().unwrap_or_default(),
        abort: Arc::clone(abort),
        parent_env: std::env::vars_os()
            .filter_map(|(name, value)| {
                Some((
                    name.into_string().ok()?,
                    value.to_string_lossy().into_owned(),
                ))
            })
            .collect(),
        clock: Box::new(now_ms),
    };
    let outcome = run_bash(args, &ctx);
    session.cwd = outcome.cwd.clone();
    session.publish();
    match outcome.fatal {
        Some(message) => Err(AgentError::Io(message)),
        None => Ok((command, outcome)),
    }
}

fn record_retry(dir: &Path, emit: &dyn Fn(AgentEvent), info: &RetryInfo) {
    let mut fields = Map::new();
    fields.insert("kind".into(), info.kind.as_str().into());
    fields.insert("attempt".into(), info.attempt.into());
    fields.insert("waitMs".into(), js_number(info.wait_ms));
    if let Some(status) = info.status {
        fields.insert("status".into(), status.into());
    }
    guarded_journal(dir, "retry", Value::Object(fields));
    emit(AgentEvent::Retry {
        kind: info.kind,
        attempt: info.attempt,
        wait_ms: info.wait_ms,
        status: info.status,
    });
}

fn summarize(
    session: &Session,
    abort: &Arc<AtomicBool>,
    emit: &dyn Fn(AgentEvent),
    messages: Vec<Message>,
) -> Result<String, AgentError> {
    let outcome = with_retry(
        || {
            let receiver = session.provider.stream(Request {
                model: normalize_numbers(&session.model),
                system: session.system.clone(),
                messages: messages.clone(),
                tools: Vec::new(),
                max_output_tokens: normalize_numbers(&session.max_output_tokens),
                abort: Arc::clone(abort),
            });
            let mut text = String::new();
            loop {
                if abort.load(Ordering::SeqCst) {
                    return Err(fatal("aborted"));
                }
                match receiver.recv_timeout(POLL) {
                    Ok(event) => {
                        if let StreamEvent::Text { delta } = event? {
                            push_joining_surrogates(&mut text, &delta);
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => return Ok(text),
                }
            }
        },
        &|| abort.load(Ordering::SeqCst),
        &mut random_jitter,
        &mut |wait_ms| sleep_unless_aborted(wait_ms, abort),
        &mut |info| record_retry(&session.dir, emit, info),
    );
    outcome.map_err(|error| match error {
        RetryError::Aborted => AgentError::Aborted,
        RetryError::Failed(_) if abort.load(Ordering::SeqCst) => AgentError::Aborted,
        RetryError::Failed(error) => AgentError::Provider(error),
    })
}

fn shrink(
    session: &mut Session,
    reason: &str,
    abort: &Arc<AtomicBool>,
    emit: &dyn Fn(AgentEvent),
    saved: &mut usize,
) -> Result<bool, AgentError> {
    let compacted = compact(&session.messages, session.context_window, &mut |messages| {
        summarize(session, abort, emit, messages)
    })?;
    let Some(compacted) = compacted else {
        return Ok(false);
    };
    session.messages = compacted.messages;
    session.last_input_tokens = None;
    session.publish();
    save_transcript_and_meta(session, saved)?;
    guarded_journal(
        &session.dir,
        "compact",
        json!({ "reason": reason, "before": compacted.before, "after": compacted.after }),
    );
    emit(AgentEvent::Notice {
        text: format!(
            "compacted the conversation: {} messages to {}",
            compacted.before, compacted.after
        ),
    });
    Ok(true)
}

fn submit_turns(
    session: &mut Session,
    text: &str,
    emit: &dyn Fn(AgentEvent),
    abort: &Arc<AtomicBool>,
    approve: Option<&dyn Fn(&str) -> bool>,
    saved: &mut usize,
    notes: &mut Vec<Message>,
) -> Result<String, AgentError> {
    let started = Instant::now();
    session.messages.push(Message::User {
        content: text.to_string(),
    });
    let mut reply = String::new();
    let mut can_revert = false;
    loop {
        let edited = reload_edits(session, *saved, notes);
        if repair(&mut session.messages) || edited {
            save_transcript_and_meta(session, saved)?;
        }
        let context = match session.last_input_tokens {
            Some(input) if input != 0.0 => input,
            _ => estimate(&session.system, &session.messages),
        };
        if context > session.context_window - RESERVE as f64
            && shrink(session, "threshold", abort, emit, saved)?
        {
            can_revert = false;
        }
        session.turn += 1;
        let mut tried: Vec<ErrorKind> = Vec::new();
        let answer = loop {
            let on_retry = |info: &RetryInfo| record_retry(&session.dir, emit, info);
            let outcome = with_retry(
                || ask(session, abort, emit),
                &|| abort.load(Ordering::SeqCst),
                &mut random_jitter,
                &mut |wait_ms| sleep_unless_aborted(wait_ms, abort),
                &mut { on_retry },
            );
            let error = match outcome {
                Ok(answer) => break answer,
                Err(RetryError::Aborted) => return Err(AgentError::Aborted),
                Err(RetryError::Failed(error)) => error,
            };
            if abort.load(Ordering::SeqCst) {
                return Err(AgentError::Aborted);
            }
            if tried.contains(&error.kind) {
                return Err(AgentError::Provider(error));
            }
            let revert = match (error.kind, error.status, can_revert) {
                (ErrorKind::RejectedInput, Some(status), true) => last_good(&session.dir)
                    .map_err(AgentError::Io)?
                    .map(|good| (good, status)),
                _ => None,
            };
            tried.push(error.kind);
            if revert.is_none()
                && !(error.kind == ErrorKind::Overflow
                    && shrink(session, "overflow", abort, emit, saved)?)
            {
                return Err(AgentError::Provider(error));
            }
            let mut fields = Map::new();
            fields.insert("kind".into(), error.kind.as_str().into());
            if let Some(status) = error.status {
                fields.insert("status".into(), status.into());
            }
            fields.insert("message".into(), error.message.clone().into());
            guarded_journal(&session.dir, "error", Value::Object(fields));
            if let Some((good, status)) = revert {
                session.messages = good;
                session.messages.push(Message::User {
                    content: format!(
                        "[harness] the provider rejected the request (HTTP {status}); transcript.json was restored from transcript.last_good.json"
                    ),
                });
                session.last_input_tokens = None;
                session.publish();
                notes.clear();
                save_transcript_and_meta(session, saved)?;
                guarded_journal(
                    &session.dir,
                    "revert",
                    json!({ "reason": "rejected_input" }),
                );
                emit(AgentEvent::Notice {
                    text: "the provider rejected the request; restored the last good transcript"
                        .to_string(),
                });
            }
            can_revert = false;
        };
        can_revert = true;
        session.last_input_tokens = answer.input;
        session.meta.turns = session.turn;
        session.meta.input_tokens += answer.input.unwrap_or(0.0);
        session.meta.output_tokens += answer.output;
        session.publish();
        save_transcript(
            &session.dir.join("transcript.last_good.json"),
            &session.messages,
        )
        .map_err(|error| AgentError::Io(error.to_string()))?;
        session.messages.push(Message::Assistant {
            content: answer.content.clone(),
            reasoning: (!answer.reasoning.is_empty()).then(|| answer.reasoning.clone()),
            tool_calls: (!answer.tool_calls.is_empty()).then(|| answer.tool_calls.clone()),
        });
        reload_edits(session, *saved, notes);
        save_transcript_and_meta(session, saved)?;
        let mut call = 0;
        for tool_call in &answer.tool_calls {
            let (command, outcome) = run_tool(session, tool_call, &mut call, emit, approve, abort)?;
            session.meta.tracked_cwd = session.cwd.display().to_string();
            guarded_journal(
                &session.dir,
                "tool",
                json!({
                    "id": tool_call.id,
                    "command": command,
                    "exit": crate::agent::events::exit_value(&outcome.exit),
                    "seconds": js_number(outcome.seconds),
                    "killed": outcome.killed,
                    "output": outcome.path.display().to_string(),
                }),
            );
            reload_edits(session, *saved, notes);
            insert_tool_result(
                &mut session.messages,
                Message::Tool {
                    tool_call_id: tool_call.id.clone(),
                    content: outcome.content.clone(),
                },
            );
            save_transcript_and_meta(session, saved)?;
            emit(AgentEvent::ToolEnd {
                id: tool_call.id.clone(),
                output: outcome.content,
                exit: outcome.exit,
                seconds: outcome.seconds,
                killed: outcome.killed,
            });
        }
        if abort.load(Ordering::SeqCst) {
            return Err(AgentError::Aborted);
        }
        let joined = reply + &answer.content;
        let done = answer.tool_calls.is_empty() && answer.finish != Finish::Length;
        reply = if answer.tool_calls.is_empty() {
            joined.clone()
        } else {
            String::new()
        };
        if answer.tool_calls.is_empty() && !done {
            session.messages.push(Message::User {
                content: CUT_OFF_NOTE.to_string(),
            });
        }
        let line = status_line(&StatusInput {
            turn: session.turn,
            context: answer.input.unwrap_or(0.0),
            window: session.context_window,
            input: session.meta.input_tokens,
            output: session.meta.output_tokens,
            ms: started.elapsed().as_millis() as u64,
        });
        session.messages.append(notes);
        session.messages.push(Message::User {
            content: line.clone(),
        });
        reload_edits(session, *saved, notes);
        save_transcript_and_meta(session, saved)?;
        emit(AgentEvent::Status { line });
        if done {
            return Ok(joined);
        }
    }
}

fn sleep_unless_aborted(wait_ms: f64, abort: &Arc<AtomicBool>) -> bool {
    let deadline = Instant::now() + Duration::from_millis(wait_ms.max(0.0) as u64);
    while Instant::now() < deadline {
        if abort.load(Ordering::SeqCst) {
            return false;
        }
        std::thread::sleep(POLL.min(deadline - Instant::now()));
    }
    !abort.load(Ordering::SeqCst)
}

fn compact_turns(
    session: &mut Session,
    emit: &dyn Fn(AgentEvent),
    abort: &Arc<AtomicBool>,
) -> Result<String, AgentError> {
    let mut saved = session.messages.len();
    let mut notes: Vec<Message> = Vec::new();
    let edited = reload_edits(session, saved, &mut notes);
    if repair(&mut session.messages) || edited {
        save_transcript_and_meta(session, &mut saved)?;
    }
    session.messages.append(&mut notes);
    if !shrink(session, "command", abort, emit, &mut saved)? {
        save_transcript_and_meta(session, &mut saved)?;
        emit(AgentEvent::Notice {
            text: "nothing to compact yet".to_string(),
        });
    }
    Ok(String::new())
}

pub fn compact_now(
    mut session: Session,
    emit: &dyn Fn(AgentEvent),
    abort: Arc<AtomicBool>,
) -> (Session, Result<String, AgentError>) {
    let result = compact_turns(&mut session, emit, &abort);
    (session, result)
}

pub fn submit(
    mut session: Session,
    text: &str,
    emit: &dyn Fn(AgentEvent),
    abort: Arc<AtomicBool>,
    approve: Option<&dyn Fn(&str) -> bool>,
) -> (Session, Result<String, AgentError>) {
    let mut saved = session.messages.len();
    let mut notes: Vec<Message> = Vec::new();
    let result = submit_turns(
        &mut session,
        text,
        emit,
        &abort,
        approve,
        &mut saved,
        &mut notes,
    );
    if matches!(result, Err(AgentError::Aborted)) {
        reload_edits(&mut session, saved, &mut notes);
        let _ = save_transcript_and_meta(&mut session, &mut saved);
    }
    (session, result)
}

#[cfg(test)]
mod tests;
