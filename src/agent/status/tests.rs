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
        let count = case["count"].as_f64().unwrap();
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
        (999.0, "999"),
        (1000.0, "1k"),
        (1250.0, "1.3k"),
        (1500.0, "1.5k"),
        (48200.0, "48.2k"),
        (48250.0, "48.3k"),
        (400000.0, "400k"),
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
            context: case["context"].as_f64().unwrap(),
            window: case["window"].as_f64().unwrap(),
            input: case["input"].as_f64().unwrap(),
            output: case["output"].as_f64().unwrap(),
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
            context: 48200.0,
            window: 400000.0,
            input: 310000.0,
            output: 9000.0,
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

#[test]
fn fractional_and_negative_counts_print_as_javascript_prints_them() {
    assert_eq!(format_tokens(1000.5), "1k");
    assert_eq!(format_tokens(-5.0), "-5");
    let line = status_line(&StatusInput {
        turn: 1,
        context: 0.0,
        window: -5.0,
        input: 0.0,
        output: 0.0,
        ms: 0,
    });
    assert_eq!(line, "[mizero] turn 1 · context 0/-5 · in 0 out 0 · 0s");
}

const RELOAD: &str = include_str!("../../../test/golden/reload.json");

#[test]
fn the_status_note_rounds_counts_ending_in_250_and_750_half_up_as_the_golden() {
    let golden: Value = serde_json::from_str(RELOAD).unwrap();
    let cases = golden["statusNote"].as_array().unwrap();
    assert_eq!(cases.len(), 2);
    assert_eq!(
        cases[0]["text"],
        "[mizero] turn 4 · context 1.3k/400k · in 48.3k out 48.8k · 4m12s"
    );
    for case in cases {
        let line = status_line(&StatusInput {
            turn: case["turn"].as_u64().unwrap(),
            context: case["context"].as_f64().unwrap(),
            window: case["window"].as_f64().unwrap(),
            input: case["input"].as_f64().unwrap(),
            output: case["output"].as_f64().unwrap(),
            ms: case["ms"].as_u64().unwrap(),
        });
        assert_eq!(line, case["text"].as_str().unwrap());
    }
}
