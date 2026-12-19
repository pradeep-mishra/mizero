use crate::llm::sse::SseParser;
use crate::llm::types::{
    ErrorKind, Finish, Message, Provider, ProviderError, Request, StreamEvent, ToolCall,
};
use crate::nodecompat::{decode_lone_surrogates, escape_lone_surrogates, push_joining_surrogates};
use serde_json::{Map, Value};
use std::io::Read;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REDIRECTS: usize = 20;
const READ_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_RETRY_AFTER_SECONDS: f64 = 30.0;

pub type Auth = Arc<dyn Fn() -> Result<String, String> + Send + Sync>;

pub struct ChatCompletions {
    base_url: String,
    auth: Auth,
    cache_control: bool,
    agent: ureq::Agent,
}

impl ChatCompletions {
    pub fn new(base_url: String, auth: Auth, cache_control: bool) -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .proxy(None)
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_recv_response(Some(READ_TIMEOUT))
            .build();
        ChatCompletions {
            base_url,
            auth,
            cache_control,
            agent: config.into(),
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
        Message::Loaded { parsed, .. } => return wire_message(parsed),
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
    body.insert("model".into(), request.model.clone());
    body.insert("stream".into(), true.into());
    body.insert("stream_options".into(), Value::Object(options));
    body.insert("max_tokens".into(), request.max_output_tokens.clone());
    body.insert("messages".into(), Value::Array(messages));
    if !request.tools.is_empty() {
        let tools = request.tools.iter().map(|tool| {
            let mut entry = Map::new();
            entry.insert("type".into(), "function".into());
            entry.insert("function".into(), tool.to_json());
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

fn starts_with_ignoring_ascii_case(text: &str, word: &str) -> bool {
    text.get(..word.len())
        .is_some_and(|start| start.eq_ignore_ascii_case(word))
}

fn mentions_overflow(body: &str) -> bool {
    body.char_indices().any(|(at, _)| {
        let rest = &body[at..];
        if starts_with_ignoring_ascii_case(rest, "maximum context")
            || starts_with_ignoring_ascii_case(rest, "too long")
        {
            return true;
        }
        if !starts_with_ignoring_ascii_case(rest, "context") {
            return false;
        }
        let mut after = rest["context".len()..].chars();
        matches!(after.next(), Some(separator) if separator.len_utf16() == 1 && !"\n\r\u{2028}\u{2029}".contains(separator))
            && starts_with_ignoring_ascii_case(after.as_str(), "length")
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
        message: format!("HTTP {status}"),
    }
}

fn stream_failure(message: &str) -> ProviderError {
    ProviderError {
        kind: ErrorKind::Retryable,
        status: None,
        retry_after_ms: None,
        message: message.to_string(),
    }
}

pub fn classify_transport_error() -> ProviderError {
    stream_failure("network error")
}

pub fn classify_body_error() -> ProviderError {
    stream_failure("stream interrupted")
}

#[derive(Clone, Debug, PartialEq)]
enum CallKey {
    Number(f64),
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

    pub fn push_payload(&mut self, payload: &str) -> (Vec<StreamEvent>, Option<ProviderError>) {
        let json: Value = match serde_json::from_str(&decode_lone_surrogates(payload)) {
            Ok(Value::Null) | Err(_) => {
                return (Vec::new(), Some(stream_failure("stream interrupted")));
            }
            Ok(json) => json,
        };
        let mut events = Vec::new();
        if json.get("error").is_some_and(truthy) {
            return (events, Some(stream_failure("stream error")));
        }
        if let Some(usage) = json.get("usage").filter(|usage| truthy(usage)) {
            events.push(StreamEvent::Usage {
                input: token_count(usage.get("prompt_tokens")),
                output: token_count(usage.get("completion_tokens")),
                cached_input: usage
                    .get("prompt_tokens_details")
                    .and_then(|details| details.get("cached_tokens"))
                    .filter(|cached| cached.is_number() || cached.is_null())
                    .cloned(),
            });
        }
        let Some(choice) = json
            .get("choices")
            .and_then(|choices| choices.get(0))
            .filter(|choice| !choice.is_null())
        else {
            return (events, None);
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
                let error = stream_failure("stream error");
                return (events, Some(error));
            }
            Some("stop") => self.finish = Finish::Stop,
            Some("tool_calls") => self.finish = Finish::ToolCalls,
            Some("length") => self.finish = Finish::Length,
            Some(other) if !other.is_empty() => self.finish = Finish::Other,
            _ => {}
        }
        (events, None)
    }

    fn merge_tool_delta(&mut self, tool_delta: &Value) {
        let id = tool_delta.get("id").and_then(Value::as_str);
        let key = match (tool_delta.get("index").filter(|index| !index.is_null()), id) {
            (Some(index), _) => CallKey::Number(index.as_f64().unwrap_or(f64::NAN)),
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
            push_joining_surrogates(&mut call.name, name);
        }
        if let Some(arguments) = function
            .and_then(|function| function.get("arguments"))
            .and_then(Value::as_str)
        {
            push_joining_surrogates(&mut call.arguments, arguments);
        }
    }

    pub fn finish(self) -> (Vec<StreamEvent>, Option<ProviderError>) {
        let mut events = Vec::new();
        for (_, call) in self.calls {
            if call.id.is_empty() || call.name.is_empty() {
                let error = ProviderError {
                    kind: ErrorKind::RejectedInput,
                    status: None,
                    retry_after_ms: None,
                    message: "tool call without id or name".to_string(),
                };
                return (events, Some(error));
            }
            events.push(StreamEvent::ToolCall { call });
        }
        events.push(StreamEvent::Done {
            finish: self.finish,
        });
        (events, None)
    }
}

fn token_count(value: Option<&Value>) -> Value {
    match value {
        Some(number @ Value::Number(_)) => number.clone(),
        _ => 0.into(),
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
            Err(_) => {
                if !request.abort.load(Ordering::SeqCst) {
                    let _ = sender.send(Err(classify_body_error()));
                }
                return;
            }
        };
        if request.abort.load(Ordering::SeqCst) {
            return;
        }
        for payload in parser.feed(&chunk[..count]) {
            let (events, error) = merger.push_payload(&payload);
            if !deliver(sender, events, error) {
                return;
            }
        }
    }
    let (events, error) = merger.finish();
    deliver(sender, events, error);
}

fn deliver(
    sender: &Sender<Result<StreamEvent, ProviderError>>,
    events: Vec<StreamEvent>,
    error: Option<ProviderError>,
) -> bool {
    for event in events {
        if sender.send(Ok(event)).is_err() {
            return false;
        }
    }
    match error {
        Some(error) => {
            let _ = sender.send(Err(error));
            false
        }
        None => true,
    }
}

struct Url<'a> {
    scheme: String,
    authority: &'a str,
    path: &'a str,
    query: Option<&'a str>,
}

fn scheme_end(text: &str) -> Option<usize> {
    let mut chars = text.char_indices();
    if !chars.next()?.1.is_ascii_alphabetic() {
        return None;
    }
    chars
        .find(|(_, character)| !(character.is_ascii_alphanumeric() || "+.-".contains(*character)))
        .and_then(|(at, character)| (character == ':').then_some(at))
}

fn split_query(text: &str) -> (&str, Option<&str>) {
    let without_fragment = text.split('#').next().unwrap_or(text);
    match without_fragment.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (without_fragment, None),
    }
}

fn http_scheme(text: &str) -> Option<(String, &str)> {
    let colon = scheme_end(text)?;
    let scheme = text[..colon].to_ascii_lowercase();
    matches!(scheme.as_str(), "http" | "https").then(|| (scheme, &text[colon + 1..]))
}

fn parse_http_url(text: &str) -> Option<Url<'_>> {
    let (scheme, rest) = http_scheme(text)?;
    let after = rest.strip_prefix("//")?;
    let (head, query) = split_query(after);
    let slash = head.find('/').unwrap_or(head.len());
    Some(Url {
        scheme,
        authority: &head[..slash],
        path: if slash == head.len() {
            "/"
        } else {
            &head[slash..]
        },
        query,
    })
}

fn percent_encode(text: &str, extra: &str) -> String {
    text.bytes()
        .map(|byte| {
            if !(0x20..=0x7e).contains(&byte) || extra.as_bytes().contains(&byte) {
                format!("%{byte:02X}")
            } else {
                char::from(byte).to_string()
            }
        })
        .collect()
}

fn dot_segment(segment: &str) -> &str {
    match segment.to_ascii_lowercase().as_str() {
        "%2e" => ".",
        ".%2e" | "%2e." | "%2e%2e" => "..",
        _ => segment,
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let pair = text
            .get(at + 1..at + 3)
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match (bytes[at], pair) {
            (b'%', Some(byte)) => {
                decoded.push(byte);
                at += 3;
            }
            (byte, _) => {
                decoded.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn ipv4_number(text: &str) -> Option<u64> {
    match text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        Some("") => Some(0),
        Some(hex) => u64::from_str_radix(hex, 16).ok(),
        None if text.len() > 1 && text.starts_with('0') => u64::from_str_radix(&text[1..], 8).ok(),
        None => text.parse().ok(),
    }
}

fn normalise_ipv4(labels: &[&str]) -> Option<String> {
    let numbers: Vec<u64> = labels
        .iter()
        .map(|label| ipv4_number(label))
        .collect::<Option<_>>()?;
    let (last, leading) = numbers.split_last()?;
    if leading.len() > 3
        || leading.iter().any(|number| *number > 255)
        || *last >= 256u64.pow(4 - leading.len() as u32)
    {
        return None;
    }
    let value = leading
        .iter()
        .enumerate()
        .fold(*last, |sum, (at, number)| sum + (number << (8 * (3 - at))));
    Some(format!(
        "{}.{}.{}.{}",
        value >> 24,
        (value >> 16) & 255,
        (value >> 8) & 255,
        value & 255
    ))
}

fn normalise_host(host: &str) -> Option<String> {
    let mapped: String = percent_decode(host)
        .chars()
        .filter_map(|c| match c {
            '\u{00AD}' | '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}' => None,
            '\u{3002}' | '\u{FF0E}' | '\u{FF61}' => Some('.'),
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0),
            other => Some(other),
        })
        .collect::<String>()
        .to_ascii_lowercase();
    if !mapped.is_ascii() {
        return Some(host.to_string());
    }
    let mut labels: Vec<&str> = mapped.split('.').collect();
    if labels.len() > 1 && labels.last() == Some(&"") {
        labels.pop();
    }
    let last = labels.last().copied().unwrap_or_default();
    let hex = last
        .strip_prefix("0x")
        .is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()));
    if hex || (!last.is_empty() && last.bytes().all(|byte| byte.is_ascii_digit())) {
        normalise_ipv4(&labels)
    } else {
        Some(mapped)
    }
}

fn fetch_authority(authority: &str) -> Option<String> {
    let host_and_port = match authority.rsplit_once('@') {
        Some(("" | ":", rest)) => rest,
        Some(_) => return None,
        None => authority,
    };
    if host_and_port.starts_with('[') {
        return Some(host_and_port.to_string());
    }
    match host_and_port.rsplit_once(':') {
        Some((_, port)) if !port.bytes().all(|byte| byte.is_ascii_digit()) => None,
        Some((host, port)) => Some(format!("{}:{port}", normalise_host(host)?)),
        None => normalise_host(host_and_port),
    }
}

fn fetch_url_if_usable(text: &str) -> Option<String> {
    let cleaned: String = text
        .trim_matches(|c: char| c <= ' ')
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .collect();
    let Some((scheme, rest)) = http_scheme(&cleaned) else {
        return scheme_end(&cleaned).map(|_| cleaned);
    };
    let (before_query, query) = split_query(rest.trim_start_matches(['/', '\\']));
    let end = before_query.find(['/', '\\']).unwrap_or(before_query.len());
    let (authority, path) = before_query.split_at(end);
    let path = path.replace('\\', "/");
    let joined = path
        .split('/')
        .map(dot_segment)
        .collect::<Vec<_>>()
        .join("/");
    let path = remove_dot_segments(if joined.is_empty() { "/" } else { &joined });
    let query = query
        .map(|query| format!("?{}", percent_encode(query, " \"#<>'")))
        .unwrap_or_default();
    Some(format!(
        "{scheme}://{}{}{query}",
        fetch_authority(authority)?,
        percent_encode(&path, " \"<>`{}^")
    ))
}

fn remove_dot_segments(path: &str) -> String {
    let segments: Vec<&str> = path.split('/').collect();
    let last = segments.len() - 1;
    let mut kept: Vec<&str> = Vec::new();
    for (index, segment) in segments.into_iter().enumerate() {
        match segment {
            "." => {
                if index == last {
                    kept.push("");
                }
            }
            ".." => {
                if kept.len() > 1 {
                    kept.pop();
                }
                if index == last {
                    kept.push("");
                }
            }
            other => kept.push(other),
        }
    }
    kept.join("/")
}

fn resolve_location(base: &str, location: &str) -> Option<String> {
    let base = parse_http_url(base)?;
    let join = |scheme: &str, authority: &str, path: &str, query: Option<&str>| {
        let query = query.map(|query| format!("?{query}")).unwrap_or_default();
        format!("{scheme}://{authority}{}{query}", remove_dot_segments(path))
    };
    if scheme_end(location).is_some() {
        let target = parse_http_url(location)?;
        return Some(join(
            &target.scheme,
            target.authority,
            target.path,
            target.query,
        ));
    }
    if let Some(network_path) = location.strip_prefix("//") {
        let absolute = format!("{}://{network_path}", base.scheme);
        let target = parse_http_url(&absolute)?;
        return Some(join(
            &target.scheme,
            target.authority,
            target.path,
            target.query,
        ));
    }
    let (path, query) = split_query(location);
    let merged = match (path, query) {
        ("", _) => base.path.to_string(),
        (path, _) if path.starts_with('/') => path.to_string(),
        (path, _) => {
            let directory = &base.path[..=base.path.rfind('/').unwrap_or(0)];
            format!("{directory}{path}")
        }
    };
    let query = if path.is_empty() && query.is_none() {
        base.query
    } else {
        query
    };
    Some(join(&base.scheme, base.authority, &merged, query))
}

fn same_origin(first: &str, second: &str) -> bool {
    match (parse_http_url(first), parse_http_url(second)) {
        (Some(first), Some(second)) => {
            first.scheme == second.scheme && first.authority.eq_ignore_ascii_case(second.authority)
        }
        _ => false,
    }
}

fn follow_redirects(
    agent: &ureq::Agent,
    first_url: String,
    authorization: &str,
    body: &str,
) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
    let mut url = first_url;
    let mut posting = true;
    let mut keep_authorization = true;
    for _ in 0..=MAX_REDIRECTS {
        let response = if posting {
            let mut request = agent.post(&url).header("content-type", "application/json");
            if keep_authorization {
                request = request.header("authorization", authorization);
            }
            request.send(body)?
        } else {
            let mut request = agent.get(&url);
            if keep_authorization {
                request = request.header("authorization", authorization);
            }
            request.call()?
        };
        let code = response.status().as_u16();
        let location = response
            .headers()
            .get("location")
            .and_then(|value| value.to_str().ok());
        let Some(location) = location.filter(|_| matches!(code, 301 | 302 | 303 | 307 | 308))
        else {
            return Ok(response);
        };
        let next = resolve_location(&url, location)
            .ok_or_else(|| ureq::Error::BadUri(location.to_string()))?;
        keep_authorization = keep_authorization && same_origin(&next, &url);
        posting = posting && matches!(code, 307 | 308);
        url = next;
    }
    Err(ureq::Error::TooManyRedirects)
}

fn call_model(
    agent: &ureq::Agent,
    base_url: &str,
    authorization: &str,
    body: String,
    request: &Request,
    sender: &Sender<Result<StreamEvent, ProviderError>>,
) {
    let first_url = fetch_url_if_usable(&format!("{base_url}/chat/completions"));
    let response = match first_url
        .ok_or(ureq::Error::BadUri(String::new()))
        .and_then(|url| follow_redirects(agent, url, authorization, &body))
    {
        Ok(response) => response,
        Err(_) => {
            if !request.abort.load(Ordering::SeqCst) {
                let _ = sender.send(Err(classify_transport_error()));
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
        let bytes = response
            .into_body()
            .with_config()
            .limit(u64::MAX)
            .read_to_vec()
            .unwrap_or_default();
        let text = String::from_utf8_lossy(&bytes);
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
        let agent = self.agent.clone();
        std::thread::spawn(move || {
            let authorization = match auth() {
                Ok(authorization) => authorization,
                Err(message) => {
                    let _ = sender.send(Err(ProviderError {
                        kind: ErrorKind::Fatal,
                        status: None,
                        retry_after_ms: None,
                        message,
                    }));
                    return;
                }
            };
            let body =
                escape_lone_surrogates(build_request_body(&request, cache_control).to_string());
            call_model(&agent, &base_url, &authorization, body, &request, &sender);
        });
        receiver
    }
}

#[cfg(test)]
mod tests;
