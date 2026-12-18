use crate::llm::sse::SseParser;
use crate::llm::types::{
    ErrorKind, Finish, Message, Provider, ProviderError, Request, StreamEvent, ToolCall,
};
use serde_json::{Map, Value};
use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

const READ_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_RETRY_AFTER_SECONDS: f64 = 30.0;

pub type Auth = Arc<dyn Fn() -> Result<String, String> + Send + Sync>;

pub struct ChatCompletions {
    base_url: String,
    auth: Auth,
    cache_control: bool,
}

impl ChatCompletions {
    pub fn new(base_url: String, auth: Auth, cache_control: bool) -> Self {
        ChatCompletions {
            base_url,
            auth,
            cache_control,
        }
    }
}

fn wire_message(message: &Message) -> Value {
    let mut map = Map::new();
    match message {
        Message::Tool {
            tool_call_id,
            content,
        } => {
            map.insert("role".into(), "tool".into());
            map.insert("tool_call_id".into(), tool_call_id.clone().into());
            map.insert("content".into(), content.clone().into());
        }
        Message::Assistant {
            content,
            tool_calls: Some(calls),
            ..
        } if !calls.is_empty() => {
            map.insert("role".into(), "assistant".into());
            map.insert("content".into(), content.clone().into());
            let wire_calls = calls.iter().map(|call| {
                let mut function = Map::new();
                function.insert("name".into(), call.name.clone().into());
                function.insert("arguments".into(), call.arguments.clone().into());
                let mut entry = Map::new();
                entry.insert("id".into(), call.id.clone().into());
                entry.insert("type".into(), "function".into());
                entry.insert("function".into(), Value::Object(function));
                Value::Object(entry)
            });
            map.insert("tool_calls".into(), Value::Array(wire_calls.collect()));
        }
        Message::Assistant { content, .. } => {
            map.insert("role".into(), "assistant".into());
            map.insert("content".into(), content.clone().into());
        }
        Message::User { content } => {
            map.insert("role".into(), "user".into());
            map.insert("content".into(), content.clone().into());
        }
    }
    Value::Object(map)
}

fn with_cache_control(mut message: Value) -> Value {
    let text = match message.get("content") {
        Some(Value::String(text)) if !text.is_empty() => text.clone(),
        _ => return message,
    };
    let mut marker = Map::new();
    marker.insert("type".into(), "ephemeral".into());
    let mut part = Map::new();
    part.insert("type".into(), "text".into());
    part.insert("text".into(), text.into());
    part.insert("cache_control".into(), Value::Object(marker));
    message["content"] = Value::Array(vec![Value::Object(part)]);
    message
}

pub fn build_request_body(request: &Request, cache_control: bool) -> Value {
    let mut system = Map::new();
    system.insert("role".into(), "system".into());
    system.insert("content".into(), request.system.clone().into());
    let mut wire = vec![Value::Object(system)];
    wire.extend(request.messages.iter().map(wire_message));
    let last = wire.len() - 1;
    let messages: Vec<Value> = if cache_control {
        wire.into_iter()
            .enumerate()
            .map(|(index, message)| {
                if index == 0 || index == last {
                    with_cache_control(message)
                } else {
                    message
                }
            })
            .collect()
    } else {
        wire
    };
    let mut options = Map::new();
    options.insert("include_usage".into(), true.into());
    let mut body = Map::new();
    body.insert("model".into(), request.model.clone().into());
    body.insert("stream".into(), true.into());
    body.insert("stream_options".into(), Value::Object(options));
    body.insert("max_tokens".into(), request.max_output_tokens.into());
    body.insert("messages".into(), Value::Array(messages));
    if !request.tools.is_empty() {
        let tools = request.tools.iter().map(|tool| {
            let mut function = Map::new();
            function.insert("name".into(), tool.name.clone().into());
            function.insert("description".into(), tool.description.clone().into());
            function.insert("parameters".into(), tool.parameters.clone());
            let mut entry = Map::new();
            entry.insert("type".into(), "function".into());
            entry.insert("function".into(), Value::Object(function));
            Value::Object(entry)
        });
        body.insert("tools".into(), Value::Array(tools.collect()));
    }
    Value::Object(body)
}

fn retry_after_ms(header: Option<&str>) -> Option<u64> {
    let trimmed = header?.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let seconds: f64 = trimmed.parse().ok()?;
    (seconds <= MAX_RETRY_AFTER_SECONDS).then_some((seconds * 1000.0) as u64)
}

fn mentions_overflow(body: &str) -> bool {
    let lower = body.to_lowercase();
    if lower.contains("maximum context") || lower.contains("too long") {
        return true;
    }
    lower.match_indices("context").any(|(at, _)| {
        let mut rest = lower[at + "context".len()..].chars();
        matches!(rest.next(), Some(separator) if !"\n\r\u{2028}\u{2029}".contains(separator))
            && rest.as_str().starts_with("length")
    })
}

pub fn classify(status: u16, body: &str, retry_after: Option<&str>) -> ProviderError {
    let kind = match status {
        429 | 500.. => ErrorKind::Retryable,
        401 | 403 => ErrorKind::Auth,
        400 if mentions_overflow(body) => ErrorKind::Overflow,
        400 | 422 => ErrorKind::RejectedInput,
        _ => ErrorKind::Fatal,
    };
    ProviderError {
        kind,
        status: Some(status),
        retry_after_ms: retry_after_ms(retry_after),
        body: Some(body.to_string()),
        message: format!("HTTP {status}"),
    }
}

fn stream_failure(message: &str, body: Option<String>) -> ProviderError {
    ProviderError {
        kind: ErrorKind::Retryable,
        status: None,
        retry_after_ms: None,
        body,
        message: message.to_string(),
    }
}

pub fn classify_transport_error(_error: &ureq::Error) -> ProviderError {
    stream_failure("network error", None)
}

pub fn classify_body_error(_error: &std::io::Error) -> ProviderError {
    stream_failure("stream interrupted", None)
}

#[derive(Clone, Debug, PartialEq)]
enum CallKey {
    Index(String),
    Id(String),
    Missing,
}

pub struct ChunkMerger {
    calls: Vec<(CallKey, ToolCall)>,
    finish: Finish,
}

impl ChunkMerger {
    pub fn new() -> Self {
        ChunkMerger {
            calls: Vec::new(),
            finish: Finish::Other,
        }
    }

    pub fn push_payload(&mut self, payload: &str) -> Result<Vec<StreamEvent>, ProviderError> {
        let json: Value = match serde_json::from_str(payload) {
            Ok(Value::Null) | Err(_) => return Err(stream_failure("stream interrupted", None)),
            Ok(json) => json,
        };
        let mut events = Vec::new();
        if let Some(error) = json.get("error").filter(|error| truthy(error)) {
            let text = match error.get("message") {
                None | Some(Value::Null) => "stream error".to_string(),
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
            };
            return Err(stream_failure("stream error", Some(text)));
        }
        if let Some(usage) = json.get("usage").filter(|usage| truthy(usage)) {
            events.push(StreamEvent::Usage {
                input: usage
                    .get("prompt_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                output: usage
                    .get("completion_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                cached_input: usage
                    .get("prompt_tokens_details")
                    .and_then(|details| details.get("cached_tokens"))
                    .and_then(Value::as_u64),
            });
        }
        let Some(choice) = json
            .get("choices")
            .and_then(|choices| choices.get(0))
            .filter(|choice| !choice.is_null())
        else {
            return Ok(events);
        };
        let delta = choice.get("delta").unwrap_or(&Value::Null);
        if let Some(text) = delta
            .get("content")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            events.push(StreamEvent::Text {
                delta: text.to_string(),
            });
        }
        let reasoning = match delta.get("reasoning_content") {
            None | Some(Value::Null) => delta.get("reasoning"),
            some => some,
        };
        if let Some(text) = reasoning
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            events.push(StreamEvent::Reasoning {
                delta: text.to_string(),
            });
        }
        for tool_delta in delta
            .get("tool_calls")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            self.merge_tool_delta(tool_delta);
        }
        match choice.get("finish_reason").and_then(Value::as_str) {
            Some("error") => {
                return Err(stream_failure(
                    "stream error",
                    Some("finish_reason error".to_string()),
                ));
            }
            Some("stop") => self.finish = Finish::Stop,
            Some("tool_calls") => self.finish = Finish::ToolCalls,
            Some("length") => self.finish = Finish::Length,
            Some(other) if !other.is_empty() => self.finish = Finish::Other,
            _ => {}
        }
        Ok(events)
    }

    fn merge_tool_delta(&mut self, tool_delta: &Value) {
        let id = tool_delta.get("id").and_then(Value::as_str);
        let key = match (tool_delta.get("index").filter(|index| !index.is_null()), id) {
            (Some(index), _) => CallKey::Index(index.to_string()),
            (None, Some(id)) => CallKey::Id(id.to_string()),
            (None, None) => CallKey::Missing,
        };
        let position = match self.calls.iter().position(|(existing, _)| *existing == key) {
            Some(position) => position,
            None => {
                self.calls.push((
                    key,
                    ToolCall {
                        id: String::new(),
                        name: String::new(),
                        arguments: String::new(),
                    },
                ));
                self.calls.len() - 1
            }
        };
        let call = &mut self.calls[position].1;
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            call.id = id.to_string();
        }
        let function = tool_delta.get("function");
        if let Some(name) = function
            .and_then(|function| function.get("name"))
            .and_then(Value::as_str)
        {
            call.name.push_str(name);
        }
        if let Some(arguments) = function
            .and_then(|function| function.get("arguments"))
            .and_then(Value::as_str)
        {
            call.arguments.push_str(arguments);
        }
    }

    pub fn finish(self) -> Result<Vec<StreamEvent>, ProviderError> {
        let mut events = Vec::new();
        for (_, call) in self.calls {
            if call.id.is_empty() || call.name.is_empty() {
                return Err(ProviderError {
                    kind: ErrorKind::RejectedInput,
                    status: None,
                    retry_after_ms: None,
                    body: None,
                    message: "tool call without id or name".to_string(),
                });
            }
            events.push(StreamEvent::ToolCall { call });
        }
        events.push(StreamEvent::Done {
            finish: self.finish,
        });
        Ok(events)
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64() != Some(0.0),
        _ => true,
    }
}

fn read_stream(
    reader: &mut dyn Read,
    request: &Request,
    sender: &Sender<Result<StreamEvent, ProviderError>>,
) {
    let mut parser = SseParser::new();
    let mut merger = ChunkMerger::new();
    let mut chunk = [0u8; 8192];
    while !parser.finished() {
        let count = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) => {
                if !request.abort.load(Ordering::SeqCst) {
                    let _ = sender.send(Err(classify_body_error(&error)));
                }
                return;
            }
        };
        if request.abort.load(Ordering::SeqCst) {
            return;
        }
        for payload in parser.feed(&chunk[..count]) {
            match merger.push_payload(&payload) {
                Ok(events) => {
                    for event in events {
                        if sender.send(Ok(event)).is_err() {
                            return;
                        }
                    }
                }
                Err(error) => {
                    let _ = sender.send(Err(error));
                    return;
                }
            }
        }
    }
    match merger.finish() {
        Ok(events) => {
            for event in events {
                if sender.send(Ok(event)).is_err() {
                    return;
                }
            }
        }
        Err(error) => {
            let _ = sender.send(Err(error));
        }
    }
}

fn call_model(
    base_url: &str,
    authorization: &str,
    body: String,
    request: &Request,
    sender: &Sender<Result<StreamEvent, ProviderError>>,
) {
    let config = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .proxy(None)
        .timeout_recv_response(Some(READ_TIMEOUT))
        .timeout_recv_body(Some(READ_TIMEOUT))
        .build();
    let agent: ureq::Agent = config.into();
    let response = agent
        .post(format!("{base_url}/chat/completions"))
        .header("authorization", authorization)
        .header("content-type", "application/json")
        .send(body);
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            if !request.abort.load(Ordering::SeqCst) {
                let _ = sender.send(Err(classify_transport_error(&error)));
            }
            return;
        }
    };
    let status = response.status().as_u16();
    if !response.status().is_success() {
        let header = response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let text = response.into_body().read_to_string().unwrap_or_default();
        let _ = sender.send(Err(classify(status, &text, header.as_deref())));
        return;
    }
    let mut reader = response.into_body().into_reader();
    read_stream(&mut reader, request, sender);
}

impl Provider for ChatCompletions {
    fn stream(&self, request: Request) -> Receiver<Result<StreamEvent, ProviderError>> {
        let (sender, receiver) = channel();
        let base_url = self.base_url.clone();
        let auth = Arc::clone(&self.auth);
        let cache_control = self.cache_control;
        std::thread::spawn(move || {
            let authorization = match auth() {
                Ok(authorization) => authorization,
                Err(message) => {
                    let _ = sender.send(Err(ProviderError {
                        kind: ErrorKind::Fatal,
                        status: None,
                        retry_after_ms: None,
                        body: None,
                        message,
                    }));
                    return;
                }
            };
            let body = build_request_body(&request, cache_control).to_string();
            call_model(&base_url, &authorization, body, &request, &sender);
        });
        receiver
    }
}

#[cfg(test)]
mod tests;
