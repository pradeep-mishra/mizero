use super::*;
use crate::llm::types::{Message, ToolCall};
use serde_json::Value;

const GOLDEN: &str = include_str!("../../../test/golden/compact.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn message(value: &Value) -> Message {
    let text = |key: &str| value[key].as_str().unwrap().to_string();
    match value["role"].as_str().unwrap() {
        "user" => Message::User {
            content: text("content"),
        },
        "tool" => Message::Tool {
            tool_call_id: text("toolCallId"),
            content: text("content"),
        },
        _ => Message::Assistant {
            content: text("content"),
            reasoning: value["reasoning"].as_str().map(str::to_string),
            tool_calls: value["toolCalls"].as_array().map(|calls| {
                calls
                    .iter()
                    .map(|call| ToolCall {
                        id: call["id"].as_str().unwrap().to_string(),
                        name: call["name"].as_str().unwrap().to_string(),
                        arguments: call["arguments"].as_str().unwrap().to_string(),
                    })
                    .collect()
            }),
        },
    }
}

fn messages(list: &Value) -> Vec<Message> {
    list.as_array().unwrap().iter().map(message).collect()
}

#[test]
fn reserve_is_the_golden_number() {
    assert_eq!(RESERVE as f64, golden()["reserve"].as_f64().unwrap());
}

#[test]
fn estimate_equals_the_golden_for_every_case() {
    let golden = golden();
    let cases = golden["estimates"].as_array().unwrap();
    assert_eq!(cases.len(), 15);
    for case in cases {
        let list = messages(&case["messages"]);
        assert_eq!(
            estimate(case["system"].as_str().unwrap(), &list),
            case["value"].as_f64().unwrap(),
            "{} / {}",
            case["name"],
            case["system"]
        );
    }
}

#[test]
fn estimate_counts_utf16_units_and_ignores_reasoning() {
    let list = vec![Message::Assistant {
        content: "😀😀".to_string(),
        reasoning: Some("r".repeat(400)),
        tool_calls: None,
    }];
    assert_eq!(estimate("😀", &list), 1.5);
}

#[test]
fn tail_start_equals_the_golden_index_for_every_budget() {
    let golden = golden();
    let inputs = &golden["tailInputs"];
    let cases = golden["tails"].as_array().unwrap();
    assert_eq!(cases.len(), 22);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let list = if name == "empty" {
            Vec::new()
        } else {
            messages(&inputs[name])
        };
        assert_eq!(list.len() as u64, case["length"].as_u64().unwrap());
        assert_eq!(
            tail_start(&list, case["budget"].as_f64().unwrap()),
            case["index"].as_u64().unwrap() as usize,
            "{name} window {} budget {}",
            case["window"],
            case["budget"]
        );
    }
}

#[test]
fn tail_start_never_splits_a_tool_call_from_its_result() {
    let golden = golden();
    let list = messages(&golden["tailInputs"]["long"]);
    for budget in (0..30000).step_by(250) {
        let index = tail_start(&list, budget as f64);
        assert!(
            index >= list.len() || !matches!(list[index], Message::Tool { .. }),
            "budget {budget}"
        );
    }
}

#[test]
fn the_summary_prompt_is_the_golden_text() {
    assert_eq!(SUMMARY_PROMPT, golden()["summaryPrompt"].as_str().unwrap());
}
