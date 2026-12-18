use serde_json::{Map, Value};
use std::fmt;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::Receiver;

#[derive(Clone, Debug, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

impl ToolCall {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("id".into(), self.id.clone().into());
        map.insert("name".into(), self.name.clone().into());
        map.insert("arguments".into(), self.arguments.clone().into());
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Message {
    User {
        content: String,
    },
    Assistant {
        content: String,
        reasoning: Option<String>,
        tool_calls: Option<Vec<ToolCall>>,
    },
    Tool {
        tool_call_id: String,
        content: String,
    },
}

impl Message {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        match self {
            Message::User { content } => {
                map.insert("role".into(), "user".into());
                map.insert("content".into(), content.clone().into());
            }
            Message::Assistant {
                content,
                reasoning,
                tool_calls,
            } => {
                map.insert("role".into(), "assistant".into());
                map.insert("content".into(), content.clone().into());
                if let Some(reasoning) = reasoning {
                    map.insert("reasoning".into(), reasoning.clone().into());
                }
                if let Some(calls) = tool_calls {
                    map.insert(
                        "toolCalls".into(),
                        Value::Array(calls.iter().map(ToolCall::to_json).collect()),
                    );
                }
            }
            Message::Tool {
                tool_call_id,
                content,
            } => {
                map.insert("role".into(), "tool".into());
                map.insert("toolCallId".into(), tool_call_id.clone().into());
                map.insert("content".into(), content.clone().into());
            }
        }
        Value::Object(map)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

impl ToolSpec {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("name".into(), self.name.clone().into());
        map.insert("description".into(), self.description.clone().into());
        map.insert("parameters".into(), self.parameters.clone());
        Value::Object(map)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Finish {
    Stop,
    ToolCalls,
    Length,
    Other,
}

#[derive(Clone, Debug, PartialEq)]
pub enum StreamEvent {
    Text {
        delta: String,
    },
    Reasoning {
        delta: String,
    },
    ToolCall {
        call: ToolCall,
    },
    Usage {
        input: Value,
        output: Value,
        cached_input: Option<Value>,
    },
    Done {
        finish: Finish,
    },
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ErrorKind {
    Retryable,
    Empty,
    Overflow,
    RejectedInput,
    Auth,
    Fatal,
}

impl ErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorKind::Retryable => "retryable",
            ErrorKind::Empty => "empty",
            ErrorKind::Overflow => "overflow",
            ErrorKind::RejectedInput => "rejected_input",
            ErrorKind::Auth => "auth",
            ErrorKind::Fatal => "fatal",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ProviderError {
    pub kind: ErrorKind,
    pub status: Option<u16>,
    pub retry_after_ms: Option<u64>,
    #[allow(dead_code)]
    pub body: Option<String>,
    pub message: String,
}

impl fmt::Display for ProviderError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        write!(out, "{}", self.message)
    }
}

impl std::error::Error for ProviderError {}

pub struct Request {
    pub model: Value,
    pub system: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolSpec>,
    pub max_output_tokens: Value,
    pub abort: Arc<AtomicBool>,
}

pub trait Provider {
    fn stream(&self, request: Request) -> Receiver<Result<StreamEvent, ProviderError>>;
}

#[cfg(test)]
mod tests;
