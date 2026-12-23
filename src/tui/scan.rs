use super::look::{self, Role};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Default, PartialEq)]
enum Mode {
    #[default]
    Unknown,
    Code,
    Diff,
}

#[derive(Clone, Default)]
pub struct Scan {
    mode: Mode,
    block_comment: bool,
    backtick: bool,
}

const KEYWORDS: &[&str] = &[
    "if",
    "else",
    "for",
    "while",
    "return",
    "fn",
    "function",
    "def",
    "let",
    "const",
    "var",
    "class",
    "struct",
    "enum",
    "interface",
    "import",
    "export",
    "from",
    "match",
    "async",
    "await",
    "true",
    "false",
    "null",
    "None",
    "nil",
    "self",
    "this",
];

fn is_name_start(character: char) -> bool {
    character.is_ascii_alphabetic() || character == '_'
}

fn is_name_part(character: char) -> bool {
    character.is_ascii_alphanumeric() || character == '_'
}

fn capitalised(name: &str) -> bool {
    name.starts_with(|first: char| first.is_ascii_uppercase())
        && name.chars().any(|character| character.is_ascii_lowercase())
}

fn closing_position(characters: &[char], from: usize, closer: &[char]) -> Option<usize> {
    (from..characters.len().saturating_sub(closer.len() - 1))
        .find(|&at| characters[at..].starts_with(closer))
}

fn string_end(characters: &[char], from: usize, quote: char) -> Option<usize> {
    let mut at = from;
    while at < characters.len() {
        if characters[at] == '\\' {
            at += 2;
        } else if characters[at] == quote {
            return Some(at);
        } else {
            at += 1;
        }
    }
    None
}

impl Scan {
    pub fn new(info: &str) -> Scan {
        let word = info.split_whitespace().next().unwrap_or("");
        let diff = word.eq_ignore_ascii_case("diff") || word.eq_ignore_ascii_case("patch");
        Scan {
            mode: if diff { Mode::Diff } else { Mode::Unknown },
            ..Scan::default()
        }
    }

    pub fn line(&mut self, content: &str) -> String {
        let start = content.trim_start();
        if self.mode == Mode::Unknown && !start.is_empty() {
            let starts_diff = start.starts_with("@@ ") || start.starts_with("diff --git");
            self.mode = if starts_diff { Mode::Diff } else { Mode::Code };
        }
        match self.mode {
            Mode::Diff => diff_line(content),
            _ => self.code_line(content),
        }
    }

    fn code_line(&mut self, content: &str) -> String {
        let characters: Vec<char> = content.chars().collect();
        let mut out = String::new();
        let mut at = 0;
        let span = |out: &mut String, role: Role, from: usize, to: usize| {
            let text: String = characters[from..to.min(characters.len())].iter().collect();
            out.push_str(&look::paint(role, &text));
        };
        while at < characters.len() {
            if self.block_comment {
                let end = closing_position(&characters, at, &['*', '/']).map(|found| found + 2);
                self.block_comment = end.is_none();
                let to = end.unwrap_or(characters.len());
                span(&mut out, Role::Comment, at, to);
                at = to;
                continue;
            }
            if self.backtick {
                let end = string_end(&characters, at, '`').map(|found| found + 1);
                self.backtick = end.is_none();
                let to = end.unwrap_or(characters.len());
                span(&mut out, Role::Str, at, to);
                at = to;
                continue;
            }
            let character = characters[at];
            let after_space = at == 0 || characters[at - 1].is_whitespace();
            let next = characters.get(at + 1).copied();
            if after_space && (character == '#' || (character == '/' && next == Some('/'))) {
                span(&mut out, Role::Comment, at, characters.len());
                at = characters.len();
            } else if after_space && character == '/' && next == Some('*') {
                let end = closing_position(&characters, at + 2, &['*', '/']).map(|found| found + 2);
                self.block_comment = end.is_none();
                let to = end.unwrap_or(characters.len());
                span(&mut out, Role::Comment, at, to);
                at = to;
            } else if characters[..at].iter().all(|before| before.is_whitespace())
                && character == '-'
                && next == Some('-')
                && characters.get(at + 2).is_none_or(|&third| third == ' ')
            {
                span(&mut out, Role::Comment, at, characters.len());
                at = characters.len();
            } else if matches!(character, '"' | '`')
                || (character == '\'' && (at == 0 || !is_name_part(characters[at - 1])))
            {
                let end = string_end(&characters, at + 1, character).map(|found| found + 1);
                if end.is_none() && character == '`' {
                    self.backtick = true;
                }
                let to = end.unwrap_or(characters.len());
                span(&mut out, Role::Str, at, to);
                at = to;
            } else if is_name_start(character) {
                let mut to = at;
                while to < characters.len() && is_name_part(characters[to]) {
                    to += 1;
                }
                let name: String = characters[at..to].iter().collect();
                let role = if KEYWORDS.contains(&name.as_str()) {
                    Some(Role::Keyword)
                } else if capitalised(&name) {
                    Some(Role::Type)
                } else if characters.get(to) == Some(&'(') {
                    Some(Role::Call)
                } else {
                    None
                };
                match role {
                    Some(role) => out.push_str(&look::paint(role, &name)),
                    None => out.push_str(&name),
                }
                at = to;
            } else if character.is_ascii_digit() && (at == 0 || !is_name_part(characters[at - 1])) {
                let mut to = at;
                while to < characters.len()
                    && (is_name_part(characters[to]) || characters[to] == '.')
                {
                    to += 1;
                }
                span(&mut out, Role::Number, at, to);
                at = to;
            } else {
                out.push(character);
                at += 1;
            }
        }
        out
    }
}

fn diff_line(content: &str) -> String {
    let start = content.trim_start();
    let indent = &content[..content.len() - start.len()];
    let role = if start.starts_with('+') {
        Some(Role::Added)
    } else if start.starts_with('-') {
        Some(Role::Removed)
    } else if start.starts_with("@@") {
        Some(Role::Hunk)
    } else {
        None
    };
    match role {
        Some(role) => format!("{indent}{}", look::paint(role, start)),
        None => content.to_string(),
    }
}
