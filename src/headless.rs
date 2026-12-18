use crate::agent::events::AgentEvent;
use crate::agent::prompt::{current_inputs, system_prompt};
use crate::agent::turn_loop::{AgentError, Session, submit};
use crate::config::{Flags, home_dir, load_config};
use crate::llm::providers::chat_completions::ChatCompletions;
use crate::llm::types::Provider;
use crate::session::journal::journal;
use crate::session::store::{create_session, save_meta};
use serde_json::{Map, Value, json};
use std::io::Write;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

const ABORTED_EXIT: i32 = 130;

fn print_event(event: &AgentEvent, json: bool) {
    if json {
        let _ = writeln!(std::io::stdout(), "{}", event.to_json());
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
        _ => {}
    }
}

fn setup(model: Option<String>) -> Result<Session, String> {
    let env = |name: &str| std::env::var(name).ok();
    let loaded = load_config(
        Flags {
            model,
            ..Flags::default()
        },
        &env,
        &home_dir(&env),
    )
    .map_err(|error| error.to_string())?;
    (loaded.auth)().map_err(|error| error.to_string())?;
    let config = loaded.config;
    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
    let (dir, meta) = create_session(&cwd.display().to_string(), &config.model)
        .map_err(|error| error.to_string())?;
    journal(
        &dir,
        "start",
        json!({ "model": config.model, "cwd": meta.tracked_cwd, "resumed": false }),
    );
    let system = system_prompt(&current_inputs(
        &cwd,
        &config.model,
        &dir.join("transcript.json"),
    ));
    let auth = loaded.auth;
    let provider: Box<dyn Provider + Send> = match config.provider.as_str() {
        "chat-completions" => Box::new(ChatCompletions::new(
            config.base_url,
            Arc::new(move || auth().map_err(|error| error.to_string())),
            config.cache_control,
        )),
        other => return Err(format!("unknown provider: {other}")),
    };
    Ok(Session {
        provider,
        model: config.model,
        system,
        max_output_tokens: config.max_output_tokens,
        context_window: config.context_window,
        messages: Vec::new(),
        dir,
        cwd,
        turn: 0,
        timeout_s: config.bash_timeout_s,
        max_chars: config.tool_output_max_chars as usize,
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
    let session = match setup(model) {
        Ok(session) => session,
        Err(message) => {
            return report_failure(None, "fatal", None, &message, message.clone(), json);
        }
    };
    let emit = |event: AgentEvent| print_event(&event, json);
    let (session, outcome) = submit(
        session,
        prompt,
        &emit,
        Arc::new(AtomicBool::new(false)),
        None,
    );
    let _ = save_meta(&session.dir, &session.meta);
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
            ABORTED_EXIT
        }
        Err(AgentError::Provider(error)) => {
            let message = AgentError::Provider(error.clone()).to_string();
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
