use super::*;
use serde_json::Value;

const TRANSCRIPT: &str = include_str!("../../../test/golden/transcript.json");
const CHAT: &str = include_str!("../../../test/golden/chat-completions.json");

fn golden(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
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
fn messages_round_trip_to_the_transcript_text_with_key_order() {
    let transcript = golden(TRANSCRIPT);
    let mut checked = 0;
    for case in transcript["pretty"].as_array().unwrap() {
        for message in case["messages"].as_array().unwrap() {
            let parsed =
                Message::from_json(message).unwrap_or_else(|| panic!("{message} did not parse"));
            assert_eq!(parsed.to_json().to_string(), message.to_string());
            checked += 1;
        }
    }
    assert!(checked >= 10);
}

#[test]
fn conversation_messages_round_trip() {
    let chat = golden(CHAT);
    for (name, conversation) in chat["conversations"].as_object().unwrap() {
        for message in conversation.as_array().unwrap() {
            let parsed = Message::from_json(message)
                .unwrap_or_else(|| panic!("{name}: {message} did not parse"));
            assert_eq!(parsed.to_json().to_string(), message.to_string(), "{name}");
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
    let message = &case["messages"][0];
    let parsed = Message::from_json(message).unwrap();
    assert_eq!(parsed.to_json().to_string(), message.to_string());
    assert!(message.to_string().contains("\"toolCalls\":[]"));
}

#[test]
fn invalid_messages_do_not_parse() {
    let transcript = golden(TRANSCRIPT);
    for case in transcript["isMessageList"].as_array().unwrap() {
        let list = &case["value"];
        if case["name"] == "unknown-role"
            || case["name"] == "content-not-a-string"
            || case["name"] == "missing-role"
        {
            assert!(Message::from_json(&list[0]).is_none(), "{}", case["name"]);
        }
    }
}

#[test]
fn stream_events_serialise_to_the_golden_event_text() {
    let chat = golden(CHAT);
    let mut seen = std::collections::BTreeSet::new();
    for case in chat["stream"].as_array().unwrap() {
        for event in case["events"].as_array().unwrap() {
            let parsed =
                StreamEvent::from_json(event).unwrap_or_else(|| panic!("{event} did not parse"));
            assert_eq!(parsed.to_json().to_string(), event.to_string());
            seen.insert(event["type"].as_str().unwrap().to_string());
        }
    }
    let expected: Vec<String> = ["done", "reasoning", "text", "tool_call", "usage"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    assert_eq!(seen.into_iter().collect::<Vec<_>>(), expected);
}

#[test]
fn tool_specs_serialise_like_the_golden_bash_spec() {
    let chat = golden(CHAT);
    let spec = ToolSpec::from_json(&chat["bashSpec"]).unwrap();
    assert_eq!(spec.name, "bash");
    assert_eq!(spec.to_json().to_string(), chat["bashSpec"].to_string());
}
