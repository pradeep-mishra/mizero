use super::*;
use serde_json::Value;

const WIDTH: &str = include_str!("../../../test/golden/width.json");

fn cases() -> Vec<Value> {
    let golden: Value = serde_json::from_str(WIDTH).unwrap();
    golden["cases"].as_array().unwrap().clone()
}

#[test]
fn the_corpus_covers_every_captured_group() {
    let cases = cases();
    for group in [
        "ascii",
        "cjk",
        "combining",
        "emoji",
        "vs16",
        "flags",
        "ambiguous",
        "controls",
        "escapes",
        "invisible",
        "indic",
        "hangul",
        "arabic",
        "mixed",
    ] {
        assert!(
            cases.iter().any(|case| case["group"] == group),
            "group {group}"
        );
    }
    assert!(cases.len() >= 120);
}

#[test]
fn text_width_equals_string_width_for_every_corpus_text() {
    for case in cases() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(
            text_width(text),
            case["width"].as_u64().unwrap() as usize,
            "{} {text:?}",
            case["group"]
        );
    }
}

#[test]
fn text_width_equals_string_width_for_every_single_grapheme() {
    for case in cases() {
        let parts = case["graphemes"].as_array().unwrap();
        let widths = case["graphemeWidths"].as_array().unwrap();
        for (part, width) in parts.iter().zip(widths) {
            let part = part.as_str().unwrap();
            assert_eq!(
                text_width(part),
                width.as_u64().unwrap() as usize,
                "{} {part:?}",
                case["group"]
            );
        }
    }
}

#[test]
fn graphemes_equal_the_intl_segmenter_split_for_every_corpus_text() {
    for case in cases() {
        let text = case["text"].as_str().unwrap();
        let expected: Vec<&str> = case["graphemes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|part| part.as_str().unwrap())
            .collect();
        assert_eq!(graphemes(text), expected, "{} {text:?}", case["group"]);
    }
}

#[test]
fn text_width_equals_string_width_for_every_single_code_point() {
    let golden: Value = serde_json::from_str(WIDTH).unwrap();
    let runs = golden["sweep"].as_array().unwrap();
    assert!(runs.len() > 100);
    let mut differ = Vec::new();
    for (i, run) in runs.iter().enumerate() {
        let start = run[0].as_u64().unwrap() as u32;
        let width = run[1].as_u64().unwrap() as usize;
        let end = runs
            .get(i + 1)
            .map_or(0x110000, |next| next[0].as_u64().unwrap() as u32);
        for code in start..end {
            if let Some(c) = char::from_u32(code) {
                let got = text_width(&c.to_string());
                if got != width {
                    differ.push(format!("U+{code:04X} {got} vs {width}"));
                }
            }
        }
    }
    assert!(
        differ.is_empty(),
        "{} code points differ: {:?}",
        differ.len(),
        &differ[..differ.len().min(40)]
    );
}
