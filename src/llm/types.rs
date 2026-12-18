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

    #[allow(dead_code)]
    pub fn from_json(value: &Value) -> Option<ToolCall> {
        Some(ToolCall {
            id: value.get("id")?.as_str()?.to_string(),
            name: value.get("name")?.as_str()?.to_string(),
            arguments: value.get("arguments")?.as_str()?.to_string(),
        })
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

    #[allow(dead_code)]
    pub fn from_json(value: &Value) -> Option<Message> {
        let content = value.get("content")?.as_str()?.to_string();
        match value.get("role")?.as_str()? {
            "user" => Some(Message::User { content }),
            "assistant" => {
                let reasoning = match value.get("reasoning") {
                    None => None,
                    Some(text) => Some(text.as_str()?.to_string()),
                };
                let tool_calls = match value.get("toolCalls") {
                    None => None,
                    Some(list) => Some(
                        list.as_array()?
                            .iter()
                            .map(ToolCall::from_json)
                            .collect::<Option<Vec<_>>>()?,
                    ),
                };
                Some(Message::Assistant {
                    content,
                    reasoning,
                    tool_calls,
                })
            }
            "tool" => Some(Message::Tool {
                tool_call_id: value.get("toolCallId")?.as_str()?.to_string(),
                content,
            }),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[allow(dead_code)]
impl ToolSpec {
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        map.insert("name".into(), self.name.clone().into());
        map.insert("description".into(), self.description.clone().into());
        map.insert("parameters".into(), self.parameters.clone());
        Value::Object(map)
    }

    pub fn from_json(value: &Value) -> Option<ToolSpec> {
        Some(ToolSpec {
            name: value.get("name")?.as_str()?.to_string(),
            description: value.get("description")?.as_str()?.to_string(),
            parameters: value.get("parameters")?.clone(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Finish {
    Stop,
    ToolCalls,
    Length,
    Other,
}

impl Finish {
    #[allow(dead_code)]
    pub fn as_str(self) -> &'static str {
        match self {
            Finish::Stop => "stop",
            Finish::ToolCalls => "tool_calls",
            Finish::Length => "length",
            Finish::Other => "other",
        }
    }

    #[allow(dead_code)]
    fn from_name(name: &str) -> Option<Finish> {
        match name {
            "stop" => Some(Finish::Stop),
            "tool_calls" => Some(Finish::ToolCalls),
            "length" => Some(Finish::Length),
            "other" => Some(Finish::Other),
            _ => None,
        }
    }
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

impl StreamEvent {
    #[allow(dead_code)]
    pub fn to_json(&self) -> Value {
        let mut map = Map::new();
        match self {
            StreamEvent::Text { delta } => {
                map.insert("type".into(), "text".into());
                map.insert("delta".into(), delta.clone().into());
            }
            StreamEvent::Reasoning { delta } => {
                map.insert("type".into(), "reasoning".into());
                map.insert("delta".into(), delta.clone().into());
            }
            StreamEvent::ToolCall { call } => {
                map.insert("type".into(), "tool_call".into());
                map.insert("call".into(), call.to_json());
            }
            StreamEvent::Usage {
                input,
                output,
                cached_input,
            } => {
                map.insert("type".into(), "usage".into());
                map.insert("input".into(), input.clone());
                map.insert("output".into(), output.clone());
                if let Some(cached) = cached_input {
                    map.insert("cachedInput".into(), cached.clone());
                }
            }
            StreamEvent::Done { finish } => {
                map.insert("type".into(), "done".into());
                map.insert("finish".into(), finish.as_str().into());
            }
        }
        Value::Object(map)
    }

    #[allow(dead_code)]
    pub fn from_json(value: &Value) -> Option<StreamEvent> {
        let text = |key: &str| Some(value.get(key)?.as_str()?.to_string());
        match value.get("type")?.as_str()? {
            "text" => Some(StreamEvent::Text {
                delta: text("delta")?,
            }),
            "reasoning" => Some(StreamEvent::Reasoning {
                delta: text("delta")?,
            }),
            "tool_call" => Some(StreamEvent::ToolCall {
                call: ToolCall::from_json(value.get("call")?)?,
            }),
            "usage" => Some(StreamEvent::Usage {
                input: value.get("input").filter(|v| v.is_number())?.clone(),
                output: value.get("output").filter(|v| v.is_number())?.clone(),
                cached_input: value
                    .get("cachedInput")
                    .filter(|v| v.is_number() || v.is_null())
                    .cloned(),
            }),
            "done" => Some(StreamEvent::Done {
                finish: Finish::from_name(value.get("finish")?.as_str()?)?,
            }),
            _ => None,
        }
    }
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
    pub model: String,
    pub system: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolSpec>,
    pub max_output_tokens: u64,
    pub abort: Arc<AtomicBool>,
}

pub trait Provider {
    fn stream(&self, request: Request) -> Receiver<Result<StreamEvent, ProviderError>>;
}

#[cfg(test)]
mod tests;
