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

const SESSION: &str = include_str!("../../../test/golden/session.json");

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("mizero-transcript-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn the_hash_kept_in_meta_json_is_the_sha256_of_the_written_transcript() {
    let golden: Value = serde_json::from_str(SESSION).unwrap();
    let case = &golden["transcript"];
    let dir = scratch("meta-hash");
    let path = dir.join("transcript.json");
    let hash = save_transcript(&path, &messages(&case["messages"])).unwrap();
    let written = std::fs::read(&path).unwrap();
    assert_eq!(written, case["text"].as_str().unwrap().as_bytes());
    assert_eq!(hash, sha256_hex(&written));
    assert_eq!(hash, case["hash"].as_str().unwrap());
    let meta = crate::session::store::Meta {
        id: "20261218-120304-abcd".to_string(),
        cwd: "<ROOT>/work".to_string(),
        model: serde_json::json!("anthropic/claude-opus-5.5"),
        created_at: "2026-12-18T12:03:04.567Z".to_string(),
        turns: 1,
        input_tokens: 0.0,
        output_tokens: 0.0,
        transcript_hash: hash,
        tracked_cwd: "<ROOT>/work".to_string(),
    };
    crate::session::store::save_meta(&dir, &meta).unwrap();
    let meta_text = std::fs::read_to_string(dir.join("meta.json")).unwrap();
    assert_eq!(meta_text, case["metaText"].as_str().unwrap());
    let stored: Value = serde_json::from_str(&meta_text).unwrap();
    assert_eq!(
        stored["transcriptHash"].as_str().unwrap(),
        sha256_hex(&std::fs::read(&path).unwrap())
    );
    let _ = std::fs::remove_dir_all(&dir);
}

const RELOAD: &str = include_str!("../../../test/golden/reload.json");

fn reload_case(case: &Value) -> (Option<Reloaded>, String) {
    let name = case["name"].as_str().unwrap().replace(' ', "-");
    let dir = scratch(&format!("reload-{name}"));
    std::fs::write(
        dir.join("transcript.json"),
        case["fileText"].as_str().unwrap(),
    )
    .unwrap();
    let outcome = reload(
        &dir,
        case["hash"].as_str().unwrap(),
        &messages(&case["messages"]),
        case["saved"].as_u64().unwrap() as usize,
    );
    let journal = std::fs::read_to_string(dir.join("journal.jsonl")).unwrap_or_default();
    let _ = std::fs::remove_dir_all(&dir);
    (outcome, journal)
}

fn journal_without_time(text: &str) -> Vec<Value> {
    text.lines()
        .map(|line| {
            let mut value: Value = serde_json::from_str(line).unwrap();
            let object = value.as_object_mut().unwrap();
            assert!(object.keys().next().is_some_and(|k| k == "t"));
            let rest: serde_json::Map<String, Value> = object
                .iter()
                .filter(|(k, _)| k.as_str() != "t")
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            Value::Object(rest)
        })
        .collect()
}

#[test]
fn reload_returns_the_golden_outcome_for_each_case() {
    let golden: Value = serde_json::from_str(RELOAD).unwrap();
    let cases = golden["reload"].as_array().unwrap();
    assert_eq!(cases.len(), 5);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        assert_eq!(
            sha256_hex(case["savedText"].as_str().unwrap().as_bytes()),
            case["hash"].as_str().unwrap(),
            "{name}"
        );
        let (outcome, journal) = reload_case(case);
        let expected = &case["outcome"];
        match outcome {
            None => {
                assert!(expected.is_null(), "{name}: no outcome");
                assert_eq!(journal, "", "{name}");
            }
            Some(reloaded) => {
                assert!(!expected.is_null(), "{name}: unexpected outcome");
                assert_eq!(
                    to_values(&reloaded.messages),
                    expected["messages"],
                    "{name}"
                );
                let golden_journal = journal_without_time(case["journal"].as_str().unwrap());
                if name == "invalid JSON" {
                    let note = reloaded.note.as_str();
                    assert!(
                        note.starts_with("[harness] transcript.json could not be loaded (")
                            && note.ends_with(')')
                            && note.len()
                                > "[harness] transcript.json could not be loaded ()".len(),
                        "{name}: {note}"
                    );
                    let rows = journal_without_time(&journal);
                    assert_eq!(rows.len(), 1, "{name}");
                    assert_eq!(rows[0]["type"], "transcript_edit", "{name}");
                    assert!(rows[0]["error"].as_str().is_some_and(|e| !e.is_empty()));
                    assert_eq!(
                        note,
                        format!(
                            "[harness] transcript.json could not be loaded ({})",
                            rows[0]["error"].as_str().unwrap()
                        )
                    );
                } else {
                    assert_eq!(reloaded.note, expected["note"].as_str().unwrap(), "{name}");
                    assert_eq!(journal_without_time(&journal), golden_journal, "{name}");
                }
            }
        }
    }
}
