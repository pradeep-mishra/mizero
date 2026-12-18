use super::*;
use crate::llm::types::{Message, ToolCall};
use serde_json::Value;

const TRANSCRIPT: &str = include_str!("../../../test/golden/transcript.json");

fn golden() -> Value {
    serde_json::from_str(TRANSCRIPT).unwrap()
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

fn messages(value: &Value) -> Vec<Message> {
    value.as_array().unwrap().iter().map(message).collect()
}

fn to_values(list: &[Message]) -> Value {
    Value::Array(list.iter().map(Message::to_json).collect())
}

#[test]
fn sha256_matches_the_published_digests() {
    assert_eq!(
        sha256_hex(b""),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    let million = vec![b'a'; 1_000_000];
    assert_eq!(
        sha256_hex(&million),
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
}

#[test]
fn sha256_matches_every_golden_vector() {
    let golden = golden();
    let vectors = golden["sha256"].as_array().unwrap();
    assert!(vectors.len() >= 13);
    for vector in vectors {
        let input: Vec<u8> = match vector.get("repeat") {
            Some(repeat) => {
                let ch = repeat["char"].as_str().unwrap().as_bytes()[0];
                vec![ch; repeat["count"].as_u64().unwrap() as usize]
            }
            None => vector["input"].as_str().unwrap().as_bytes().to_vec(),
        };
        assert_eq!(
            sha256_hex(&input),
            vector["hex"].as_str().unwrap(),
            "{}",
            vector["name"]
        );
    }
}

#[test]
fn is_message_list_accepts_and_rejects_the_golden_lists() {
    let golden = golden();
    let cases = golden["isMessageList"].as_array().unwrap();
    assert!(cases.len() >= 30);
    let mut accepted = 0;
    let mut rejected = 0;
    for case in cases {
        let valid = case["valid"].as_bool().unwrap();
        assert_eq!(is_message_list(&case["value"]), valid, "{}", case["name"]);
        if valid {
            accepted += 1;
        } else {
            rejected += 1;
        }
    }
    assert!(accepted >= 5 && rejected >= 15);
}

#[test]
fn pretty_transcript_equals_the_golden_text() {
    let golden = golden();
    let cases = golden["pretty"].as_array().unwrap();
    assert!(cases.len() >= 3);
    for case in cases {
        let list = messages(&case["messages"]);
        let text = transcript_text(&list);
        assert_eq!(text, case["text"].as_str().unwrap(), "{}", case["name"]);
        assert_eq!(
            sha256_hex(text.as_bytes()),
            case["hash"].as_str().unwrap(),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn an_empty_transcript_is_two_brackets_with_no_newline() {
    assert_eq!(transcript_text(&[]), "[]");
}

#[test]
fn insert_tool_result_places_each_result_as_the_golden_does() {
    let golden = golden();
    let cases = golden["insertToolResult"].as_array().unwrap();
    assert_eq!(cases.len(), 5);
    for case in cases {
        let mut list = messages(&case["messages"]);
        let tool = message(&case["tool"]);
        insert_tool_result(&mut list, tool);
        assert_eq!(to_values(&list), case["result"], "{}", case["name"]);
    }
}
