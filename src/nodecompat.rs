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

const LONE_SURROGATE_BASE: u32 = 0xF0000;

fn lone_surrogate(unit: u16) -> char {
    char::from_u32(LONE_SURROGATE_BASE + u32::from(unit) - 0xD800).unwrap_or('\u{fffd}')
}

fn lone_unit(character: char) -> Option<u16> {
    let code = character as u32;
    (LONE_SURROGATE_BASE..LONE_SURROGATE_BASE + 0x800)
        .contains(&code)
        .then(|| (code - LONE_SURROGATE_BASE + 0xD800) as u16)
}

fn escape_unit(characters: &[char], at: usize) -> Option<u16> {
    let digits = characters.get(at..at + 6)?;
    if digits[0] != '\\' || digits[1] != 'u' || !digits[2..].iter().all(char::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(&digits[2..].iter().collect::<String>(), 16).ok()
}

pub fn decode_lone_surrogates(json: &str) -> String {
    let characters: Vec<char> = json.chars().collect();
    let mut decoded = String::with_capacity(json.len());
    let mut at = 0;
    while at < characters.len() {
        if characters[at] != '\\' {
            decoded.push(characters[at]);
            at += 1;
            continue;
        }
        match escape_unit(&characters, at) {
            Some(0xD800..0xDC00)
                if matches!(escape_unit(&characters, at + 6), Some(0xDC00..0xE000)) =>
            {
                decoded.extend(&characters[at..at + 12]);
                at += 12;
            }
            Some(unit @ 0xD800..0xE000) => {
                decoded.push(lone_surrogate(unit));
                at += 6;
            }
            _ => {
                decoded.extend(&characters[at..(at + 2).min(characters.len())]);
                at += 2;
            }
        }
    }
    decoded
}

pub fn push_joining_surrogates(text: &mut String, more: &str) {
    let high = text.chars().last().and_then(lone_unit);
    let low = more.chars().next().and_then(lone_unit);
    if let (Some(high @ 0xD800..0xDC00), Some(low @ 0xDC00..0xE000)) = (high, low)
        && let Some(Ok(pair)) = char::decode_utf16([high, low]).next()
    {
        text.pop();
        text.push(pair);
        text.push_str(&more[more.chars().next().map_or(0, char::len_utf8)..]);
        return;
    }
    text.push_str(more);
}

pub fn escape_lone_surrogates(json: &str) -> String {
    json.chars()
        .map(|character| match lone_unit(character) {
            Some(unit) => format!("\\u{unit:04x}"),
            None => character.to_string(),
        })
        .collect()
}

pub fn replace_lone_surrogates(text: &str) -> String {
    text.chars()
        .map(|character| {
            if lone_unit(character).is_some() {
                '\u{fffd}'
            } else {
                character
            }
        })
        .collect()
}
