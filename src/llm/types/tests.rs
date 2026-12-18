use super::*;
use serde_json::Value;

const TRANSCRIPT: &str = include_str!("../../../test/golden/transcript.json");
const CHAT: &str = include_str!("../../../test/golden/chat-completions.json");

fn golden(source: &str) -> Value {
    serde_json::from_str(source).unwrap()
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

#[test]
fn error_kind_has_empty_and_the_journal_names() {
    let names = [
        (ErrorKind::Retryable, "retryable"),
        (ErrorKind::Empty, "empty"),
        (ErrorKind::Overflow, "overflow"),
        (ErrorKind::RejectedInput, "rejected_input"),
        (ErrorKind::Auth, "auth"),
        (ErrorKind::Fatal, "fatal"),
    ];
    for (kind, name) in names {
        assert_eq!(kind.as_str(), name);
    }
    assert_ne!(ErrorKind::Empty, ErrorKind::Retryable);
}

#[test]
fn messages_serialise_to_the_transcript_text_with_key_order() {
    let transcript = golden(TRANSCRIPT);
    let mut checked = 0;
    for case in transcript["pretty"].as_array().unwrap() {
        for given in case["messages"].as_array().unwrap() {
            assert_eq!(message(given).to_json().to_string(), given.to_string());
            checked += 1;
        }
    }
    assert!(checked >= 10);
}

#[test]
fn conversation_messages_serialise_to_the_golden_text() {
    let chat = golden(CHAT);
    for (name, conversation) in chat["conversations"].as_object().unwrap() {
        for given in conversation.as_array().unwrap() {
            assert_eq!(
                message(given).to_json().to_string(),
                given.to_string(),
                "{name}"
            );
        }
    }
}

#[test]
fn an_assistant_with_an_empty_tool_calls_array_keeps_it() {
    let transcript = golden(TRANSCRIPT);
    let case = transcript["pretty"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "empty-tool-calls-array")
        .unwrap();
    let given = &case["messages"][0];
    assert_eq!(message(given).to_json().to_string(), given.to_string());
    assert!(given.to_string().contains("\"toolCalls\":[]"));
}

#[test]
fn tool_specs_serialise_like_the_golden_bash_spec() {
    let chat = golden(CHAT);
    let bash = spec(&chat["bashSpec"]);
    assert_eq!(bash.name, "bash");
    assert_eq!(bash.to_json().to_string(), chat["bashSpec"].to_string());
}
