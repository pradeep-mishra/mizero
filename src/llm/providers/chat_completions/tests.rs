use super::*;
use crate::llm::sse::SseParser;
use crate::llm::types::{
    ErrorKind, Finish, Message, ProviderError, StreamEvent, ToolCall, ToolSpec,
};
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

const GOLDEN: &str = include_str!("../../../../test/golden/chat-completions.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap().to_string()
}

fn tool_call(value: &Value) -> ToolCall {
    ToolCall {
        id: text(value, "id"),
        name: text(value, "name"),
        arguments: text(value, "arguments"),
    }
}

fn message(value: &Value) -> Message {
    match value["role"].as_str().unwrap() {
        "user" => Message::User {
            content: text(value, "content"),
        },
        "assistant" => Message::Assistant {
            content: text(value, "content"),
            reasoning: value
                .get("reasoning")
                .map(|r| r.as_str().unwrap().to_string()),
            tool_calls: value
                .get("toolCalls")
                .map(|list| list.as_array().unwrap().iter().map(tool_call).collect()),
        },
        "tool" => Message::Tool {
            tool_call_id: text(value, "toolCallId"),
            content: text(value, "content"),
        },
        other => panic!("unknown role {other}"),
    }
}

fn spec(value: &Value) -> ToolSpec {
    ToolSpec {
        name: text(value, "name"),
        description: text(value, "description"),
        parameters: value["parameters"].clone(),
    }
}

fn event_json(event: &StreamEvent) -> Value {
    let mut map = serde_json::Map::new();
    match event {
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
            let name = match finish {
                Finish::Stop => "stop",
                Finish::ToolCalls => "tool_calls",
                Finish::Length => "length",
                Finish::Other => "other",
            };
            map.insert("type".into(), "done".into());
            map.insert("finish".into(), name.into());
        }
    }
    Value::Object(map)
}

fn request_for(golden: &Value, conversation: &str, with_tools: bool) -> Request {
    let messages: Vec<Message> = match golden["conversations"].get(conversation) {
        Some(list) => list.as_array().unwrap().iter().map(message).collect(),
        None => {
            vec![Message::User {
                content: "hi".to_string(),
            }]
        }
    };
    Request {
        model: golden["model"].clone(),
        system: golden["system"].as_str().unwrap().to_string(),
        messages,
        tools: if with_tools {
            vec![spec(&golden["bashSpec"])]
        } else {
            Vec::new()
        },
        max_output_tokens: golden["maxOutputTokens"].clone(),
        abort: Arc::new(AtomicBool::new(false)),
    }
}

fn error_view(error: &ProviderError) -> Value {
    serde_json::json!({
        "kind": error.kind.as_str(),
        "message": error.message,
        "status": error.status,
        "retryAfterMs": error.retry_after_ms,
        "body": error.body,
    })
}

#[test]
fn request_bodies_equal_the_golden_text_with_and_without_cache_control() {
    let golden = golden();
    let requests = golden["requests"].as_array().unwrap();
    assert!(requests.len() >= 20);
    let mut with_cache = 0;
    let mut without_cache = 0;
    for entry in requests {
        let name = entry["name"].as_str().unwrap();
        let cache = entry["cacheControl"].as_bool().unwrap();
        let request = request_for(&golden, name, name != "no-tools");
        let body = build_request_body(&request, cache);
        assert_eq!(
            body.to_string(),
            entry["bodyText"].as_str().unwrap(),
            "{name} cache {cache}"
        );
        if cache {
            with_cache += 1
        } else {
            without_cache += 1
        }
    }
    assert_eq!(with_cache, without_cache);
}

#[test]
fn the_tool_call_conversation_has_the_wire_shape_the_task_names() {
    let golden = golden();
    let request = request_for(&golden, "tool-call-and-result", true);
    let body = build_request_body(&request, false);
    let keys: Vec<&String> = body.as_object().unwrap().keys().collect();
    assert_eq!(
        keys,
        [
            "model",
            "stream",
            "stream_options",
            "max_tokens",
            "messages",
            "tools"
        ]
    );
    assert_eq!(body["stream_options"]["include_usage"], true);
    assert_eq!(body["max_tokens"], 32000);
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][2]["tool_calls"][0]["type"], "function");
    assert_eq!(body["messages"][3]["tool_call_id"], "call_1");
    assert_eq!(body["tools"].as_array().unwrap().len(), 1);
    assert_eq!(body["tools"][0]["function"]["name"], "bash");
}

#[test]
fn cache_control_marks_the_first_and_last_message_only() {
    let golden = golden();
    let request = request_for(&golden, "assistant-text-with-tool-call", true);
    let body = build_request_body(&request, true);
    let messages = body["messages"].as_array().unwrap();
    let marked: Vec<bool> = messages.iter().map(|m| m["content"].is_array()).collect();
    assert_eq!(marked, [true, false, false, false, true]);
    let off = build_request_body(&request, false);
    assert!(!off.to_string().contains("cache_control"));
}

fn run_stream(sse_text: &str) -> (Vec<Value>, Option<ProviderError>) {
    let mut parser = SseParser::new();
    let mut merger = ChunkMerger::new();
    let mut events = Vec::new();
    for payload in parser.feed(sse_text.as_bytes()) {
        let (batch, error) = merger.push_payload(&payload);
        events.extend(batch.iter().map(event_json));
        if error.is_some() {
            return (events, error);
        }
    }
    let (batch, error) = merger.finish();
    events.extend(batch.iter().map(event_json));
    (events, error)
}

fn check_stream_case(case: &Value) {
    let sse_text = case["sse"].as_str().unwrap();
    let name = case["name"].as_str().unwrap();
    let (events, error) = run_stream(sse_text);
    let want: Vec<String> = case["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e.to_string())
        .collect();
    let got: Vec<String> = events.iter().map(|e| e.to_string()).collect();
    assert_eq!(got, want, "{name} events");
    match (&error, case.get("error")) {
        (None, None) => {}
        (Some(got), Some(want)) => {
            assert_eq!(
                got.kind.as_str(),
                want["kind"].as_str().unwrap(),
                "{name} kind"
            );
            assert_eq!(
                got.message,
                want["message"].as_str().unwrap(),
                "{name} message"
            );
            assert_eq!(got.body.as_deref(), want["body"].as_str(), "{name} body");
            assert_eq!(got.status, None, "{name} status");
        }
        (got, want) => panic!("{name}: got {got:?}, wanted {want:?}"),
    }
}

fn check_stream_named(names: &[&str]) {
    let golden = golden();
    for name in names {
        let case = golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == *name && c["sse"].is_string())
            .unwrap_or_else(|| panic!("golden has no stream case {name}"));
        check_stream_case(case);
    }
}

const TEXT_REASONING_USAGE: [&str; 4] = ["text", "reasoning-content", "reasoning", "usage-plain"];
const CRLF_AND_TEXT_THEN_TOOL: [&str; 2] = ["crlf-stream", "text-then-tool-call"];
const KEYED_BY_ID: [&str; 3] = [
    "tool-call-by-id",
    "tool-call-index-then-id-only",
    "two-tool-calls",
];
const NO_ID: [&str; 1] = ["tool-call-without-id"];
const NO_NAME: [&str; 1] = ["tool-call-without-name"];
const ERROR_CHUNK: [&str; 3] = [
    "error-chunk",
    "error-chunk-after-text",
    "error-chunk-without-message",
];
const FINISH_ERROR: [&str; 2] = ["finish-error", "text-and-finish-error-in-one-chunk"];
const FINISH_OTHER: [&str; 2] = ["finish-other", "finish-missing"];
const EMPTY: [&str; 4] = ["only-done", "empty-body", "empty-delta", "no-choices-chunk"];
const BAD_JSON: [&str; 2] = ["bad-json", "bad-json-after-text"];

const NAMED_COUNT: usize = TEXT_REASONING_USAGE.len()
    + CRLF_AND_TEXT_THEN_TOOL.len()
    + KEYED_BY_ID.len()
    + NO_ID.len()
    + NO_NAME.len()
    + ERROR_CHUNK.len()
    + FINISH_ERROR.len()
    + FINISH_OTHER.len()
    + EMPTY.len()
    + BAD_JSON.len();

fn named_below(name: &str) -> bool {
    [
        &TEXT_REASONING_USAGE[..],
        &CRLF_AND_TEXT_THEN_TOOL[..],
        &KEYED_BY_ID[..],
        &NO_ID[..],
        &NO_NAME[..],
        &ERROR_CHUNK[..],
        &FINISH_ERROR[..],
        &FINISH_OTHER[..],
        &EMPTY[..],
        &BAD_JSON[..],
    ]
    .iter()
    .any(|names| names.contains(&name))
}

#[test]
fn every_golden_stream_case_not_named_in_its_own_test_gives_the_same_events_or_error() {
    let golden = golden();
    let (mut ran, mut named) = (0, 0);
    for case in golden["stream"].as_array().unwrap() {
        if case["sse"].as_str().is_none() {
            continue;
        }
        if named_below(case["name"].as_str().unwrap()) {
            named += 1;
            continue;
        }
        check_stream_case(case);
        ran += 1;
    }
    assert_eq!(named, NAMED_COUNT);
    assert!(ran + named >= 41);
}

#[test]
fn text_reasoning_usage_and_done_are_mapped() {
    check_stream_named(&TEXT_REASONING_USAGE);
}

#[test]
fn a_crlf_stream_and_text_before_a_tool_call_map_to_the_golden_events() {
    check_stream_named(&CRLF_AND_TEXT_THEN_TOOL);
}

#[test]
fn tool_calls_with_no_index_are_keyed_by_id_and_stay_separate() {
    check_stream_named(&KEYED_BY_ID);
}

#[test]
fn a_tool_call_without_an_id_is_rejected_input() {
    check_stream_named(&NO_ID);
}

#[test]
fn a_tool_call_with_an_id_but_no_name_is_rejected_input() {
    check_stream_named(&NO_NAME);
}

#[test]
fn an_error_chunk_mid_stream_is_retryable() {
    check_stream_named(&ERROR_CHUNK);
}

#[test]
fn finish_reason_error_is_retryable() {
    check_stream_named(&FINISH_ERROR);
}

#[test]
fn an_unknown_or_missing_finish_reason_maps_to_other() {
    check_stream_named(&FINISH_OTHER);
}

#[test]
fn an_empty_body_or_only_done_ends_cleanly() {
    check_stream_named(&EMPTY);
}

#[test]
fn bad_json_is_a_retryable_interruption_after_the_text_so_far() {
    check_stream_named(&BAD_JSON);
}

#[test]
fn tool_call_fragments_merge_by_index_and_by_id() {
    let golden = golden();
    for name in [
        "tool-call-by-index",
        "tool-call-by-id",
        "tool-call-name-split",
        "two-tool-calls",
        "tool-call-index-zero-is-a-key",
    ] {
        let case = golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let (events, error) = run_stream(case["sse"].as_str().unwrap());
        assert!(error.is_none(), "{name}");
        let calls = events.iter().filter(|e| e["type"] == "tool_call").count();
        assert_eq!(
            calls,
            case["events"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|e| e["type"] == "tool_call")
                .count(),
            "{name}"
        );
        assert!(calls >= 1, "{name}");
        assert_eq!(events.last().unwrap()["type"], "done", "{name}");
    }
}

#[test]
fn a_tool_call_without_id_or_name_is_rejected_input() {
    let golden = golden();
    for name in [
        "tool-call-without-id",
        "tool-call-without-name",
        "tool-call-index-then-id-only",
    ] {
        let case = golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let (_, error) = run_stream(case["sse"].as_str().unwrap());
        let error = error.unwrap_or_else(|| panic!("{name}: no error"));
        assert_eq!(error.kind, ErrorKind::RejectedInput, "{name}");
        assert_eq!(error.message, "tool call without id or name");
    }
}

#[test]
fn an_error_chunk_or_finish_reason_error_is_a_retryable_stream_error() {
    let golden = golden();
    for (name, body) in [
        ("error-chunk", "upstream boom"),
        ("error-chunk-without-message", "stream error"),
        ("error-chunk-after-text", "later boom"),
        ("finish-error", "finish_reason error"),
    ] {
        let case = golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let (_, error) = run_stream(case["sse"].as_str().unwrap());
        let error = error.unwrap();
        assert_eq!(error.kind, ErrorKind::Retryable, "{name}");
        assert_eq!(error.message, "stream error", "{name}");
        assert_eq!(error.body.as_deref(), Some(body), "{name}");
    }
}

#[test]
fn unparseable_json_is_a_retryable_stream_interrupted() {
    let golden = golden();
    for name in ["bad-json", "bad-json-after-text"] {
        let case = golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let (_, error) = run_stream(case["sse"].as_str().unwrap());
        let error = error.unwrap();
        assert_eq!(error.kind, ErrorKind::Retryable);
        assert_eq!(error.message, "stream interrupted");
    }
}

#[test]
fn reasoning_content_wins_over_reasoning_and_usage_keeps_cached_tokens() {
    let golden = golden();
    let find = |name: &str| {
        golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap()
            .clone()
    };
    let (events, _) = run_stream(
        find("reasoning-content-wins-over-reasoning")["sse"]
            .as_str()
            .unwrap(),
    );
    assert_eq!(events[0]["delta"], "A");
    let (events, _) = run_stream(find("usage-cached")["sse"].as_str().unwrap());
    let usage = events.iter().find(|e| e["type"] == "usage").unwrap();
    assert_eq!(usage["cachedInput"], 64);
    let (events, _) = run_stream(find("usage-cached-zero")["sse"].as_str().unwrap());
    assert_eq!(events[0]["cachedInput"], 0);
    let (events, _) = run_stream(find("usage-missing-fields")["sse"].as_str().unwrap());
    assert_eq!(events[0]["input"], 0);
    assert!(events[0].get("cachedInput").is_none());
}

#[test]
fn each_finish_reason_maps_like_typescript() {
    let golden = golden();
    for (name, finish) in [
        ("finish-stop", "stop"),
        ("finish-tool-calls", "tool_calls"),
        ("finish-length", "length"),
        ("finish-other", "other"),
        ("finish-missing", "other"),
        ("finish-last-one-wins", "stop"),
    ] {
        let case = golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let (events, error) = run_stream(case["sse"].as_str().unwrap());
        assert!(error.is_none(), "{name}");
        assert_eq!(events.last().unwrap()["finish"], finish, "{name}");
    }
}

#[test]
fn classify_equals_the_golden_for_every_status_body_and_header() {
    let golden = golden();
    let cases = golden["classify"].as_array().unwrap();
    assert!(cases.len() >= 40);
    for case in cases {
        let status = case["status"].as_u64().unwrap() as u16;
        let body = case["body"].as_str().unwrap();
        let header = case["header"].as_str();
        let error = classify(status, body, header);
        let label = format!("{status} {body:?} {header:?}");
        assert_eq!(
            error.kind.as_str(),
            case["kind"].as_str().unwrap(),
            "{label}"
        );
        assert_eq!(error.message, case["message"].as_str().unwrap(), "{label}");
        assert_eq!(error.status, Some(status), "{label}");
        assert_eq!(
            error.retry_after_ms,
            case["retryAfterMs"].as_u64(),
            "{label}"
        );
        assert_eq!(error.body.as_deref(), case["errorBody"].as_str(), "{label}");
    }
}

#[test]
fn the_overflow_separator_is_one_javascript_dot() {
    let kind = |body: &str| classify(400, body, None).kind;
    for yes in [
        "context length",
        "context_length",
        "CONTEXT-LENGTH",
        "context\tlength",
        "context\u{85}length",
        "context\u{a0}length",
        "contextélength",
        "contextİlength",
        "CONTEXT\u{130}LENGTH",
    ] {
        assert_eq!(kind(yes), ErrorKind::Overflow, "{yes:?}");
    }
    for no in [
        "contextlength",
        "context\nlength",
        "context\rlength",
        "context\u{2028}length",
        "context\u{2029}length",
        "context\u{1F600}length",
        "context  length",
    ] {
        assert_eq!(kind(no), ErrorKind::RejectedInput, "{no:?}");
    }
}

#[test]
fn the_named_status_classes() {
    let kind = |status: u16, body: &str| classify(status, body, None).kind;
    assert_eq!(kind(429, "x"), ErrorKind::Retryable);
    assert_eq!(kind(500, "x"), ErrorKind::Retryable);
    assert_eq!(kind(503, "x"), ErrorKind::Retryable);
    assert_eq!(kind(401, "x"), ErrorKind::Auth);
    assert_eq!(kind(403, "x"), ErrorKind::Auth);
    assert_eq!(kind(400, "context length exceeded"), ErrorKind::Overflow);
    assert_eq!(kind(400, "maximum context"), ErrorKind::Overflow);
    assert_eq!(kind(400, "prompt is too long"), ErrorKind::Overflow);
    assert_eq!(kind(400, "bad"), ErrorKind::RejectedInput);
    assert_eq!(
        kind(422, "context length exceeded"),
        ErrorKind::RejectedInput
    );
    assert_eq!(kind(404, "x"), ErrorKind::Fatal);
    assert_eq!(kind(418, "x"), ErrorKind::Fatal);
}

#[test]
fn retry_after_integer_seconds_up_to_thirty_are_honoured() {
    let after = |header: &str| classify(429, "x", Some(header)).retry_after_ms;
    assert_eq!(after("5"), Some(5000));
    assert_eq!(after("30"), Some(30000));
    assert_eq!(after("0"), Some(0));
    assert_eq!(after("007"), Some(7000));
    for bad in [
        "31",
        "abc",
        "-1",
        "1.5",
        "1e3",
        "99999999999999999999",
        "Wed, 21 Oct 2026 07:28:00 GMT",
        "2 3",
        "",
    ] {
        assert_eq!(after(bad), None, "{bad:?}");
    }
    assert_eq!(classify(429, "x", None).retry_after_ms, None);
}

#[test]
fn a_timeout_or_connection_failure_is_a_retryable_network_error() {
    let golden = golden();
    let want = golden["stream"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "network-error")
        .unwrap()["error"]
        .clone();
    assert_eq!(want["kind"], "retryable");
    assert_eq!(want["message"], "network error");
    let error = classify_transport_error();
    assert_eq!(
        error_view(&error),
        serde_json::json!({"kind": "retryable", "message": "network error", "status": null, "retryAfterMs": null, "body": null})
    );
}

#[test]
fn a_body_read_failure_is_a_retryable_stream_interrupted() {
    let golden = golden();
    let want = golden["stream"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "body-interrupted")
        .unwrap()["error"]
        .clone();
    assert_eq!(want["message"], "stream interrupted");
    let error = classify_body_error();
    assert_eq!(error.kind, ErrorKind::Retryable);
    assert_eq!(error.message, "stream interrupted");
    assert_eq!(error.status, None);
}

#[test]
fn events_from_a_chunk_that_also_fails_are_kept_before_the_error() {
    let golden = golden();
    let find = |name: &str| {
        golden["stream"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap()
            .clone()
    };
    let expect = [
        (
            "text-and-finish-error-in-one-chunk",
            vec!["text"],
            "finish_reason error",
        ),
        (
            "usage-text-and-finish-error-in-one-chunk",
            vec!["usage", "text"],
            "finish_reason error",
        ),
        (
            "reasoning-and-finish-error-in-one-chunk",
            vec!["reasoning"],
            "finish_reason error",
        ),
        ("error-object-with-usage-and-text", vec![], "boom"),
        (
            "tool-call-fragment-and-finish-error-in-one-chunk",
            vec![],
            "finish_reason error",
        ),
        ("valid-call-then-error-chunk", vec![], "late"),
        ("tool-call-index-then-id-only", vec!["tool_call"], ""),
    ];
    for (name, types, body) in expect {
        let case = find(name);
        let (events, error) = run_stream(case["sse"].as_str().unwrap());
        let got: Vec<&str> = events.iter().map(|e| e["type"].as_str().unwrap()).collect();
        assert_eq!(got, types, "{name}");
        let error = error.unwrap_or_else(|| panic!("{name}: no error"));
        if !body.is_empty() {
            assert_eq!(error.body.as_deref(), Some(body), "{name}");
        }
        assert_eq!(
            error.kind.as_str(),
            case["error"]["kind"].as_str().unwrap(),
            "{name}"
        );
    }
}
