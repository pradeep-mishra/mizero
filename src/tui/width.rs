use unicode_segmentation::UnicodeSegmentation;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

#[cfg(test)]
mod tests;

const STRING_TERMINATOR: char = '\u{9c}';

fn is_string_control(character: char) -> bool {
    matches!(character, '\x18' | '\x1a' | '\x1b' | '\u{80}'..='\u{9f}')
}

fn terminator_length(text: &str, bell: bool) -> Option<usize> {
    if bell && text.starts_with('\x07') {
        Some(1)
    } else if text.starts_with("\x1b\\") {
        Some(2)
    } else if text.starts_with(STRING_TERMINATOR) {
        Some(STRING_TERMINATOR.len_utf8())
    } else {
        None
    }
}

fn payload_end(text: &str, bell: bool) -> usize {
    text.find(|character| is_string_control(character) || (bell && character == '\x07'))
        .unwrap_or(text.len())
}

fn linux_palette_length(text: &str) -> Option<usize> {
    let rest = text.strip_prefix("\x1b]")?;
    let body = if rest.starts_with('R') {
        1
    } else if rest.starts_with('P')
        && rest
            .get(1..8)
            .is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))
    {
        8
    } else {
        return None;
    };
    Some(2 + body + terminator_length(&rest[body..], true).unwrap_or(0))
}

fn string_length(text: &str, introducers: &[&str], bell: bool) -> Option<usize> {
    let opener = introducers
        .iter()
        .find(|introducer| text.starts_with(**introducer))?;
    let rest = &text[opener.len()..];
    let end = payload_end(rest, bell);
    Some(opener.len() + end + terminator_length(&rest[end..], bell)?)
}

fn control_sequence_length(text: &str) -> Option<usize> {
    let opener = ["\x1b[", "\u{9b}"]
        .into_iter()
        .find(|opener| text.starts_with(opener))?;
    let rest = &text[opener.len()..];
    let left = rest
        .trim_start_matches(|character| ('\x30'..='\x3f').contains(&character))
        .trim_start_matches(|character| ('\x20'..='\x2f').contains(&character));
    match left.chars().next() {
        Some('\x40'..='\x7e') => Some(text.len() - left.len() + 1),
        _ => None,
    }
}

fn escape_length(text: &str) -> Option<usize> {
    let rest = text.strip_prefix('\x1b')?;
    let left = rest.trim_start_matches(|character| ('\x20'..='\x2f').contains(&character));
    if left.len() < rest.len() {
        return match left.chars().next() {
            Some('\x30'..='\x7e') => Some(text.len() - left.len() + 1),
            _ => None,
        };
    }
    match rest.chars().next() {
        Some(
            '0'..='9'
            | 'A'..='P'
            | 'R'..='T'
            | 'Z'
            | 'c'
            | 'f'..='o'
            | 'q'..='u'
            | 'y'
            | '='
            | '>'
            | '<'
            | '~'
            | '|'
            | '}',
        ) => Some(2),
        _ => None,
    }
}

fn ansi_length(text: &str) -> Option<usize> {
    linux_palette_length(text)
        .or_else(|| string_length(text, &["\x1b]", "\u{9d}"], true))
        .or_else(|| {
            string_length(
                text,
                &[
                    "\x1bP", "\x1bX", "\x1b^", "\x1b_", "\x1bk", "\u{90}", "\u{98}", "\u{9e}",
                    "\u{9f}",
                ],
                false,
            )
        })
        .or_else(|| control_sequence_length(text))
        .or_else(|| escape_length(text))
}

fn strip_ansi(text: &str) -> String {
    let mut plain = String::new();
    let mut at = 0;
    while let Some(character) = text[at..].chars().next() {
        match ansi_length(&text[at..]) {
            Some(length) => at += length,
            None => {
                plain.push(character);
                at += character.len_utf8();
            }
        }
    }
    plain
}

fn grapheme_width(grapheme: &str) -> usize {
    if grapheme
        .chars()
        .all(|character| character.width().is_none())
    {
        0
    } else if grapheme.starts_with(|character| ('\u{1f1e6}'..='\u{1f1ff}').contains(&character)) {
        2
    } else {
        grapheme.width()
    }
}

pub fn text_width(text: &str) -> usize {
    strip_ansi(text).graphemes(true).map(grapheme_width).sum()
}

pub fn graphemes(text: &str) -> Vec<&str> {
    text.graphemes(true).collect()
}
