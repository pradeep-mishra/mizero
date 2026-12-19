use std::borrow::Cow;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

const EAGAIN: i32 = if cfg!(target_os = "macos") { 35 } else { 11 };
const ENAMETOOLONG: i32 = if cfg!(target_os = "macos") { 63 } else { 36 };
const ELOOP: i32 = if cfg!(target_os = "macos") { 62 } else { 40 };

fn is_js_whitespace(character: char) -> bool {
    character != '\u{85}' && (character.is_whitespace() || character == '\u{feff}')
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

pub fn normalize_path(path: &Path) -> PathBuf {
    let absolute = path.is_absolute();
    let mut parts: Vec<&OsStr> = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => parts.push(name),
            Component::ParentDir => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push(OsStr::new(".."));
                }
            }
            _ => {}
        }
    }
    let mut joined = PathBuf::from(if absolute { "/" } else { "" });
    joined.extend(parts);
    joined
}

fn errno_names(error: &io::Error) -> Option<(&'static str, &'static str)> {
    Some(match error.raw_os_error()? {
        1 => ("EPERM", "operation not permitted"),
        2 => ("ENOENT", "no such file or directory"),
        5 => ("EIO", "i/o error"),
        7 => ("E2BIG", "argument list too long"),
        8 => ("ENOEXEC", "exec format error"),
        12 => ("ENOMEM", "not enough memory"),
        13 => ("EACCES", "permission denied"),
        17 => ("EEXIST", "file already exists"),
        20 => ("ENOTDIR", "not a directory"),
        21 => ("EISDIR", "illegal operation on a directory"),
        22 => ("EINVAL", "invalid argument"),
        24 => ("EMFILE", "too many open files"),
        28 => ("ENOSPC", "no space left on device"),
        30 => ("EROFS", "read-only file system"),
        EAGAIN => ("EAGAIN", "resource temporarily unavailable"),
        ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
        ELOOP => ("ELOOP", "too many symbolic links encountered"),
        _ => return None,
    })
}

pub fn node_error(error: io::Error, syscall: &str, paths: &[&Path]) -> io::Error {
    let Some((code, meaning)) = errno_names(&error) else {
        return error;
    };
    let shown: Vec<String> = paths
        .iter()
        .map(|path| format!("'{}'", path.display()))
        .collect();
    io::Error::other(format!(
        "{code}: {meaning}, {syscall} {}",
        shown.join(" -> ")
    ))
}

pub fn node_read_error(error: &io::Error) -> String {
    match errno_names(error) {
        Some((code, _)) => format!("read {code}"),
        None => error.to_string(),
    }
}

pub fn node_spawn_error(error: &io::Error) -> String {
    match errno_names(error) {
        Some((code, _)) => format!("spawn bash {code}"),
        None => error.to_string(),
    }
}

pub fn create_dir_all(path: &Path) -> io::Result<()> {
    fs::create_dir_all(path).map_err(|error| {
        let first_missing = path
            .ancestors()
            .take_while(|ancestor| !ancestor.exists())
            .last()
            .unwrap_or(path);
        node_error(error, "mkdir", &[first_missing])
    })
}

pub fn current_dir() -> io::Result<PathBuf> {
    std::env::current_dir().map_err(|error| match errno_names(&error) {
        Some((code, meaning)) => io::Error::other(format!(
            "{code}: process.cwd failed with error {meaning}, the current working directory was likely removed without changing the working directory, uv_cwd"
        )),
        None => error,
    })
}

const HIGH_MARK: char = '\u{fffe}';
const LOW_MARK: char = '\u{ffff}';
const DIGIT_BASE: u32 = 0xFDD0;
const LONE_LENGTH: usize = 9;

fn lone_surrogate(unit: u16) -> String {
    let mark = if unit < 0xDC00 { HIGH_MARK } else { LOW_MARK };
    let value = u32::from(unit) & 0x3FF;
    [mark, digit(value >> 5), digit(value & 31)]
        .iter()
        .collect()
}

fn digit(value: u32) -> char {
    char::from_u32(DIGIT_BASE + value).unwrap()
}

fn digit_value(character: char) -> Option<u32> {
    let code = character as u32;
    (DIGIT_BASE..DIGIT_BASE + 32)
        .contains(&code)
        .then(|| code - DIGIT_BASE)
}

fn lone_at(text: &str) -> Option<u16> {
    let mut characters = text.chars();
    let base = match characters.next()? {
        HIGH_MARK => 0xD800,
        LOW_MARK => 0xDC00,
        _ => return None,
    };
    let high = digit_value(characters.next()?)?;
    let low = digit_value(characters.next()?)?;
    Some(base + (high << 5 | low) as u16)
}

fn lone_runs(text: &str) -> impl Iterator<Item = (usize, u16)> + '_ {
    text.match_indices([HIGH_MARK, LOW_MARK])
        .filter_map(|(at, _)| lone_at(&text[at..]).map(|unit| (at, unit)))
}

fn map_lone_surrogates(text: &str, replacement: impl Fn(u16) -> String) -> Cow<'_, str> {
    let mut runs = lone_runs(text).peekable();
    if runs.peek().is_none() {
        return Cow::Borrowed(text);
    }
    let mut mapped = String::with_capacity(text.len());
    let mut from = 0;
    for (at, unit) in runs {
        mapped.push_str(&text[from..at]);
        mapped.push_str(&replacement(unit));
        from = at + LONE_LENGTH;
    }
    mapped.push_str(&text[from..]);
    Cow::Owned(mapped)
}

fn join_lone_pairs(text: String) -> String {
    let runs: Vec<(usize, u16)> = lone_runs(&text).collect();
    let joinable = |index: usize| {
        let (at, unit) = runs[index];
        (0xD800..0xDC00).contains(&unit)
            && runs
                .get(index + 1)
                .is_some_and(|(next, low)| *next == at + LONE_LENGTH && *low >= 0xDC00)
    };
    if !(0..runs.len()).any(joinable) {
        return text;
    }
    let mut joined = String::with_capacity(text.len());
    let mut from = 0;
    let mut index = 0;
    while index < runs.len() {
        if joinable(index)
            && let Some(Ok(pair)) = char::decode_utf16([runs[index].1, runs[index + 1].1]).next()
        {
            joined.push_str(&text[from..runs[index].0]);
            joined.push(pair);
            from = runs[index].0 + 2 * LONE_LENGTH;
            index += 1;
        }
        index += 1;
    }
    joined.push_str(&text[from..]);
    joined
}

pub fn lone_length(text: &str) -> Option<usize> {
    lone_at(text).map(|_| LONE_LENGTH)
}

fn escape_unit(bytes: &[u8], at: usize) -> Option<u16> {
    let digits = bytes.get(at + 2..at + 6)?;
    if bytes[at] != b'\\' || bytes[at + 1] != b'u' || !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
}

pub fn decode_lone_surrogates(json: &str) -> String {
    let bytes = json.as_bytes();
    let mut decoded = String::with_capacity(json.len());
    let mut from = 0;
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        match escape_unit(bytes, at) {
            Some(0xD800..0xDC00) if matches!(escape_unit(bytes, at + 6), Some(0xDC00..0xE000)) => {
                at += 12;
            }
            Some(unit @ 0xD800..0xE000) => {
                decoded.push_str(&json[from..at]);
                decoded.push_str(&lone_surrogate(unit));
                at += 6;
                from = at;
            }
            _ => {
                at += if bytes.get(at + 1) == Some(&b'\\') {
                    2
                } else {
                    1
                }
            }
        }
    }
    decoded.push_str(&json[from..]);
    join_lone_pairs(decoded)
}

pub fn push_joining_surrogates(text: &mut String, more: &str) {
    let high = text
        .len()
        .checked_sub(LONE_LENGTH)
        .and_then(|from| text.get(from..))
        .and_then(lone_at);
    if let (Some(high @ 0xD800..0xDC00), Some(low @ 0xDC00..0xE000)) = (high, lone_at(more))
        && let Some(Ok(pair)) = char::decode_utf16([high, low]).next()
    {
        text.truncate(text.len() - LONE_LENGTH);
        text.push(pair);
        text.push_str(&more[LONE_LENGTH..]);
        return;
    }
    text.push_str(more);
}

pub fn escape_lone_surrogates(json: String) -> String {
    match map_lone_surrogates(&json, |unit| format!("\\u{unit:04x}")) {
        Cow::Borrowed(_) => json,
        Cow::Owned(escaped) => escaped,
    }
}

pub fn replace_lone_surrogates(text: &str) -> Cow<'_, str> {
    map_lone_surrogates(text, |_| "\u{fffd}".to_string())
}

pub fn utf16_length(text: &str) -> usize {
    text.encode_utf16().count() - 2 * lone_runs(text).count()
}
