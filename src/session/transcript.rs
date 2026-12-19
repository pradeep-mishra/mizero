use crate::jsnum::normalize_numbers;
use crate::llm::types::Message;
use crate::nodecompat::{decode_lone_surrogates, escape_lone_surrogates, node_error};
use crate::session::journal::journal;
use crate::session::store::write_atomic;
use serde_json::{Value, json};
use std::fs;
use std::io;
use std::path::Path;

const ROUND_CONSTANTS: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn compress(state: &mut [u32; 8], block: &[u8]) {
    let mut schedule = [0u32; 64];
    for (index, word) in block.as_chunks::<4>().0.iter().enumerate() {
        schedule[index] = u32::from_be_bytes(*word);
    }
    for index in 16..64 {
        let low = schedule[index - 15].rotate_right(7)
            ^ schedule[index - 15].rotate_right(18)
            ^ (schedule[index - 15] >> 3);
        let high = schedule[index - 2].rotate_right(17)
            ^ schedule[index - 2].rotate_right(19)
            ^ (schedule[index - 2] >> 10);
        schedule[index] = schedule[index - 16]
            .wrapping_add(low)
            .wrapping_add(schedule[index - 7])
            .wrapping_add(high);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for index in 0..64 {
        let sum1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let choice = (e & f) ^ (!e & g);
        let first = h
            .wrapping_add(sum1)
            .wrapping_add(choice)
            .wrapping_add(ROUND_CONSTANTS[index])
            .wrapping_add(schedule[index]);
        let sum0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let majority = (a & b) ^ (a & c) ^ (b & c);
        let second = sum0.wrapping_add(majority);
        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(first);
        d = c;
        c = b;
        b = a;
        a = first.wrapping_add(second);
    }
    for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
        *slot = slot.wrapping_add(value);
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in padded.as_chunks::<64>().0 {
        compress(&mut state, block);
    }
    state.iter().map(|word| format!("{word:08x}")).collect()
}

fn is_valid_tool_call(call: &Value) -> bool {
    ["id", "name", "arguments"]
        .iter()
        .all(|key| call.get(key).is_some_and(Value::is_string))
}

fn calls_include(message: &Value, id: &str) -> bool {
    message.get("role").and_then(Value::as_str) == Some("assistant")
        && message
            .get("toolCalls")
            .and_then(Value::as_array)
            .is_some_and(|calls| {
                calls
                    .iter()
                    .any(|call| call.get("id").and_then(Value::as_str) == Some(id))
            })
}

pub fn is_message_list(value: &Value) -> bool {
    let Some(list) = value.as_array() else {
        return false;
    };
    list.iter().enumerate().all(|(index, message)| {
        let Some(object) = message.as_object() else {
            return false;
        };
        let role = object.get("role").and_then(Value::as_str);
        role.is_some_and(|role| ["user", "assistant", "tool"].contains(&role))
            && object.get("content").is_some_and(Value::is_string)
            && object.get("toolCalls").is_none_or(|calls| {
                calls
                    .as_array()
                    .is_some_and(|calls| calls.iter().all(is_valid_tool_call))
            })
            && (role != Some("tool")
                || object
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| {
                        list[..index]
                            .iter()
                            .any(|earlier| calls_include(earlier, id))
                    }))
    })
}

fn read_text(path: &Path) -> io::Result<String> {
    Ok(String::from_utf8_lossy(&fs::read(path)?).into_owned())
}

fn message_list(value: &Value) -> Option<Vec<Message>> {
    if !is_message_list(value) {
        return None;
    }
    value.as_array()?.iter().map(Message::from_json).collect()
}

pub fn read_message_list(path: &Path) -> Option<Vec<Message>> {
    message_list(&serde_json::from_str(&decode_lone_surrogates(&read_text(path).ok()?)).ok()?)
}

pub fn last_good(dir: &Path) -> Result<Option<Vec<Message>>, String> {
    let Ok(text) = read_text(&dir.join("transcript.last_good.json")) else {
        return Ok(None);
    };
    let value: Value =
        serde_json::from_str(&decode_lone_surrogates(&text)).map_err(|error| error.to_string())?;
    Ok(message_list(&value))
}

pub fn transcript_text(messages: &[Message]) -> String {
    let list = normalize_numbers(&Value::Array(
        messages.iter().map(Message::to_json).collect(),
    ));
    escape_lone_surrogates(&serde_json::to_string_pretty(&list).unwrap_or_default())
}

pub fn save_transcript(path: &Path, messages: &[Message]) -> io::Result<String> {
    let text = transcript_text(messages);
    write_atomic(path, text.as_bytes())?;
    Ok(sha256_hex(text.as_bytes()))
}

pub struct Reloaded {
    pub messages: Vec<Message>,
    pub note: String,
}

fn read_edited(path: &Path, hash: &str) -> Result<Option<Vec<Message>>, String> {
    let text = read_text(path).map_err(|error| node_error(error, "open", &[path]).to_string())?;
    if sha256_hex(text.as_bytes()) == hash {
        return Ok(None);
    }
    let file: Value =
        serde_json::from_str(&decode_lone_surrogates(&text)).map_err(|error| error.to_string())?;
    message_list(&file)
        .map(Some)
        .ok_or_else(|| "not a valid message list".to_string())
}

pub fn reload(dir: &Path, hash: &str, messages: &[Message], saved: usize) -> Option<Reloaded> {
    if hash.is_empty() {
        return None;
    }
    match read_edited(&dir.join("transcript.json"), hash) {
        Ok(None) => None,
        Ok(Some(file)) => {
            journal(
                dir,
                "transcript_edit",
                json!({ "before": saved, "after": file.len() }),
            );
            let note = format!(
                "[harness] transcript.json was edited: {saved} messages before, {} after",
                file.len()
            );
            let mut reloaded = file;
            reloaded.extend_from_slice(messages.get(saved..).unwrap_or_default());
            Some(Reloaded {
                messages: reloaded,
                note,
            })
        }
        Err(error) => {
            journal(dir, "transcript_edit", json!({ "error": error }));
            Some(Reloaded {
                messages: messages.to_vec(),
                note: format!("[harness] transcript.json could not be loaded ({error})"),
            })
        }
    }
}

pub fn insert_tool_result(messages: &mut Vec<Message>, result: Message) {
    let Message::Tool { tool_call_id, .. } = result.plain() else {
        return;
    };
    let owner = messages.iter().rposition(|earlier| matches!(earlier.plain(), Message::Assistant { tool_calls: Some(calls), .. } if calls.iter().any(|call| call.id == *tool_call_id)));
    let Some(mut at) = owner else {
        return;
    };
    while matches!(
        messages.get(at + 1).map(Message::plain),
        Some(Message::Tool { .. })
    ) {
        at += 1;
    }
    messages.insert(at + 1, result);
}

#[cfg(test)]
mod tests;
