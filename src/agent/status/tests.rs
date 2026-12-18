use super::*;
use serde_json::Value;

const STATUS: &str = include_str!("../../../test/golden/status.json");

fn golden() -> Value {
    serde_json::from_str(STATUS).unwrap()
}

#[test]
fn format_tokens_matches_every_golden_count() {
    let golden = golden();
    let cases = golden["formatTokens"].as_array().unwrap();
    assert!(cases.len() >= 200);
    for case in cases {
        let count = case["count"].as_u64().unwrap();
        assert_eq!(
            format_tokens(count),
            case["text"].as_str().unwrap(),
            "count {count}"
        );
    }
}

#[test]
fn format_tokens_rounds_a_tie_up_like_to_fixed() {
    let expected = [
        (999, "999"),
        (1000, "1k"),
        (1250, "1.3k"),
        (1500, "1.5k"),
        (48200, "48.2k"),
        (48250, "48.3k"),
        (400000, "400k"),
    ];
    for (count, text) in expected {
        assert_eq!(format_tokens(count), text, "count {count}");
    }
}

#[test]
fn status_line_matches_every_golden_line() {
    let golden = golden();
    let cases = golden["statusLine"].as_array().unwrap();
    assert_eq!(cases.len(), 12);
    for case in cases {
        let line = status_line(&StatusInput {
            turn: case["turn"].as_u64().unwrap(),
            context: case["context"].as_u64().unwrap(),
            window: case["window"].as_u64().unwrap(),
            input: case["input"].as_u64().unwrap(),
            output: case["output"].as_u64().unwrap(),
            ms: case["ms"].as_u64().unwrap(),
        });
        assert_eq!(line, case["text"].as_str().unwrap());
    }
}

#[test]
fn the_minutes_and_seconds_forms_read_as_in_the_task() {
    let line = |ms: u64| {
        status_line(&StatusInput {
            turn: 3,
            context: 48200,
            window: 400000,
            input: 310000,
            output: 9000,
            ms,
        })
    };
    assert_eq!(
        line(252000),
        "[mizero] turn 3 · context 48.2k/400k · in 310k out 9k · 4m12s"
    );
    assert!(line(59999).ends_with(" · 59s"));
    assert!(line(60000).ends_with(" · 1m0s"));
    assert!(line(999).ends_with(" · 0s"));
}
