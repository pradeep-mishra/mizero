use crate::agent::events::AgentEvent;
use crate::agent::status::{StatusInput, status_line};
use crate::jsnum::js_number;
use crate::llm::retry::{EMPTY_TRIES, MAX_TRIES, RetryError, RetryInfo, random_jitter, with_retry};
use crate::llm::types::{
    ErrorKind, Finish, Message, Provider, ProviderError, Request, StreamEvent, ToolCall, ToolSpec,
};
use crate::session::journal::{journal, now_ms};
use crate::session::store::{JsonFields, Meta, save_meta_with};
use crate::session::transcript::{insert_tool_result, save_transcript};
use crate::tools::bash::{BashArgs, BashCtx, BashOutcome, parse_bash_args, run_bash_for};
use serde_json::{Map, Value, json};
use std::cell::RefCell;
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_millis(25);
const CUT_OFF_NOTE: &str =
    "[harness] Your reply was cut off at the output limit. Continue exactly where it stopped.";

pub struct Session {
    pub provider: Box<dyn Provider + Send>,
    pub model: String,
    pub model_value: Value,
    pub system: String,
    pub max_output_tokens: Value,
    pub context_window: Value,
    pub messages: Vec<Message>,
    pub dir: PathBuf,
    pub cwd: PathBuf,
    pub turn: u64,
    pub timeout_s: Value,
    pub input_total: f64,
    pub output_total: f64,
    pub max_chars: usize,
    pub key_var: Option<String>,
    pub meta: Meta,
}

#[derive(Debug)]
pub enum AgentError {
    Provider(ProviderError),
    Io(String),
    Aborted,
}

impl fmt::Display for AgentError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            AgentError::Provider(error) => write!(out, "{}", error_message(error)),
            AgentError::Io(message) => write!(out, "{message}"),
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
    input: f64,
    output: f64,
}

fn fatal(message: &str) -> ProviderError {
    ProviderError {
        kind: ErrorKind::Fatal,
        status: None,
        retry_after_ms: None,
        body: None,
        message: message.to_string(),
    }
}

fn ask(
    session: &Session,
    abort: &Arc<AtomicBool>,
    emit: &dyn Fn(AgentEvent),
) -> Result<Answer, ProviderError> {
    journal(
        &session.dir,
        "request",
        json!({ "turn": session.turn, "messages": session.messages.len(), "tools": 1 }),
    );
    let receiver = session.provider.stream(Request {
        model: session.model.clone(),
        system: session.system.clone(),
        messages: session.messages.clone(),
        tools: vec![bash_spec()],
        max_output_tokens: session.max_output_tokens.as_f64().unwrap_or(0.0) as u64,
        abort: Arc::clone(abort),
    });
    let mut answer = Answer {
        content: String::new(),
        reasoning: String::new(),
        tool_calls: Vec::new(),
        finish: Finish::Other,
        input: 0.0,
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
                answer.content.push_str(&delta);
                emit(AgentEvent::Text { delta });
            }
            StreamEvent::Reasoning { delta } => {
                answer.reasoning.push_str(&delta);
                emit(AgentEvent::Reasoning { delta });
            }
            StreamEvent::ToolCall { call } => answer.tool_calls.push(call),
            StreamEvent::Usage {
                input,
                output,
                cached_input,
            } => {
                answer.input = input.as_f64().unwrap_or(0.0);
                answer.output = output.as_f64().unwrap_or(0.0);
                let mut fields = Map::new();
                fields.insert("input".into(), input);
                fields.insert("output".into(), output);
                if let Some(cached) = cached_input {
                    fields.insert("cachedInput".into(), cached);
                }
                journal(&session.dir, "usage", Value::Object(fields));
            }
            StreamEvent::Done { finish } => answer.finish = finish,
        }
    }
    if answer.content.is_empty() && answer.tool_calls.is_empty() {
        return Err(ProviderError {
            kind: ErrorKind::Empty,
            status: None,
            retry_after_ms: None,
            body: None,
            message: "the model returned an empty reply".to_string(),
        });
    }
    Ok(answer)
}

fn save_transcript_and_meta(session: &mut Session) -> Result<(), AgentError> {
    let io = |error: std::io::Error| AgentError::Io(error.to_string());
    session.meta.transcript_hash =
        save_transcript(&session.dir.join("transcript.json"), &session.messages).map_err(io)?;
    let fields = JsonFields {
        model: session.model_value.clone(),
        input_tokens: js_number(session.input_total),
        output_tokens: js_number(session.output_total),
    };
    save_meta_with(&session.dir, &session.meta, &fields).map_err(io)
}

fn note(content: String) -> BashOutcome {
    BashOutcome {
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
) -> Result<BashOutcome, AgentError> {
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
        return Ok(note(format!("error: unknown tool {}", tool_call.name)));
    }
    let args: BashArgs = match parsed {
        Ok(args) => args,
        Err(message) => {
            *call += 1;
            return Ok(note(message));
        }
    };
    if approve.is_some_and(|approve| !approve(&command)) {
        return Ok(note("[refused by user]".to_string()));
    }
    *call += 1;
    let ctx = BashCtx {
        session_dir: session.dir.clone(),
        cwd: RefCell::new(session.cwd.clone()),
        turn: session.turn as u32,
        call: *call,
        timeout_s: 0,
        max_chars: session.max_chars,
        key_var: session.key_var.clone().unwrap_or_default(),
        parent_env: std::env::vars_os()
            .map(|(name, value)| {
                (
                    name.to_string_lossy().into_owned(),
                    value.to_string_lossy().into_owned(),
                )
            })
            .collect(),
        clock: Box::new(now_ms),
    };
    let timeout_s = args
        .timeout_s
        .map_or(session.timeout_s.as_f64().unwrap_or(0.0), |seconds| {
            seconds as f64
        });
    let outcome = run_bash_for(args, &ctx, timeout_s);
    session.cwd = ctx.cwd.into_inner();
    match outcome.fatal {
        Some(message) => Err(AgentError::Io(message)),
        None => Ok(outcome),
    }
}

fn submit_turns(
    session: &mut Session,
    text: &str,
    emit: &dyn Fn(AgentEvent),
    abort: &Arc<AtomicBool>,
    approve: Option<&dyn Fn(&str) -> bool>,
) -> Result<String, AgentError> {
    let started = Instant::now();
    session.messages.push(Message::User {
        content: text.to_string(),
    });
    let mut reply = String::new();
    loop {
        session.turn += 1;
        let answer = {
            let on_retry = |info: &RetryInfo| {
                let mut fields = Map::new();
                fields.insert("kind".into(), info.kind.as_str().into());
                fields.insert("attempt".into(), info.attempt.into());
                fields.insert("waitMs".into(), js_number(info.wait_ms));
                if let Some(status) = info.status {
                    fields.insert("status".into(), status.into());
                }
                journal(&session.dir, "retry", Value::Object(fields));
                emit(AgentEvent::Retry {
                    kind: info.kind,
                    attempt: info.attempt,
                    wait_ms: info.wait_ms,
                    status: info.status,
                });
            };
            let outcome = with_retry(
                || ask(session, abort, emit),
                &|| abort.load(Ordering::SeqCst),
                &mut random_jitter,
                &mut |wait_ms| sleep_unless_aborted(wait_ms, abort),
                &mut { on_retry },
            );
            match outcome {
                Ok(answer) => answer,
                Err(RetryError::Aborted) => return Err(AgentError::Aborted),
                Err(RetryError::Failed(error)) => {
                    return Err(if abort.load(Ordering::SeqCst) {
                        AgentError::Aborted
                    } else {
                        AgentError::Provider(error)
                    });
                }
            }
        };
        session.meta.turns = session.turn;
        session.input_total += answer.input;
        session.output_total += answer.output;
        session.meta.input_tokens = session.input_total as u64;
        session.meta.output_tokens = session.output_total as u64;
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
        save_transcript_and_meta(session)?;
        let mut call = 0;
        for tool_call in &answer.tool_calls {
            let outcome = run_tool(session, tool_call, &mut call, emit, approve)?;
            session.meta.tracked_cwd = session.cwd.display().to_string();
            let command = parse_bash_args(&tool_call.arguments)
                .map(|args| args.command)
                .unwrap_or_default();
            journal(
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
            insert_tool_result(
                &mut session.messages,
                Message::Tool {
                    tool_call_id: tool_call.id.clone(),
                    content: outcome.content.clone(),
                },
            );
            save_transcript_and_meta(session)?;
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
            context: answer.input,
            window: session.context_window.as_f64().unwrap_or(0.0),
            input: session.input_total,
            output: session.output_total,
            ms: started.elapsed().as_millis() as u64,
        });
        session.messages.push(Message::User {
            content: line.clone(),
        });
        save_transcript_and_meta(session)?;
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

pub fn submit(
    mut session: Session,
    text: &str,
    emit: &dyn Fn(AgentEvent),
    abort: Arc<AtomicBool>,
    approve: Option<&dyn Fn(&str) -> bool>,
) -> (Session, Result<String, AgentError>) {
    let result = submit_turns(&mut session, text, emit, &abort, approve);
    (session, result)
}
