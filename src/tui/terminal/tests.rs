use super::*;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const TERMINAL: &str = include_str!("../../../test/golden/terminal.json");

fn golden() -> Value {
    serde_json::from_str(TERMINAL).unwrap()
}

fn key_json(key: &Key) -> Value {
    let kind = match key {
        Key::Text(text) => return json!({ "kind": "text", "text": text }),
        Key::Paste(text) => return json!({ "kind": "paste", "text": text }),
        Key::Osc(text) => return json!({ "kind": "osc", "text": text }),
        Key::Enter => "enter",
        Key::Backspace => "backspace",
        Key::CtrlC => "ctrl-c",
        Key::CtrlO => "ctrl-o",
        Key::AltEnter => "alt-enter",
        Key::Up => "up",
        Key::Down => "down",
        Key::Left => "left",
        Key::Right => "right",
        Key::Delete => "delete",
        Key::ShiftLeft => "shift-left",
        Key::ShiftRight => "shift-right",
        Key::ShiftUp => "shift-up",
        Key::ShiftDown => "shift-down",
        Key::ShiftEnter => "shift-enter",
        Key::Esc => "esc",
    };
    json!({ "kind": kind })
}

fn keys_json(keys: &[Key]) -> Value {
    Value::Array(keys.iter().map(key_json).collect())
}

fn from_hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

fn replay(case: &Value) -> Vec<(Vec<Key>, Vec<u8>)> {
    let mut tail = Vec::new();
    let mut steps = Vec::new();
    for chunk in case["chunks"].as_array().unwrap() {
        let mut bytes = tail.clone();
        bytes.extend(from_hex(chunk.as_str().unwrap()));
        let (keys, rest) = decode(&bytes);
        tail = rest.clone();
        steps.push((keys, rest));
    }
    steps
}

fn assert_reads_match(case: &Value) {
    let expected = case["steps"].as_array().unwrap();
    let steps = replay(case);
    assert_eq!(steps.len(), expected.len());
    for (index, ((keys, tail), want)) in steps.iter().zip(expected).enumerate() {
        assert_eq!(
            keys_json(keys),
            want["keys"],
            "chunks {} read {index}",
            case["chunks"]
        );
        assert_eq!(
            *tail,
            from_hex(want["tail"].as_str().unwrap()),
            "chunks {} read {index} tail",
            case["chunks"]
        );
    }
}

fn text_of(keys: &[Key]) -> String {
    keys.iter()
        .filter_map(|key| match key {
            Key::Text(text) => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[test]
fn decode_equals_the_ts_keys_for_every_named_form_and_captured_input() {
    let golden = golden();
    let cases = golden["decode"].as_array().unwrap();
    assert!(cases.len() >= 80);
    for case in cases {
        let input = case["input"].as_str().unwrap();
        let (keys, tail) = decode(input.as_bytes());
        assert_eq!(keys_json(&keys), case["keys"], "input {input:?}");
        assert_eq!(
            tail,
            case["rest"].as_str().unwrap().as_bytes(),
            "input {input:?} tail"
        );
    }
}

#[test]
fn a_sequence_split_at_every_byte_position_decodes_as_ts_and_returns_the_partial_tail() {
    let golden = golden();
    let splits = golden["splits"].as_array().unwrap();
    assert!(splits.len() >= 300);
    for case in splits {
        assert_reads_match(case);
    }
}

#[test]
fn separate_reads_decode_as_ts_feeds_them() {
    let golden = golden();
    for case in golden["sequences"].as_array().unwrap() {
        assert_reads_match(case);
    }
}

#[test]
fn a_lone_esc_is_held_as_the_tail_and_never_decoded_as_esc() {
    let (keys, tail) = decode(b"\x1b");
    assert!(keys.is_empty());
    assert_eq!(tail, b"\x1b".to_vec());
    let (keys, tail) = decode(b"ab\x1b");
    assert_eq!(keys_json(&keys), json!([{ "kind": "text", "text": "ab" }]));
    assert_eq!(tail, b"\x1b".to_vec());
    let golden = golden();
    for case in golden["decode"].as_array().unwrap() {
        let (keys, _) = decode(case["input"].as_str().unwrap().as_bytes());
        assert!(!keys.iter().any(|key| matches!(key, Key::Esc)));
    }
    for case in golden["splits"].as_array().unwrap() {
        for (keys, _) in replay(case) {
            assert!(!keys.iter().any(|key| matches!(key, Key::Esc)));
        }
    }
}

#[test]
fn a_split_arrow_is_held_whole_and_decodes_as_the_arrow() {
    let (keys, tail) = decode(b"\x1b[");
    assert!(keys.is_empty());
    assert_eq!(tail, b"\x1b[".to_vec());
    let mut bytes = tail;
    bytes.push(b'D');
    let (keys, tail) = decode(&bytes);
    assert_eq!(keys_json(&keys), json!([{ "kind": "left" }]));
    assert!(tail.is_empty());
}

#[test]
fn text_with_multi_byte_characters_split_across_reads_stays_whole() {
    let golden = golden();
    let whole = ["é字", "日本語 text", "👍🏽 ok", "e\u{301}x", "a🙂b"];
    let mut checked = 0;
    for case in golden["splits"].as_array().unwrap() {
        let bytes: Vec<u8> = case["chunks"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|chunk| from_hex(chunk.as_str().unwrap()))
            .collect();
        let Some(text) = whole.iter().find(|text| text.as_bytes() == bytes) else {
            continue;
        };
        let keys: Vec<Key> = replay(case).into_iter().flat_map(|step| step.0).collect();
        assert_eq!(text_of(&keys), *text, "chunks {}", case["chunks"]);
        checked += 1;
    }
    assert!(checked >= 30);
    let mut tail = Vec::new();
    let mut keys = Vec::new();
    for byte in "é字🙂".bytes() {
        tail.push(byte);
        let (decoded, rest) = decode(&tail);
        keys.extend(decoded);
        tail = rest;
    }
    assert_eq!(text_of(&keys), "é字🙂");
    assert!(tail.is_empty());
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mizero-terminal-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn journal_lines(dir: &Path) -> Vec<Value> {
    fs::read_to_string(dir.join("journal.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn is_iso_time(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 24
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            4 | 7 => *byte == b'-',
            10 => *byte == b'T',
            13 | 16 => *byte == b':',
            19 => *byte == b'.',
            23 => *byte == b'Z',
            _ => byte.is_ascii_digit(),
        })
}

#[test]
fn the_fatal_path_restores_shows_the_cursor_prints_one_error_line_journals_and_returns_one() {
    let dir = scratch("fatal");
    let mut restored = 0;
    let mut out = Vec::new();
    let mut err = Vec::new();
    let status = fatal_exit(
        "boom went the thing",
        Some(dir.as_path()),
        || restored += 1,
        &mut out,
        &mut err,
    );
    assert_eq!(status, 1);
    assert_eq!(restored, 1);
    let out = String::from_utf8(out).unwrap();
    let shown = out.rfind("\x1b[?25h").expect("cursor shown");
    assert!(out.rfind("\x1b[?25l").is_none_or(|hidden| hidden < shown));
    assert_eq!(
        String::from_utf8(err).unwrap(),
        "error: boom went the thing\n"
    );
    let lines = journal_lines(&dir);
    assert_eq!(lines.len(), 2);
    let keys = |line: &Value| {
        line.as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>()
    };
    assert_eq!(keys(&lines[0]), ["t", "type", "kind", "message"]);
    assert_eq!(
        lines[0],
        json!({ "t": lines[0]["t"], "type": "error", "kind": "fatal", "message": "boom went the thing" })
    );
    assert_eq!(keys(&lines[1]), ["t", "type", "reason"]);
    assert_eq!(
        lines[1],
        json!({ "t": lines[1]["t"], "type": "end", "reason": "error" })
    );
    assert!(is_iso_time(lines[0]["t"].as_str().unwrap()));
    assert!(is_iso_time(lines[1]["t"].as_str().unwrap()));
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn the_fatal_path_without_a_session_folder_still_restores_prints_and_returns_one() {
    let mut restored = 0;
    let mut out = Vec::new();
    let mut err = Vec::new();
    let status = fatal_exit("early", None, || restored += 1, &mut out, &mut err);
    assert_eq!(status, 1);
    assert_eq!(restored, 1);
    assert!(String::from_utf8(out).unwrap().contains("\x1b[?25h"));
    assert_eq!(String::from_utf8(err).unwrap(), "error: early\n");
}
