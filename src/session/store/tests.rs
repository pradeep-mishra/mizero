use super::*;
use crate::entropy;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

const TRANSCRIPT: &str = include_str!("../../../test/golden/transcript.json");

fn golden() -> Value {
    serde_json::from_str(TRANSCRIPT).unwrap()
}

fn unhex(text: &str) -> Vec<u8> {
    (0..text.len() / 2)
        .map(|i| u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).unwrap())
        .collect()
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mizero-store-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

fn shaped(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 20
        && bytes[..8].iter().all(u8::is_ascii_digit)
        && bytes[8] == b'-'
        && bytes[9..15].iter().all(u8::is_ascii_digit)
        && bytes[15] == b'-'
        && bytes[16..]
            .iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

fn local_time(text: &str) -> LocalTime {
    let (date, time) = text.split_once(' ').unwrap();
    let d: Vec<u32> = date.split('-').map(|p| p.parse().unwrap()).collect();
    let t: Vec<u32> = time.split(':').map(|p| p.parse().unwrap()).collect();
    LocalTime {
        year: d[0] as i32,
        month: d[1],
        day: d[2],
        hour: t[0],
        minute: t[1],
        second: t[2],
    }
}

#[test]
fn session_ids_from_golden_times_pad_and_use_the_hex() {
    let golden = golden();
    let cases = golden["sessionIds"].as_array().unwrap();
    assert_eq!(cases.len(), 4);
    for case in cases {
        let bytes = unhex(case["randomHex"].as_str().unwrap());
        let id = session_id_from(&local_time(case["localTime"].as_str().unwrap()), &bytes);
        assert_eq!(id, case["id"].as_str().unwrap());
        assert!(shaped(&id));
    }
}

#[test]
fn a_live_session_id_has_the_documented_shape() {
    for _ in 0..20 {
        let id = new_session_id();
        assert!(shaped(&id), "{id}");
    }
}

#[test]
fn random_bytes_supply_the_four_hex_digits() {
    let bytes = entropy::random_bytes(2);
    assert_eq!(bytes.len(), 2);
    let hex = format!("{:02x}{:02x}", bytes[0], bytes[1]);
    assert!(hex.len() == 4 && hex.bytes().all(|b| b.is_ascii_hexdigit()));
}

#[test]
fn meta_text_equals_the_golden_with_key_order() {
    let golden = golden();
    let case = &golden["sessionIds"][0];
    let meta = Meta {
        id: case["id"].as_str().unwrap().to_string(),
        cwd: "<ROOT>/work".to_string(),
        model: serde_json::json!("anthropic/claude-opus-5.5"),
        created_at: "<ISO>".to_string(),
        turns: 0,
        input_tokens: 0.0,
        output_tokens: 0.0,
        transcript_hash: String::new(),
        tracked_cwd: "<ROOT>/work".to_string(),
    };
    assert_eq!(meta.to_text(), case["metaText"].as_str().unwrap());
}

#[test]
fn write_atomic_leaves_only_the_target() {
    let dir = scratch("atomic-ok");
    let target = dir.join("transcript.json");
    write_atomic(&target, b"first").unwrap();
    write_atomic(&target, b"second").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"second");
    let names: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, vec!["transcript.json".to_string()]);
    assert!(!names.iter().any(|n| n.ends_with(".tmp")));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn write_atomic_stages_in_path_dot_pid_dot_tmp() {
    let dir = scratch("atomic-name");
    let target = dir.join("meta.json");
    fs::write(&target, b"old").unwrap();
    let staging = dir.join(format!("meta.json.{}.tmp", std::process::id()));
    fs::create_dir(&staging).unwrap();
    assert!(write_atomic(&target, b"new").is_err());
    assert_eq!(fs::read(&target).unwrap(), b"old");
    fs::remove_dir(&staging).unwrap();
    write_atomic(&target, b"new").unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new");
    let _ = fs::remove_dir_all(&dir);
}
