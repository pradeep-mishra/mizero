use super::*;
use serde_json::{Value, json};

const JSNUM: &str = include_str!("../../test/golden/jsnum.json");

fn golden() -> Value {
    serde_json::from_str(JSNUM).unwrap()
}

#[test]
fn whole_floats_are_integer_values() {
    for whole in [0.0, 2.0, 12.0, 60.0, 3600.0] {
        let value = js_number(whole);
        assert!(value.is_i64() || value.is_u64(), "{whole} -> {value}");
        assert_eq!(value.to_string(), format!("{}", whole as i64));
    }
}

#[test]
fn fractions_stay_floats() {
    for fraction in [0.1, 12.5, 0.2] {
        let value = js_number(fraction);
        assert!(value.is_f64(), "{fraction} -> {value}");
    }
    assert_eq!(js_number(0.1).to_string(), "0.1");
    assert_eq!(js_number(12.5).to_string(), "12.5");
}

#[test]
fn every_golden_seconds_value_prints_as_in_ts() {
    let golden = golden();
    let seconds = golden["seconds"].as_array().unwrap();
    assert!(seconds.len() >= 20);
    for case in seconds {
        let value = case["seconds"].as_f64().unwrap();
        assert_eq!(js_number(value).to_string(), case["json"].as_str().unwrap());
    }
}

#[test]
fn to_fixed_1_matches_every_golden_value() {
    let golden = golden();
    let cases = golden["toFixed1"].as_array().unwrap();
    assert!(cases.len() >= 60);
    for case in cases {
        let value = case["value"].as_f64().unwrap();
        assert_eq!(
            to_fixed_1(value),
            case["text"].as_str().unwrap(),
            "value {value}"
        );
    }
}

#[test]
fn to_fixed_1_rounds_exact_ties_up() {
    assert_eq!(to_fixed_1(1250.0 / 1000.0), "1.3");
    assert_eq!(to_fixed_1(48250.0 / 1000.0), "48.3");
    assert_eq!(to_fixed_1(0.05), "0.1");
    assert_eq!(to_fixed_1(1.15), "1.1");
    assert_eq!(to_fixed_1(10.0), "10.0");
}

#[test]
fn tool_end_lines_equal_the_golden_text() {
    let golden = golden();
    let cases = golden["toolEnd"].as_array().unwrap();
    assert!(cases.len() >= 6);
    for case in cases {
        let text = case["line"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(text).unwrap();
        let line = json!({
            "type": parsed["type"],
            "id": parsed["id"],
            "output": parsed["output"],
            "exit": case["exit"],
            "seconds": js_number(case["seconds"].as_f64().unwrap()),
            "killed": parsed["killed"],
        });
        assert_eq!(line.to_string(), case["line"].as_str().unwrap());
    }
}

#[test]
fn journal_tool_lines_equal_the_golden_text() {
    let golden = golden();
    let cases = golden["journalTool"].as_array().unwrap();
    assert!(cases.len() >= 4);
    for case in cases {
        let line = json!({
            "t": "2026-12-18T12:03:04.567Z",
            "type": "tool",
            "id": "call_1",
            "command": "ls",
            "exit": case["exit"],
            "seconds": js_number(case["seconds"].as_f64().unwrap()),
            "killed": false,
            "output": "<DIR>/outputs/t001_c1.txt",
        });
        assert_eq!(line.to_string(), case["line"].as_str().unwrap());
    }
}

#[test]
fn whole_seconds_never_print_a_decimal_point() {
    let two = json!({ "seconds": js_number(2.0) }).to_string();
    assert_eq!(two, "{\"seconds\":2}");
    assert!(!two.contains("2.0"));
}

#[test]
fn whole_floats_print_in_full_up_to_the_javascript_limit() {
    let expected = [
        (9007199254740992.0, "9007199254740992"),
        (1e16, "10000000000000000"),
        (123456789012345680.0, "123456789012345680"),
        (1e18, "1000000000000000000"),
    ];
    for (value, text) in expected {
        assert_eq!(js_number(value).to_string(), text, "{value}");
    }
}

#[test]
fn small_values_print_as_plain_decimals_down_to_one_millionth() {
    let expected = [
        (1e-6, "0.000001"),
        (2e-6, "0.000002"),
        (2.5e-6, "0.0000025"),
        (1.5e-6, "0.0000015"),
        (9.9e-6, "0.0000099"),
        (1e-7, "1e-7"),
    ];
    for (value, text) in expected {
        assert_eq!(js_number(value).to_string(), text, "{value}");
    }
}
