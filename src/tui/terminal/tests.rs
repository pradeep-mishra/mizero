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
        dir.as_path(),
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

fn read(input: &str) -> (Value, Vec<u8>) {
    let (keys, tail) = decode(input.as_bytes());
    (keys_json(&keys), tail)
}

fn text_key(text: &str) -> Value {
    json!({ "kind": "text", "text": text })
}

fn kind(name: &str) -> Value {
    json!({ "kind": name })
}

fn assert_done(input: &str, keys: Vec<Value>) {
    assert_eq!(read(input), (Value::Array(keys), Vec::new()), "{input:?}");
}

#[test]
fn a_printable_run_is_one_text_key() {
    assert_done("ab", vec![text_key("ab")]);
}

#[test]
fn cr_splits_text_around_enter() {
    assert_done("a\rb", vec![text_key("a"), kind("enter"), text_key("b")]);
}

#[test]
fn del_is_backspace_and_etx_is_ctrl_c() {
    assert_done("\x7f", vec![kind("backspace")]);
    assert_done("\x03", vec![kind("ctrl-c")]);
}

#[test]
fn non_ascii_text_stays_one_text_key() {
    assert_done("é字", vec![text_key("é字")]);
}

#[test]
fn a_csi_right_arrow_is_a_right_key_and_ss3_function_keys_give_nothing() {
    assert_done("\x1b[C", vec![kind("right")]);
    assert_done("\x1bOP", vec![]);
}

#[test]
fn an_escape_sequence_inside_text_is_dropped_whole() {
    assert_done("x\x1b[Zy", vec![text_key("x"), text_key("y")]);
}

#[test]
fn other_control_bytes_give_nothing() {
    for byte in [
        0u8, 1, 2, 4, 5, 6, 7, 8, 9, 11, 12, 14, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 28,
        29, 30, 31,
    ] {
        assert_done(&char::from(byte).to_string(), vec![]);
    }
}

#[test]
fn si_is_one_ctrl_o_key_and_esc_cr_and_lf_are_alt_enter() {
    assert_done("\x0f", vec![kind("ctrl-o")]);
    assert_done("\x1b\r", vec![kind("alt-enter")]);
    assert_done("\n", vec![kind("alt-enter")]);
    assert_done(
        "a\nb",
        vec![text_key("a"), kind("alt-enter"), text_key("b")],
    );
}

#[test]
fn csi_and_ss3_a_are_up_and_b_are_down() {
    assert_done("\x1b[A", vec![kind("up")]);
    assert_done("\x1bOA", vec![kind("up")]);
    assert_done("\x1b[B", vec![kind("down")]);
    assert_done("\x1bOB", vec![kind("down")]);
}

#[test]
fn a_bracketed_paste_is_one_paste_key_with_newlines_normalised() {
    assert_done(
        "\x1b[200~a\rb\r\nc\x1b[201~",
        vec![json!({ "kind": "paste", "text": "a\nb\nc" })],
    );
}

#[test]
fn a_paste_split_over_two_inputs_is_held_until_its_end_marker() {
    let (keys, rest) = read("x\x1b[200~ab");
    assert_eq!(keys, json!([text_key("x")]));
    assert_eq!(rest, b"\x1b[200~ab".to_vec());
    assert_done(
        "\x1b[200~abc\rd\x1b[201~y",
        vec![json!({ "kind": "paste", "text": "abc\nd" }), text_key("y")],
    );
}

#[test]
fn a_paste_holding_esc_and_a_lone_bracket_keeps_both_bytes() {
    assert_done(
        "\x1b[200~a\x1b[b[\x1b[201~",
        vec![json!({ "kind": "paste", "text": "a\x1b[b[" })],
    );
}

#[test]
fn shift_enter_in_both_encodings_is_one_shift_enter_key() {
    assert_done("\x1b[13;2u", vec![kind("shift-enter")]);
    assert_done("\x1b[27;2;13~", vec![kind("shift-enter")]);
    assert_done(
        "a\x1b[13;2ub\x1b[27;2;13~c",
        vec![
            text_key("a"),
            kind("shift-enter"),
            text_key("b"),
            kind("shift-enter"),
            text_key("c"),
        ],
    );
}

#[test]
fn home_and_end_give_nothing() {
    assert_done("\x1b[H", vec![]);
    assert_done("\x1b[F", vec![]);
}

#[test]
fn option_left_and_right_give_no_key_and_no_text() {
    assert_done("\x1bb", vec![]);
    assert_done("\x1bf", vec![]);
    assert_done(
        "x\x1bby\x1bfz",
        vec![text_key("x"), text_key("y"), text_key("z")],
    );
}

#[test]
fn keys_re_encoded_under_modify_other_keys_still_work() {
    for input in [
        "\x1b[27;3;13~",
        "\x1b[13;3u",
        "\x1b[27;5;106~",
        "\x1b[106;5u",
    ] {
        assert_done(input, vec![kind("alt-enter")]);
    }
    for input in ["\x1b[27;5;99~", "\x1b[99;5u"] {
        assert_done(input, vec![kind("ctrl-c")]);
    }
    for input in ["\x1b[27;5;111~", "\x1b[111;5u"] {
        assert_done(input, vec![kind("ctrl-o")]);
    }
}

fn feed(chunks: &[&str]) -> (Vec<Value>, Vec<u8>) {
    let mut tail = Vec::new();
    let mut all = Vec::new();
    for chunk in chunks {
        let mut bytes = tail.clone();
        bytes.extend(chunk.as_bytes());
        let (keys, rest) = decode(&bytes);
        tail = rest;
        all.extend(keys.iter().map(key_json));
    }
    (all, tail)
}

#[test]
fn alt_bracket_then_typing_as_separate_reads_is_delivered_and_holds_nothing() {
    let (keys, rest) = feed(&["\x1b]", "h", "i", "\r", "\x03"]);
    let typed: String = keys
        .iter()
        .filter(|key| key["kind"] == "text")
        .map(|key| key["text"].as_str().unwrap())
        .collect();
    assert_eq!(typed.trim_start_matches(']'), "hi");
    assert_eq!(&keys[keys.len() - 2..], [kind("enter"), kind("ctrl-c")]);
    assert!(rest.is_empty());
}

#[test]
fn esc_bracket_and_the_typing_in_one_read_gives_text_enter_and_ctrl_c() {
    let (keys, rest) = read("\x1b]hi\r\x03");
    assert!(rest.is_empty());
    let keys = keys.as_array().unwrap();
    assert_eq!(keys[keys.len() - 2], kind("enter"));
    assert_eq!(keys[keys.len() - 1], kind("ctrl-c"));
    let typed: String = keys
        .iter()
        .filter(|key| key["kind"] == "text")
        .map(|key| key["text"].as_str().unwrap())
        .collect();
    assert_eq!(typed.trim_start_matches(']'), "hi");
}

#[test]
fn an_osc_reply_prefix_followed_by_a_byte_that_cannot_continue_it_is_released() {
    let (keys, rest) = feed(&["\x1b]11;rgb:00", "\r", "\x03"]);
    assert!(keys.contains(&kind("enter")));
    assert_eq!(keys.last().unwrap(), &kind("ctrl-c"));
    assert!(rest.is_empty());
}

#[test]
fn a_held_esc_decoded_with_the_next_chunk_is_still_an_arrow() {
    let (keys, rest) = read("\x1b");
    assert_eq!(keys, json!([]));
    assert_eq!(rest, b"\x1b".to_vec());
    let (keys, rest) = feed(&["\x1b", "[A"]);
    assert_eq!(keys, vec![kind("up")]);
    assert!(rest.is_empty());
}
