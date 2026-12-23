use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

#[cfg(test)]
mod tests;

pub const ASSISTANT: &str = "● ";
pub const PROMPT: &str = "❯ ";
pub const BULLET: &str = "- ";
pub const NESTED: &str = "◦ ";
pub const CORNER: &str = "└ ";
pub const SHELL_MARK: &str = "$ ";
pub const ELLIPSIS: &str = "…";
pub const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
pub const TABLE_TL: &str = "┌";
pub const TABLE_TM: &str = "┬";
pub const TABLE_TR: &str = "┐";
pub const TABLE_ML: &str = "├";
pub const TABLE_MM: &str = "┼";
pub const TABLE_MR: &str = "┤";
pub const TABLE_BL: &str = "└";
pub const TABLE_BM: &str = "┴";
pub const TABLE_BR: &str = "┘";
pub const TABLE_BAR: &str = "│";
pub const TABLE_LINE: &str = "─";

const COLOR_CLOSE: &str = "\x1b[39m";

static COLOR: AtomicBool = AtomicBool::new(false);
static ACCENT: AtomicU8 = AtomicU8::new(63);

pub fn set_color(enabled: bool) {
    COLOR.store(enabled, Ordering::SeqCst);
}

pub fn set_background(luminance: f64) {
    ACCENT.store(if luminance < 0.5 { 111 } else { 63 }, Ordering::SeqCst);
}

fn format(text: &str, open: &str, close: &str, replace: &str) -> String {
    if !COLOR.load(Ordering::SeqCst) {
        return text.to_string();
    }
    let mut units = 0;
    let from = text
        .char_indices()
        .find(|(_, character)| {
            let reached = units >= open.len();
            units += character.len_utf16();
            reached
        })
        .map_or(text.len(), |(index, _)| index);
    match text[from..].find(close) {
        Some(found) => {
            let index = from + found;
            format!(
                "{open}{}{}{close}",
                &text[..index],
                text[index..].replace(close, replace)
            )
        }
        None => format!("{open}{text}{close}"),
    }
}

pub fn bold(text: &str) -> String {
    format(text, "\x1b[1m", "\x1b[22m", "\x1b[22m\x1b[1m")
}

pub fn dim(text: &str) -> String {
    format(text, "\x1b[2m", "\x1b[22m", "\x1b[22m\x1b[2m")
}

pub fn italic(text: &str) -> String {
    format(text, "\x1b[3m", "\x1b[23m", "\x1b[3m")
}

pub fn underline(text: &str) -> String {
    format(text, "\x1b[4m", "\x1b[24m", "\x1b[4m")
}

pub fn reverse(text: &str) -> String {
    format(text, "\x1b[7m", "\x1b[27m", "\x1b[7m")
}

pub fn red(text: &str) -> String {
    format(text, "\x1b[31m", COLOR_CLOSE, "\x1b[31m")
}

pub fn yellow(text: &str) -> String {
    format(text, "\x1b[33m", COLOR_CLOSE, "\x1b[33m")
}

pub fn bar(text: &str) -> String {
    format(
        &format(text, "\x1b[97m", COLOR_CLOSE, "\x1b[97m"),
        "\x1b[100m",
        "\x1b[49m",
        "\x1b[100m",
    )
}

pub fn heading(text: &str) -> String {
    bold(text)
}

pub fn table_border(text: &str) -> String {
    dim(text)
}

pub fn code(text: &str) -> String {
    if !COLOR.load(Ordering::SeqCst) {
        return text.to_string();
    }
    let open = format!("\x1b[38;5;{}m", ACCENT.load(Ordering::SeqCst));
    format!(
        "{open}{}{COLOR_CLOSE}",
        text.replace(COLOR_CLOSE, &format!("{COLOR_CLOSE}{open}"))
    )
}

#[derive(Clone, Copy)]
pub enum Role {
    Comment,
    Str,
    Number,
    Keyword,
    Call,
    Type,
    Added,
    Removed,
    Hunk,
}

pub fn paint(role: Role, text: &str) -> String {
    let open = match role {
        Role::Comment => "\x1b[90m",
        Role::Str | Role::Added => "\x1b[32m",
        Role::Number => "\x1b[33m",
        Role::Keyword => "\x1b[35m",
        Role::Type | Role::Hunk => "\x1b[36m",
        Role::Removed => "\x1b[31m",
        Role::Call => return code(text),
    };
    if !COLOR.load(Ordering::SeqCst) {
        return text.to_string();
    }
    format!("{open}{text}{COLOR_CLOSE}")
}

pub fn link(text: &str) -> String {
    code(&underline(text))
}

pub fn rule(columns: usize) -> String {
    dim(&TABLE_LINE.repeat(columns))
}

pub fn gutter() -> String {
    dim("│ ")
}

pub fn wrapped() -> String {
    dim("│ ↳ ")
}

pub fn color_enabled(env: &dyn Fn(&str) -> Option<String>, args: &[String], is_tty: bool) -> bool {
    let set = |name: &str| env(name).is_some_and(|value| !value.is_empty());
    let flag = |name: &str| args.iter().any(|arg| arg == name);
    !(set("NO_COLOR") || flag("--no-color"))
        && (set("FORCE_COLOR")
            || flag("--color")
            || (is_tty && env("TERM").as_deref() != Some("dumb"))
            || set("CI"))
}
