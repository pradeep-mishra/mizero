use crate::jsnum::js_number;
use crate::llm::types::ErrorKind;
use crate::nodecompat::{escape_lone_surrogates, replace_lone_surrogates};
use serde_json::{Map, Value};

pub enum AgentEvent {
    Text {
        delta: String,
    },
    Reasoning {
        delta: String,
    },
    ToolStart {
        id: String,
        description: String,
        command: String,
    },
    ToolEnd {
        id: String,
        output: String,
        exit: Option<String>,
        seconds: f64,
        killed: bool,
    },
    Status {
        line: String,
    },
    Retry {
        kind: ErrorKind,
        attempt: u32,
        wait_ms: f64,
        status: Option<u16>,
    },
    Error {
        kind: String,
        message: String,
    },
    Done {
        reply: String,
    },
    Notice {
        text: String,
    },
}

pub fn exit_value(exit: &Option<String>) -> Value {
    match exit {
        None => Value::Null,
        Some(text) => text
            .parse::<i64>()
            .map_or_else(|_| Value::String(text.clone()), Value::from),
    }
}

pub fn plain_text(text: &str) -> String {
    replace_lone_surrogates(text)
}

impl AgentEvent {
    pub fn to_line(&self) -> String {
        escape_lone_surrogates(&self.to_json().to_string())
    }

    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        let mut put = |key: &str, value: Value| {
            map.insert(key.to_string(), value);
        };
        match self {
            AgentEvent::Text { delta } => {
                put("type", "text".into());
                put("delta", delta.clone().into());
            }
            AgentEvent::Reasoning { delta } => {
                put("type", "reasoning".into());
                put("delta", delta.clone().into());
            }
            AgentEvent::ToolStart {
                id,
                description,
                command,
            } => {
                put("type", "tool_start".into());
                put("id", id.clone().into());
                put("description", description.clone().into());
                put("command", command.clone().into());
            }
            AgentEvent::ToolEnd {
                id,
                output,
                exit,
                seconds,
                killed,
            } => {
                put("type", "tool_end".into());
                put("id", id.clone().into());
                put("output", output.clone().into());
                put("exit", exit_value(exit));
                put("seconds", js_number(*seconds));
                put("killed", (*killed).into());
            }
            AgentEvent::Status { line } => {
                put("type", "status".into());
                put("line", line.clone().into());
            }
            AgentEvent::Retry {
                kind,
                attempt,
                wait_ms,
                status,
            } => {
                put("type", "retry".into());
                put("kind", kind.as_str().into());
                put("attempt", (*attempt).into());
                put("waitMs", js_number(*wait_ms));
                if let Some(status) = status {
                    put("status", (*status).into());
                }
            }
            AgentEvent::Notice { text } => {
                put("type", "notice".into());
                put("text", text.clone().into());
            }
            AgentEvent::Error { kind, message } => {
                put("type", "error".into());
                put("kind", kind.clone().into());
                put("message", message.clone().into());
            }
            AgentEvent::Done { reply } => {
                put("type", "done".into());
                put("reply", reply.clone().into());
            }
        }
        Value::Object(map)
    }
}
