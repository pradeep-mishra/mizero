use crate::agent::events::AgentEvent;
use crate::agent::prompt::{current_inputs, system_prompt};
use crate::agent::turn_loop::{AgentError, Session, error_message, submit};
use crate::config::{Flags, env_text, home_dir, load_config};
use crate::llm::providers::chat_completions::ChatCompletions;
use crate::nodecompat::replace_lone_surrogates;
use crate::session::journal::journal;
use crate::session::store::{LoadedSession, create_session, load_session, save_meta};
use crate::session::transcript::save_transcript;
use crate::sys;
use serde_json::{Map, Value, json};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

const ABORTED_BASE: i32 = 128;

enum Closed {
    No,
    Stdout,
    Stderr,
}

fn print_event(event: &AgentEvent, json: bool) -> Closed {
    if json {
        let broken = writeln!(std::io::stdout(), "{}", event.to_line())
            .is_err_and(|error| error.kind() == std::io::ErrorKind::BrokenPipe);
        return if broken { Closed::Stdout } else { Closed::No };
    }
    let line = match event {
        AgentEvent::ToolStart { command, .. } => {
            format!("$ {}", replace_lone_surrogates(command))
        }
        AgentEvent::Retry {
            attempt, wait_ms, ..
        } => {
            let wait = if *wait_ms < 1000.0 {
                "<1".to_string()
            } else {
                format!("{}", (wait_ms / 1000.0).round())
            };
            format!("retry {attempt} in {wait}s")
        }
        AgentEvent::Notice { text } => replace_lone_surrogates(text).to_string(),
        _ => return Closed::No,
    };
    if writeln!(std::io::stderr(), "{line}").is_err() {
        Closed::Stderr
    } else {
        Closed::No
    }
}

pub fn setup(
    model: Option<String>,
    resume: Option<String>,
    key_later: bool,
    known_dir: &mut Option<PathBuf>,
) -> Result<Session, String> {
    let home = home_dir(&env_text);
    let loaded = load_config(
        Flags {
            model,
            ..Flags::default()
        },
        &env_text,
        &home,
    )
    .map_err(|error| error.to_string())?;
    if !key_later {
        (loaded.auth)().map_err(|error| error.to_string())?;
    }
    let config = loaded.config;
    let session = match &resume {
        None => {
            let (dir, meta) =
                create_session(&home, &config.model_value).map_err(|error| error.to_string())?;
            LoadedSession {
                dir,
                meta,
                messages: Vec::new(),
                notice: String::new(),
            }
        }
        Some(id) => load_session(&home, Some(id.as_str()).filter(|id| !id.is_empty()))
            .map_err(|error| error.to_string())?,
    };
    if !session.notice.is_empty() {
        let _ = writeln!(
            std::io::stderr(),
            "{}",
            replace_lone_surrogates(&session.notice)
        );
    }
    let LoadedSession {
        dir,
        mut meta,
        messages,
        ..
    } = session;
    *known_dir = Some(dir.clone());
    let cwd = PathBuf::from(&meta.tracked_cwd);
    if resume.is_some() {
        let io = |error: std::io::Error| error.to_string();
        meta.model = config.model_value.clone();
        meta.transcript_hash =
            save_transcript(&dir.join("transcript.json"), &messages).map_err(io)?;
        save_meta(&dir, &meta).map_err(io)?;
    }
    journal(
        &dir,
        "start",
        json!({ "model": config.model_value, "cwd": meta.tracked_cwd, "resumed": resume.is_some() }),
    );
    let system = system_prompt(&current_inputs(
        &cwd,
        &config.model,
        &dir.join("transcript.json"),
    ));
    let auth = loaded.auth;
    let provider = ChatCompletions::new(
        config.base_url,
        Arc::new(move || auth().map_err(|error| error.to_string())),
        config.cache_control,
    );
    let session = Session {
        provider: Box::new(provider),
        model: config.model_value,
        system,
        max_output_tokens: config.max_output_tokens,
        context_window: config.context_window.as_f64().unwrap_or(0.0),
        messages,
        dir,
        cwd,
        turn: meta.turns,
        timeout_s: config.bash_timeout_s.as_f64().unwrap_or(0.0),
        max_chars: config.tool_output_max_chars.as_f64().unwrap_or(0.0),
        key_var: loaded.key_var,
        last_input_tokens: None,
        meta,
        live: Default::default(),
    };
    session.publish();
    Ok(session)
}

fn report_failure(
    dir: Option<&std::path::Path>,
    kind: &str,
    status: Option<u16>,
    logged: &str,
    message: String,
    json: bool,
) -> i32 {
    if let Some(dir) = dir {
        let mut fields = Map::new();
        fields.insert("kind".into(), kind.into());
        if let Some(status) = status {
            fields.insert("status".into(), status.into());
        }
        fields.insert("message".into(), logged.into());
        journal(dir, "error", Value::Object(fields));
        journal(dir, "end", json!({ "reason": "error" }));
    }
    if json {
        print_event(
            &AgentEvent::Error {
                kind: kind.to_string(),
                message,
            },
            true,
        );
    } else {
        let _ = writeln!(
            std::io::stderr(),
            "error: {}",
            replace_lone_surrogates(&message)
        );
    }
    1
}

fn aborted_exit(json: bool, signal: &AtomicI32) -> i32 {
    if json {
        print_event(
            &AgentEvent::Error {
                kind: "aborted".to_string(),
                message: "aborted".to_string(),
            },
            true,
        );
    }
    ABORTED_BASE + signal.load(Ordering::SeqCst)
}

pub fn run(prompt: &str, json: bool, model: Option<String>, resume: Option<String>) -> i32 {
    let abort = Arc::new(AtomicBool::new(false));
    let signal = Arc::new(AtomicI32::new(0));
    let (received, aborted) = (Arc::clone(&signal), Arc::clone(&abort));
    sys::watch_signals(&[sys::SIGINT, sys::SIGTERM], move |number| {
        received.store(number, Ordering::SeqCst);
        aborted.store(true, Ordering::SeqCst);
    });
    let mut known_dir = None;
    let session = match setup(model, resume, false, &mut known_dir) {
        Ok(session) => session,
        Err(_) if abort.load(Ordering::SeqCst) => {
            if let Some(dir) = &known_dir {
                journal(dir, "end", json!({ "reason": "aborted" }));
            }
            return aborted_exit(json, &signal);
        }
        Err(message) => {
            return report_failure(
                known_dir.as_deref(),
                "fatal",
                None,
                &message,
                message.clone(),
                json,
            );
        }
    };
    let stderr_closed = AtomicBool::new(false);
    let emit = |event: AgentEvent| match print_event(&event, json) {
        Closed::No => {}
        Closed::Stdout => {
            signal.store(sys::SIGPIPE, Ordering::SeqCst);
            abort.store(true, Ordering::SeqCst);
        }
        Closed::Stderr => {
            stderr_closed.store(true, Ordering::SeqCst);
            abort.store(true, Ordering::SeqCst);
        }
    };
    let (session, outcome) = submit(session, prompt, &emit, Arc::clone(&abort), None);
    if stderr_closed.load(Ordering::SeqCst) {
        return 1;
    }
    match outcome {
        Ok(reply) => {
            journal(&session.dir, "end", json!({ "reason": "done" }));
            if json {
                print_event(&AgentEvent::Done { reply }, true);
            } else {
                let _ = writeln!(std::io::stdout(), "{}", replace_lone_surrogates(&reply));
            }
            0
        }
        Err(AgentError::Aborted) => {
            journal(&session.dir, "end", json!({ "reason": "aborted" }));
            aborted_exit(json, &signal)
        }
        Err(AgentError::Provider(error)) => {
            let message = error_message(&error);
            report_failure(
                Some(&session.dir),
                error.kind.as_str(),
                error.status,
                &error.message,
                message,
                json,
            )
        }
        Err(error) => report_failure(
            Some(&session.dir),
            "fatal",
            None,
            &error.to_string(),
            error.to_string(),
            json,
        ),
    }
}
