use crate::nodecompat::node_read_error;
use crate::session::journal::journal;
use crate::sys;
pub use crate::sys::{SIGHUP, SIGWINCH};
use serde_json::json;
use std::io::{self, IsTerminal, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

#[cfg(test)]
mod tests;

pub enum Key {
    Text(String),
    Paste(String),
    Osc(String),
    Enter,
    Backspace,
    CtrlC,
    CtrlO,
    AltEnter,
    Up,
    Down,
    Left,
    Right,
    Delete,
    ShiftLeft,
    ShiftRight,
    ShiftUp,
    ShiftDown,
    ShiftEnter,
    Esc,
}

const READ_EIO: i32 = 5;
const PASTE_START: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";
const BACKGROUND_REPLY: &str = "\x1b]11;rgb:";

fn named(part: &str) -> Option<Key> {
    Some(match part {
        "\r" => Key::Enter,
        "\x7f" => Key::Backspace,
        "\x03" | "\x1b[99;5u" | "\x1b[27;5;99~" => Key::CtrlC,
        "\x0f" | "\x1b[111;5u" | "\x1b[27;5;111~" => Key::CtrlO,
        "\x1b\r" | "\n" | "\x1b[13;3u" | "\x1b[27;3;13~" | "\x1b[106;5u" | "\x1b[27;5;106~" => {
            Key::AltEnter
        }
        "\x1b[A" | "\x1bOA" => Key::Up,
        "\x1b[B" | "\x1bOB" => Key::Down,
        "\x1b[C" | "\x1bOC" => Key::Right,
        "\x1b[D" | "\x1bOD" => Key::Left,
        "\x1b[3~" => Key::Delete,
        "\x1b[1;2A" => Key::ShiftUp,
        "\x1b[1;2B" => Key::ShiftDown,
        "\x1b[1;2C" => Key::ShiftRight,
        "\x1b[1;2D" => Key::ShiftLeft,
        "\x1b[13;2u" | "\x1b[27;2;13~" => Key::ShiftEnter,
        _ => return None,
    })
}

fn is_control(character: char) -> bool {
    character <= '\x1f' || character == '\x7f'
}

fn is_parameter(character: char) -> bool {
    ('0'..='?').contains(&character)
}

fn is_intermediate(character: char) -> bool {
    (' '..='/').contains(&character)
}

fn is_color_digit(character: char) -> bool {
    character.is_ascii_hexdigit() || character == '/'
}

fn is_unfinished(rest: &str) -> bool {
    if rest.starts_with(PASTE_START) {
        return true;
    }
    let Some(after) = rest.strip_prefix('\x1b') else {
        return false;
    };
    if let Some(sequence) = after.strip_prefix('[') {
        return sequence
            .trim_start_matches(is_parameter)
            .chars()
            .all(is_intermediate);
    }
    if let Some(color) = rest.strip_prefix(BACKGROUND_REPLY) {
        let left = color.trim_start_matches(is_color_digit);
        return left.is_empty() || left == "\x1b";
    }
    after.is_empty() || after == "O" || BACKGROUND_REPLY[1..].starts_with(after)
}

fn part_length(rest: &str) -> usize {
    let Some(after) = rest.strip_prefix('\x1b') else {
        let first = rest.chars().next().map_or(0, char::len_utf8);
        if rest.starts_with(is_control) {
            return first;
        }
        return rest.find(is_control).unwrap_or(rest.len());
    };
    if let Some(color) = rest.strip_prefix(BACKGROUND_REPLY) {
        let left = color.trim_start_matches(is_color_digit);
        let end = rest.len() - left.len();
        if left.starts_with('\x07') {
            return end + 1;
        }
        if left.starts_with("\x1b\\") {
            return end + 2;
        }
    }
    if after.starts_with(['\r', 'b', 'f']) {
        return 2;
    }
    if let Some(sequence) = after.strip_prefix('[') {
        let left = sequence
            .trim_start_matches(is_parameter)
            .trim_start_matches(is_intermediate);
        return match left.chars().next() {
            Some('@'..='~') => rest.len() - left.len() + 1,
            _ => 1,
        };
    }
    match after.strip_prefix('O').and_then(|left| left.chars().next()) {
        Some('\n' | '\r' | '\u{2028}' | '\u{2029}') | None => 1,
        Some(next) => 2 + next.len_utf8(),
    }
}

fn decode_text(text: &str) -> (Vec<Key>, String) {
    let mut keys = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        if let Some(body) = rest.strip_prefix(PASTE_START)
            && let Some(end) = body.find(PASTE_END)
        {
            keys.push(Key::Paste(
                body[..end].replace("\r\n", "\n").replace('\r', "\n"),
            ));
            at += PASTE_START.len() + end + PASTE_END.len();
            continue;
        }
        if is_unfinished(rest) {
            return (keys, rest.to_string());
        }
        let part = &rest[..part_length(rest)];
        at += part.len();
        if part.starts_with(BACKGROUND_REPLY) {
            keys.push(Key::Osc(part.to_string()));
        } else if let Some(key) = named(part) {
            keys.push(key);
        } else if !part.starts_with(is_control) {
            keys.push(Key::Text(part.to_string()));
        }
    }
    (keys, String::new())
}

pub fn decode(bytes: &[u8]) -> (Vec<Key>, Vec<u8>) {
    let held = (1..=bytes.len().min(3))
        .find(|count| {
            std::str::from_utf8(&bytes[bytes.len() - count..])
                .is_err_and(|error| error.valid_up_to() == 0 && error.error_len().is_none())
        })
        .unwrap_or(0);
    let complete = bytes.len() - held;
    let (keys, rest) = decode_text(&String::from_utf8_lossy(&bytes[..complete]));
    let mut tail = rest.into_bytes();
    tail.extend_from_slice(&bytes[complete..]);
    (keys, tail)
}

struct Pending {
    tail: Vec<u8>,
    reads: u64,
}

pub fn start(
    on_keys: impl Fn(Vec<Key>) + Send + Sync + 'static,
    on_end: impl FnOnce(Option<String>) + Send + 'static,
    on_signal: impl Fn(i32) + Send + 'static,
    query_background: bool,
    out: &mut impl Write,
) -> io::Result<()> {
    sys::enable_raw_mode()?;
    sys::watch_signals(
        &[sys::SIGTERM, sys::SIGINT, sys::SIGHUP, sys::SIGWINCH],
        on_signal,
    );
    let on_keys = Arc::new(on_keys);
    let pending = Arc::new(Mutex::new(Pending {
        tail: Vec::new(),
        reads: 0,
    }));
    thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        let failure = loop {
            let count = match sys::read_input(&mut buffer) {
                Ok(0) => break None,
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) if error.raw_os_error() == Some(READ_EIO) => {
                    break Some("read EIO".to_string());
                }
                Err(error) => break Some(node_read_error(&error)),
            };
            let mut state = pending.lock().unwrap();
            state.tail.extend_from_slice(&buffer[..count]);
            let (keys, tail) = decode(&state.tail);
            state.tail = tail;
            state.reads += 1;
            let rest =
                std::str::from_utf8(&state.tail).map_or_else(|error| error.valid_up_to(), str::len);
            let wait = match &state.tail[..rest] {
                [] => None,
                b"\x1b" => Some(Duration::from_millis(50)),
                _ => Some(Duration::from_millis(300)),
            };
            let read = state.reads;
            drop(state);
            if !keys.is_empty() {
                on_keys(keys);
            }
            if let Some(wait) = wait {
                let pending = Arc::clone(&pending);
                let on_keys = Arc::clone(&on_keys);
                thread::spawn(move || {
                    thread::sleep(wait);
                    let mut state = pending.lock().unwrap();
                    if state.reads == read {
                        state.tail.drain(..rest);
                        drop(state);
                        on_keys(vec![Key::Esc]);
                    }
                });
            }
        };
        on_end(failure);
    });
    let modify_other_keys = if io::stdout().is_terminal() {
        "\x1b[>4;1m"
    } else {
        ""
    };
    let query = if query_background {
        "\x1b]11;?\x07"
    } else {
        ""
    };
    write!(out, "\x1b[?2004h{modify_other_keys}{query}")?;
    out.flush()
}

pub fn size() -> (u16, u16) {
    let (columns, rows) = sys::window_size();
    (
        if columns == 0 { 80 } else { columns },
        if rows == 0 { 24 } else { rows },
    )
}

pub fn stop(out: &mut impl Write) -> io::Result<()> {
    sys::restore_terminal();
    let modify_other_keys = if io::stdout().is_terminal() {
        "\x1b[>4;0m"
    } else {
        ""
    };
    write!(out, "{modify_other_keys}\x1b[?2004l\x1b[?25h")?;
    out.flush()
}

pub fn fatal_exit(
    message: &str,
    session_dir: &Path,
    restore: impl FnOnce(),
    out: &mut impl Write,
    err: &mut impl Write,
) -> i32 {
    journal(
        session_dir,
        "error",
        json!({ "kind": "fatal", "message": message }),
    );
    restore();
    let _ = stop(out);
    let _ = writeln!(err, "error: {message}");
    journal(session_dir, "end", json!({ "reason": "error" }));
    1
}
