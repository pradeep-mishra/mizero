use super::*;
use crate::jsnum::js_number;
use serde_json::{Map, Value};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const SESSION: &str = include_str!("../../../test/golden/session.json");
const GOLDEN_TIME: &str = "2026-12-18T12:03:04.567Z";
const TEN_TYPES: [&str; 10] = [
    "start",
    "request",
    "usage",
    "tool",
    "error",
    "retry",
    "compact",
    "revert",
    "transcript_edit",
    "end",
];

fn golden() -> Value {
    serde_json::from_str(SESSION).unwrap()
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mizero-journal-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146097 + day_of_era - 719468
}

fn iso_ms(iso: &str) -> i64 {
    let bytes = iso.as_bytes();
    assert_eq!(bytes.len(), 24, "{iso}");
    for (at, mark) in [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'.'),
        (23, b'Z'),
    ] {
        assert_eq!(bytes[at], mark, "{iso}");
    }
    let number = |from: usize, to: usize| -> i64 {
        assert!(bytes[from..to].iter().all(u8::is_ascii_digit), "{iso}");
        iso[from..to].parse().unwrap()
    };
    let days = days_from_civil(number(0, 4), number(5, 7), number(8, 10));
    ((days * 24 + number(11, 13)) * 60 + number(14, 16)) * 60_000
        + number(17, 19) * 1000
        + number(20, 23)
}

fn fields_for(case: &Value) -> Value {
    let fields = case["fields"].as_object().unwrap();
    if case["type"] != "tool" {
        return Value::Object(fields.clone());
    }
    let mut built = Map::new();
    for (key, value) in fields {
        let value = if key == "seconds" {
            js_number(value.as_f64().unwrap())
        } else {
            value.clone()
        };
        built.insert(key.clone(), value);
    }
    Value::Object(built)
}

fn write_all(dir: &std::path::Path) -> (Vec<Value>, i64, i64) {
    let golden = golden();
    let cases = golden["journal"].as_array().unwrap().clone();
    let before = now_ms();
    for case in &cases {
        journal(dir, case["type"].as_str().unwrap(), fields_for(case));
    }
    (cases, before, now_ms())
}

#[test]
fn each_type_writes_t_then_type_then_the_golden_fields() {
    let dir = scratch("lines");
    let (cases, before, after) = write_all(&dir);
    let text = fs::read_to_string(dir.join("journal.jsonl")).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), cases.len());
    let mut types: Vec<&str> = cases.iter().map(|c| c["type"].as_str().unwrap()).collect();
    types.sort();
    types.dedup();
    let mut ten = TEN_TYPES.to_vec();
    ten.sort();
    assert_eq!(types, ten);
    for (line, case) in lines.iter().zip(&cases) {
        let parsed: Value = serde_json::from_str(line).unwrap();
        let object = parsed.as_object().unwrap();
        let keys: Vec<&str> = object.keys().map(String::as_str).collect();
        assert_eq!(keys[..2], ["t", "type"], "{line}");
        let t = object["t"].as_str().unwrap();
        let at = iso_ms(t);
        assert!(at >= before - 1 && at <= after + 1, "{t} outside the write");
        let normalised = line.replacen(
            &format!("\"t\":\"{t}\""),
            &format!("\"t\":\"{GOLDEN_TIME}\""),
            1,
        );
        assert_eq!(normalised, case["line"].as_str().unwrap());
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn the_time_is_iso_utc_with_milliseconds() {
    assert_eq!(iso_ms(GOLDEN_TIME), 1_797_595_384_567);
    let dir = scratch("time");
    let before = now_ms();
    journal(&dir, "end", serde_json::json!({ "reason": "done" }));
    let after = now_ms();
    let text = fs::read_to_string(dir.join("journal.jsonl")).unwrap();
    let parsed: Value = serde_json::from_str(text.trim_end()).unwrap();
    let t = parsed["t"].as_str().unwrap();
    assert!(t.ends_with('Z'), "{t}");
    let at = iso_ms(t);
    assert!(at >= before - 1 && at <= after + 1, "{t}");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_whole_tool_seconds_value_is_written_as_javascript_writes_it() {
    let dir = scratch("seconds");
    journal(
        &dir,
        "tool",
        serde_json::json!({
            "id": "call_1",
            "command": "ls",
            "exit": 0,
            "seconds": js_number(2.0),
            "killed": false,
            "output": "<DIR>/outputs/t001_c1.txt",
        }),
    );
    let text = fs::read_to_string(dir.join("journal.jsonl")).unwrap();
    let after_field = text.split("\"seconds\":").nth(1).unwrap();
    assert!(after_field.starts_with("2,"), "{text}");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn nothing_but_one_line_per_event_is_written() {
    let dir = scratch("only");
    let (cases, _, _) = write_all(&dir);
    let golden = golden();
    let names: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    let expected: Vec<String> = golden["journalFiles"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f.as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, expected);
    let text = fs::read_to_string(dir.join("journal.jsonl")).unwrap();
    assert!(text.ends_with('\n'));
    assert_eq!(text.matches('\n').count(), cases.len());
    for (line, case) in text.lines().zip(&cases) {
        let parsed: Value = serde_json::from_str(line).unwrap();
        let mut keys: Vec<String> = parsed.as_object().unwrap().keys().cloned().collect();
        let mut expected = vec!["t".to_string(), "type".to_string()];
        expected.extend(case["fields"].as_object().unwrap().keys().cloned());
        keys.sort();
        expected.sort();
        assert_eq!(keys, expected, "{line}");
    }
    for word in ["apiKey", "baseURL", "config", "sk-or-"] {
        assert!(!text.contains(word), "{word}");
    }
    let _ = fs::remove_dir_all(&dir);
}
