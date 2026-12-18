use super::*;
use serde_json::Value;

const GOLDEN: &str = include_str!("../../../test/golden/sse.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len() / 2)
        .map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).unwrap())
        .collect()
}

fn payload_list(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect()
}

fn run(chunks: &[Vec<u8>]) -> (Vec<String>, bool) {
    let mut parser = SseParser::new();
    let mut out = Vec::new();
    for chunk in chunks {
        out.extend(parser.feed(chunk));
    }
    (out, parser.finished())
}

#[test]
fn every_golden_case_gives_its_payloads() {
    let golden = golden();
    let cases = golden["cases"].as_array().unwrap();
    assert!(cases.len() >= 20);
    for case in cases {
        let chunks: Vec<Vec<u8>> = case["chunksHex"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| unhex(h.as_str().unwrap()))
            .collect();
        let (payloads, _) = run(&chunks);
        assert_eq!(
            payloads,
            payload_list(&case["payloads"]),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn a_line_split_at_every_byte_position_gives_the_same_payloads() {
    let golden = golden();
    let sample = unhex(golden["sample"]["bytes"].as_str().unwrap());
    let expected = payload_list(&golden["sample"]["payloads"]);
    assert!(expected.len() >= 5);
    assert_eq!(
        golden["sample"]["splitCount"].as_u64().unwrap() as usize,
        sample.len() + 1
    );
    for at in 0..=sample.len() {
        let (payloads, finished) = run(&[sample[..at].to_vec(), sample[at..].to_vec()]);
        assert_eq!(payloads, expected, "split at {at}");
        assert!(finished, "split at {at}");
    }
    let bytewise: Vec<Vec<u8>> = sample.iter().map(|b| vec![*b]).collect();
    assert_eq!(run(&bytewise).0, expected);
}

#[test]
fn a_multibyte_character_split_across_feeds_stays_whole() {
    let golden = golden();
    let case = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "multibyte-split-across-chunks")
        .unwrap();
    let chunks: Vec<Vec<u8>> = case["chunksHex"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| unhex(h.as_str().unwrap()))
        .collect();
    assert!(chunks.len() > 8);
    assert_eq!(run(&chunks).0, vec!["é€😀".to_string()]);
}

#[test]
fn non_data_lines_are_ignored_and_crlf_is_handled() {
    let golden = golden();
    for name in [
        "non-data-lines",
        "data-prefix-not-at-line-start",
        "crlf",
        "crlf-split-between-cr-and-lf",
        "lone-carriage-return",
    ] {
        let case = golden["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let chunks: Vec<Vec<u8>> = case["chunksHex"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| unhex(h.as_str().unwrap()))
            .collect();
        assert_eq!(run(&chunks).0, payload_list(&case["payloads"]), "{name}");
    }
}

#[test]
fn nothing_is_returned_after_done() {
    let golden = golden();
    for name in ["after-done", "done-without-space", "done-then-more-chunks"] {
        let case = golden["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap();
        let chunks: Vec<Vec<u8>> = case["chunksHex"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| unhex(h.as_str().unwrap()))
            .collect();
        let (payloads, finished) = run(&chunks);
        assert_eq!(payloads, payload_list(&case["payloads"]), "{name}");
        assert!(finished, "{name}");
    }
    let mut parser = SseParser::new();
    assert!(parser.feed(b"data: [DONE]\n").is_empty());
    assert!(parser.finished());
    assert!(parser.feed(b"data: late\n").is_empty());
}

#[test]
fn a_stream_without_done_is_not_finished() {
    let mut parser = SseParser::new();
    assert_eq!(parser.feed(b"data: a\n"), vec!["a".to_string()]);
    assert!(!parser.finished());
}
