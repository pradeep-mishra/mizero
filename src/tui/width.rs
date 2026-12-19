use crate::nodecompat::replace_lone_surrogates;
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

const STRING_WIDTH_DIFFERENCES: [(char, char, usize); 60] = [
    ('\u{0605}', '\u{0605}', 1),
    ('\u{0890}', '\u{0891}', 1),
    ('\u{08e2}', '\u{08e2}', 1),
    ('\u{09be}', '\u{09be}', 1),
    ('\u{09d7}', '\u{09d7}', 1),
    ('\u{0b3e}', '\u{0b3e}', 1),
    ('\u{0b57}', '\u{0b57}', 1),
    ('\u{0bbe}', '\u{0bbe}', 1),
    ('\u{0bd7}', '\u{0bd7}', 1),
    ('\u{0cc0}', '\u{0cc2}', 1),
    ('\u{0cc7}', '\u{0ccb}', 1),
    ('\u{0cd5}', '\u{0cd6}', 1),
    ('\u{0d3e}', '\u{0d3e}', 1),
    ('\u{0d4e}', '\u{0d57}', 1),
    ('\u{0dcf}', '\u{0dcf}', 1),
    ('\u{0ddf}', '\u{0ddf}', 1),
    ('\u{115f}', '\u{115f}', 0),
    ('\u{1161}', '\u{11ff}', 1),
    ('\u{1715}', '\u{1715}', 1),
    ('\u{1734}', '\u{1734}', 1),
    ('\u{17a4}', '\u{17a4}', 1),
    ('\u{17d8}', '\u{17d8}', 1),
    ('\u{1b35}', '\u{1b35}', 1),
    ('\u{1b3b}', '\u{1b3b}', 1),
    ('\u{1b3d}', '\u{1b3d}', 1),
    ('\u{1b43}', '\u{1b44}', 1),
    ('\u{1baa}', '\u{1baa}', 1),
    ('\u{1bf2}', '\u{1bf3}', 1),
    ('\u{2d7f}', '\u{2d7f}', 0),
    ('\u{302e}', '\u{302f}', 2),
    ('\u{a8fa}', '\u{a8fa}', 1),
    ('\u{a953}', '\u{a953}', 1),
    ('\u{a9c0}', '\u{a9c0}', 1),
    ('\u{d7b0}', '\u{d7fb}', 1),
    ('\u{fff9}', '\u{fffb}', 0),
    ('\u{111c0}', '\u{111c3}', 1),
    ('\u{11235}', '\u{11235}', 1),
    ('\u{1133e}', '\u{1133e}', 1),
    ('\u{1134d}', '\u{11357}', 1),
    ('\u{113b8}', '\u{113b8}', 1),
    ('\u{113c2}', '\u{113c9}', 1),
    ('\u{113cf}', '\u{113cf}', 1),
    ('\u{113d1}', '\u{113d1}', 1),
    ('\u{114b0}', '\u{114b0}', 1),
    ('\u{114bd}', '\u{114bd}', 1),
    ('\u{115af}', '\u{115af}', 1),
    ('\u{116b6}', '\u{116b6}', 1),
    ('\u{11930}', '\u{11930}', 1),
    ('\u{1193d}', '\u{1193d}', 1),
    ('\u{1193f}', '\u{11941}', 1),
    ('\u{11a84}', '\u{11a89}', 1),
    ('\u{11d46}', '\u{11d46}', 1),
    ('\u{11f02}', '\u{11f02}', 1),
    ('\u{11f41}', '\u{11f41}', 1),
    ('\u{13430}', '\u{1343f}', 0),
    ('\u{16ff0}', '\u{16ff1}', 2),
    ('\u{1d165}', '\u{1d166}', 1),
    ('\u{1d16d}', '\u{1d172}', 1),
    ('\u{1d250}', '\u{1d252}', 1),
    ('\u{1d25f}', '\u{1d281}', 1),
];

const ZWJ: char = '\u{200d}';
const VS15: char = '\u{fe0e}';
const VS16: char = '\u{fe0f}';
const MODIFIER: char = '\u{1f3fb}';
const TEXT_STYLE_WIDE: [char; 6] = [
    '\u{3030}',
    '\u{303d}',
    '\u{3297}',
    '\u{3299}',
    '\u{1f202}',
    '\u{1f237}',
];

fn is_prepended_mark(character: char) -> bool {
    matches!(
        character,
        '\u{600}'
            ..='\u{605}'
                | '\u{6dd}'
                | '\u{890}'
                | '\u{891}'
                | '\u{8e2}'
                | '\u{110bd}'
                | '\u{110cd}'
    )
}

fn is_hangul(character: char) -> bool {
    matches!(character, '\u{1100}'..='\u{11ff}' | '\u{a960}'..='\u{a97c}' | '\u{ac00}'..='\u{d7a3}' | '\u{d7b0}'..='\u{d7c6}' | '\u{d7cb}'..='\u{d7fb}')
}

fn is_regional_indicator(character: char) -> bool {
    ('\u{1f1e6}'..='\u{1f1ff}').contains(&character)
}

fn is_modifier(character: char) -> bool {
    ('\u{1f3fb}'..='\u{1f3ff}').contains(&character)
}

fn is_modifier_base(character: char) -> bool {
    character.width().unwrap_or(0) > 0 && format!("{character}{MODIFIER}").width() == 2
}

fn is_pictographic(character: char) -> bool {
    format!("\u{1f600}{ZWJ}{character}").graphemes(true).count() == 1
        && format!("a{character}").graphemes(true).count() == 2
}

fn code_point_width(character: char) -> usize {
    STRING_WIDTH_DIFFERENCES
        .iter()
        .find(|(first, last, _)| (*first..=*last).contains(&character))
        .map_or(character.width().unwrap_or(0), |(_, _, width)| *width)
}

fn stray_modifiers(characters: &[char], from: usize) -> usize {
    (from..characters.len())
        .filter(|&at| {
            is_modifier(characters[at])
                && characters[at - 1] != ZWJ
                && !is_modifier_base(characters[at - 1])
        })
        .count()
}

fn is_emoji_presentation(character: char) -> bool {
    is_modifier(character)
        || (character.width() == Some(2)
            && is_pictographic(character)
            && !TEXT_STYLE_WIDE.contains(&character))
}

fn starts_with_emoji(characters: &[char]) -> bool {
    match characters {
        [first, ..] if is_regional_indicator(*first) || is_emoji_presentation(*first) => true,
        [first, VS16, ..] => {
            TEXT_STYLE_WIDE.contains(first)
                || (first.width() == Some(1) && format!("{first}{VS16}").width() == 2)
        }
        [first, second, ..] => is_modifier(*second) && is_modifier_base(*first),
        _ => false,
    }
}

fn zwj_sequence_end(characters: &[char]) -> Option<usize> {
    characters
        .windows(2)
        .position(|pair| pair[0] == ZWJ && is_pictographic(pair[1]))
        .map(|at| at + 2)
}

fn cluster_width(characters: &[char]) -> usize {
    let marks = characters
        .iter()
        .take_while(|character| is_prepended_mark(**character))
        .count();
    if marks > 0 {
        let rest = &characters[marks..];
        let rest_width = cluster_width(rest);
        let visible = &rest[rest
            .iter()
            .position(|character| code_point_width(*character) > 0)
            .unwrap_or(rest.len())..];
        let wide = rest_width >= 2
            && (code_point_width(visible[0]) == 2
                || starts_with_emoji(visible)
                || zwj_sequence_end(visible).is_some());
        return if wide { rest_width } else { marks + rest_width };
    }
    let Some(start) = characters
        .iter()
        .position(|character| code_point_width(*character) > 0)
    else {
        return 0;
    };
    let visible = &characters[start..];
    let first = characters[0];
    if is_hangul(first) {
        let width = first.width().unwrap_or(0).max(1);
        return width + stray_modifiers(characters, 1) * 2;
    }
    if let [first, VS15, ..] = visible
        && u32::from(*first) < 0x10000
        && is_emoji_presentation(*first)
    {
        return 1;
    }
    if starts_with_emoji(visible) {
        return 2 + stray_modifiers(visible, 1) * 2;
    }
    if let Some(end) = zwj_sequence_end(visible) {
        return 2 + stray_modifiers(visible, end) * 2;
    }
    visible
        .iter()
        .take_while(|character| **character != ZWJ)
        .map(|character| code_point_width(*character))
        .sum()
}

fn grapheme_width(grapheme: &str) -> usize {
    cluster_width(&grapheme.chars().collect::<Vec<_>>())
}

fn is_kirat_rai_vowel(character: char) -> bool {
    ('\u{16d63}'..='\u{16d6a}').contains(&character)
}

pub fn text_width(text: &str) -> usize {
    let mut previous = None;
    let text: String = strip_ansi(&replace_lone_surrogates(text))
        .chars()
        .filter(|character| {
            let run = is_kirat_rai_vowel(*character) && previous.is_some_and(is_kirat_rai_vowel);
            previous = Some(*character);
            !run
        })
        .collect();
    text.graphemes(true).map(grapheme_width).sum()
}

pub fn graphemes(text: &str) -> Vec<&str> {
    text.graphemes(true).collect()
}
