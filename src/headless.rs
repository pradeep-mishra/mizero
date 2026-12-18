use crate::agent::events::AgentEvent;
use crate::agent::prompt::{current_inputs, system_prompt};
use crate::agent::turn_loop::{AgentError, Session, error_message, submit};
use crate::config::{Flags, env_text, home_dir, load_config};
use crate::llm::providers::chat_completions::ChatCompletions;
use crate::session::journal::journal;
use crate::session::store::create_session;
use crate::sys;
use serde_json::{Map, Value, json};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const ABORTED_BASE: i32 = 128;
static STDOUT_CLOSED: AtomicBool = AtomicBool::new(false);
const CLOSED_PIPE_EXIT: i32 = 141;

fn print_event(event: &AgentEvent, json: bool) {
    if json {
        if let Err(error) = writeln!(std::io::stdout(), "{}", event.to_json())
            && error.kind() == std::io::ErrorKind::BrokenPipe
        {
            STDOUT_CLOSED.store(true, Ordering::SeqCst);
        }
        return;
    }
    match event {
        AgentEvent::ToolStart { command, .. } => {
            let _ = writeln!(std::io::stderr(), "$ {command}");
        }
        AgentEvent::Retry {
            attempt, wait_ms, ..
        } => {
            let wait = if *wait_ms < 1000.0 {
                "<1".to_string()
            } else {
                format!("{}", (wait_ms / 1000.0).round())
            };
            let _ = writeln!(std::io::stderr(), "retry {attempt} in {wait}s");
        }
        AgentEvent::Notice { text } => {
            let _ = writeln!(std::io::stderr(), "{text}");
        }
        _ => {}
    }
}

fn setup(model: Option<String>) -> Result<Session, String> {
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
    (loaded.auth)().map_err(|error| error.to_string())?;
    let config = loaded.config;
    let (dir, meta) =
        create_session(&home, &config.model_value).map_err(|error| error.to_string())?;
    let cwd = PathBuf::from(&meta.cwd);
    journal(
        &dir,
        "start",
        json!({ "model": config.model_value, "cwd": meta.tracked_cwd, "resumed": false }),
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
    Ok(Session {
        provider: Box::new(provider),
        model: config.model_value,
        system,
        max_output_tokens: config.max_output_tokens,
        context_window: config.context_window.as_f64().unwrap_or(0.0),
        messages: Vec::new(),
        dir,
        cwd,
        turn: 0,
        timeout_s: config.bash_timeout_s.as_f64().unwrap_or(0.0),
        max_chars: config.tool_output_max_chars.as_f64().unwrap_or(0.0),
        key_var: loaded.key_var,
        meta,
    })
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
        let _ = writeln!(std::io::stderr(), "error: {message}");
    }
    1
}

pub fn run(prompt: &str, json: bool, model: Option<String>) -> i32 {
    let code = run_prompt(prompt, json, model);
    if json && STDOUT_CLOSED.load(Ordering::SeqCst) {
        CLOSED_PIPE_EXIT
    } else {
        code
    }
}

fn run_prompt(prompt: &str, json: bool, model: Option<String>) -> i32 {
    let session = match setup(model) {
        Ok(session) => session,
        Err(message) => {
            return report_failure(None, "fatal", None, &message, message.clone(), json);
        }
    };
    let emit = |event: AgentEvent| print_event(&event, json);
    let abort = Arc::new(AtomicBool::new(false));
    let signal = match sys::watch_signals(&[sys::SIGINT, sys::SIGTERM], Arc::clone(&abort)) {
        Ok(signal) => signal,
        Err(error) => {
            let message = error.to_string();
            return report_failure(None, "fatal", None, &message, message.clone(), json);
        }
    };
    let (session, outcome) = submit(session, prompt, &emit, abort, None);
    match outcome {
        Ok(reply) => {
            journal(&session.dir, "end", json!({ "reason": "done" }));
            if json {
                print_event(&AgentEvent::Done { reply }, true);
            } else {
                let _ = writeln!(std::io::stdout(), "{reply}");
            }
            0
        }
        Err(AgentError::Aborted) => {
            journal(&session.dir, "end", json!({ "reason": "aborted" }));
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
