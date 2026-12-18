use std::sync::OnceLock;

use characters::{is_letter_or_number, is_punctuation_or_symbol, is_space};
use regex::Regex;

pub mod characters;
mod patterns;
pub mod regex;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Text,
    Escape,
    Em,
    Strong,
    Codespan,
    Link,
    Image,
    Del,
    Br,
    Html,
}

#[derive(Debug)]
pub struct Token {
    pub kind: Kind,
    pub text: String,
    pub raw: String,
    pub href: Option<String>,
    pub tokens: Vec<Token>,
}

impl Token {
    fn leaf(kind: Kind, text: String) -> Token {
        Token {
            kind,
            text,
            raw: String::new(),
            href: None,
            tokens: Vec::new(),
        }
    }

    fn container(kind: Kind, href: Option<String>, text: String, tokens: Vec<Token>) -> Token {
        Token {
            kind,
            text,
            raw: String::new(),
            href,
            tokens,
        }
    }

    fn with_raw(mut self, raw: &[char]) -> Token {
        self.raw = raw.iter().collect();
        self
    }
}

struct Rules {
    escape: Regex,
    tag: Regex,
    link: Regex,
    reference_link: Regex,
    short_reference_link: Regex,
    emphasis_opener: Regex,
    asterisk_closer: Regex,
    underscore_closer: Regex,
    strike_opener: Regex,
    strike_closer: Regex,
    code_span: Regex,
    line_break: Regex,
    autolink: Regex,
    url: Regex,
    backpedal: Regex,
    text: Regex,
    code_or_escape: Regex,
    block_skip: Regex,
    table: Regex,
    numeric_reference: Regex,
    numeric_reference_or_ampersand: Regex,
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| Rules {
        escape: Regex::new(patterns::ESCAPE),
        tag: Regex::new(patterns::TAG),
        link: Regex::new(patterns::LINK),
        reference_link: Regex::new(patterns::REFERENCE_LINK),
        short_reference_link: Regex::new(patterns::SHORT_REFERENCE_LINK),
        emphasis_opener: Regex::new(patterns::EMPHASIS_OPENER),
        asterisk_closer: Regex::new(patterns::ASTERISK_CLOSER),
        underscore_closer: Regex::new(patterns::UNDERSCORE_CLOSER),
        strike_opener: Regex::new(patterns::STRIKE_OPENER),
        strike_closer: Regex::new(patterns::STRIKE_CLOSER),
        code_span: Regex::new(patterns::CODE_SPAN),
        line_break: Regex::new(patterns::LINE_BREAK),
        autolink: Regex::new(patterns::AUTOLINK),
        url: Regex::new(patterns::URL),
        backpedal: Regex::new(patterns::BACKPEDAL),
        text: Regex::new(patterns::TEXT),
        code_or_escape: Regex::new(patterns::CODE_OR_ESCAPE),
        block_skip: Regex::new(patterns::BLOCK_SKIP),
        table: Regex::new(patterns::TABLE),
        numeric_reference: Regex::new(patterns::NUMERIC_REFERENCE),
        numeric_reference_or_ampersand: Regex::new(patterns::NUMERIC_REFERENCE_OR_AMPERSAND),
    })
}

fn normalized(source: &str) -> Vec<char> {
    source
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .collect()
}

pub fn lex_inline(source: &str) -> Vec<Token> {
    Lexer::new().inline_tokens(&normalized(source))
}

pub struct Table {
    pub header: Vec<Vec<Token>>,
    pub rows: Vec<Vec<Vec<Token>>>,
}

fn is_cell_content(character: char) -> bool {
    !matches!(character, ' ' | '\t' | '\r' | '\n')
}

fn split_cells(row: &[char], count: usize) -> Vec<Vec<char>> {
    let mut spaced = Vec::with_capacity(row.len() * 2);
    for (index, &character) in row.iter().enumerate() {
        if character == '|' {
            let backslashes = row[..index]
                .iter()
                .rev()
                .take_while(|&&c| c == '\\')
                .count();
            if backslashes % 2 == 0 {
                spaced.push(' ');
            }
        }
        spaced.push(character);
    }
    let mut cells: Vec<Vec<char>> = vec![Vec::new()];
    let mut index = 0;
    while index < spaced.len() {
        if spaced[index] == ' ' && spaced.get(index + 1) == Some(&'|') {
            cells.push(Vec::new());
            index += 2;
        } else {
            cells.last_mut().unwrap().push(spaced[index]);
            index += 1;
        }
    }
    if !cells[0].iter().any(|&c| is_cell_content(c)) {
        cells.remove(0);
    }
    if cells
        .last()
        .is_some_and(|cell| !cell.iter().any(|&c| is_cell_content(c)))
    {
        cells.pop();
    }
    if count > 0 {
        cells.resize(count, Vec::new());
    }
    cells
        .iter()
        .map(|cell| {
            let Some(start) = cell.iter().position(|&c| is_cell_content(c)) else {
                return Vec::new();
            };
            let end = cell.iter().rposition(|&c| is_cell_content(c)).unwrap() + 1;
            let mut text = Vec::new();
            let mut at = start;
            while at < end {
                if cell[at] == '\\' && cell.get(at + 1) == Some(&'|') && at + 1 < end {
                    at += 1;
                }
                text.push(cell[at]);
                at += 1;
            }
            text
        })
        .collect()
}

pub fn lex_table(source: &str) -> Option<Table> {
    let characters = normalized(source);
    if characters.starts_with(&[' '; 4]) {
        return None;
    }
    let found = rules().table.find_at(&characters, 0)?;
    let delimiter = found.text(&characters, 2)?;
    if !delimiter.iter().any(|&c| c == ':' || c == '|') {
        return None;
    }
    let header = split_cells(found.text(&characters, 1)?, 0);
    let mut alignment = delimiter;
    if alignment.first() == Some(&'|') {
        alignment = &alignment[1..];
    }
    let trailing = alignment.iter().rev().take_while(|&&c| c == ' ').count();
    if alignment.len() > trailing && alignment[alignment.len() - trailing - 1] == '|' {
        alignment = &alignment[..alignment.len() - trailing - 1];
    }
    if header.len() != alignment.iter().filter(|&&c| c == '|').count() + 1 {
        return None;
    }
    let mut body: Vec<char> = found.text(&characters, 3).unwrap_or(&[]).to_vec();
    let mut lines: Vec<Vec<char>> = Vec::new();
    if body.iter().any(|&c| is_cell_content(c)) {
        if let Some(last_break) = body.iter().rposition(|&c| c == '\n')
            && body[last_break + 1..]
                .iter()
                .all(|&c| c == ' ' || c == '\t')
        {
            body.truncate(last_break);
        }
        lines = body.split(|&c| c == '\n').map(<[char]>::to_vec).collect();
    }
    let mut lexer = Lexer::new();
    let mut cells = |texts: Vec<Vec<char>>| -> Vec<Vec<Token>> {
        texts
            .iter()
            .map(|text| {
                lexer.in_raw_block = false;
                lexer.inline_tokens(text)
            })
            .collect()
    };
    let header = cells(header);
    let rows = lines
        .iter()
        .map(|line| cells(split_cells(line, header.len())))
        .collect();
    Some(Table { header, rows })
}

struct Closers {
    asterisk: isize,
    underscore: isize,
    tilde: isize,
}

impl Closers {
    fn of(masked: &[char]) -> Closers {
        let mut closers = Closers {
            asterisk: -1,
            underscore: -1,
            tilde: -1,
        };
        let mut index = 0;
        while index < masked.len() {
            let delimiter = masked[index];
            if !matches!(delimiter, '*' | '_' | '~') {
                index += 1;
                continue;
            }
            let before = if index == 0 { '\n' } else { masked[index - 1] };
            let run = masked[index..]
                .iter()
                .take_while(|&&c| c == delimiter)
                .count();
            if !matches!(before, ' ' | '\t' | '\n' | '\r' | '\x0c') {
                match delimiter {
                    '*' => closers.asterisk = index as isize,
                    '_' => closers.underscore = index as isize,
                    _ => closers.tilde = index as isize,
                }
            }
            index += run;
        }
        closers
    }
}

fn trim(characters: &[char]) -> &[char] {
    let start = characters
        .iter()
        .position(|&c| !is_space(c))
        .unwrap_or(characters.len());
    let end = characters
        .iter()
        .rposition(|&c| !is_space(c))
        .map_or(start, |last| last + 1);
    &characters[start..end]
}

fn without_trailing(characters: &[char], removed: char) -> usize {
    characters
        .iter()
        .rposition(|&c| c != removed)
        .map_or(0, |last| last + 1)
}

fn unbalanced_parenthesis(characters: &[char]) -> isize {
    if !characters.contains(&'(') && !characters.contains(&')') {
        return -1;
    }
    let mut depth = 0;
    let mut index = 0;
    while index < characters.len() {
        match characters[index] {
            '\\' => index += 1,
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth < 0 {
                    return index as isize;
                }
            }
            _ => {}
        }
        index += 1;
    }
    if depth > 0 { -2 } else { -1 }
}

fn unescape_punctuation(characters: &[char]) -> String {
    let mut text = String::new();
    let mut index = 0;
    while index < characters.len() {
        if characters[index] == '\\'
            && characters
                .get(index + 1)
                .is_some_and(|&c| is_punctuation_or_symbol(c))
        {
            index += 1;
        }
        text.push(characters[index]);
        index += 1;
    }
    text
}

fn boundary(character: char) -> bool {
    is_space(character) || is_punctuation_or_symbol(character)
}

fn raw_block_tag(tag: &[char], closing: bool) -> bool {
    let name_start = if closing { 2 } else { 1 };
    let Some(rest) = tag.get(name_start..) else {
        return false;
    };
    let lowered: String = rest.iter().take(7).collect::<String>().to_lowercase();
    ["pre", "code", "kbd", "script"].iter().any(|name| {
        lowered.starts_with(name)
            && rest
                .get(name.len())
                .is_some_and(|&c| c == '>' || is_space(c))
    })
}

fn tag_start(tag: &[char], expected: &str) -> bool {
    tag.iter()
        .take(expected.len())
        .collect::<String>()
        .eq_ignore_ascii_case(expected)
}

struct Lexer {
    rules: &'static Rules,
    in_link: bool,
    in_raw_block: bool,
    link_emitted: bool,
    link_paren_possible: bool,
}

impl Lexer {
    fn new() -> Lexer {
        Lexer {
            rules: rules(),
            in_link: false,
            in_raw_block: false,
            link_emitted: false,
            link_paren_possible: true,
        }
    }

    fn inline_tokens(&mut self, source: &[char]) -> Vec<Token> {
        let outer = self.link_paren_possible;
        self.link_paren_possible = source.contains(&')');
        let tokens = self.tokenize(source);
        self.link_paren_possible = outer;
        tokens
    }

    fn tokenize(&mut self, source: &[char]) -> Vec<Token> {
        let delimited = source.iter().any(|c| matches!(c, '*' | '_' | '~'));
        let masked = if delimited {
            self.mask(source)
        } else {
            source.to_vec()
        };
        let closers = Closers::of(&masked);
        let mut tokens: Vec<Token> = Vec::new();
        let mut last_escaped = false;
        let mut previous: Option<char> = None;
        let mut carry = false;
        let mut position = 0;
        let mut shortest = usize::MAX;
        while position < source.len() {
            let rest = &source[position..];
            if rest.len() >= shortest {
                break;
            }
            shortest = rest.len();
            if !carry {
                previous = None;
            }
            carry = false;
            if let Some((token, used)) = self.escape(rest) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some((token, used)) = self.tag(rest) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some((token, used)) = self.link(rest) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some(character) = self.reference(rest) {
                match tokens.last_mut() {
                    Some(last) if last.kind == Kind::Text => {
                        last.text.push(character);
                        last.raw.push(character);
                    }
                    _ => {
                        tokens.push(
                            Token::leaf(Kind::Text, character.to_string()).with_raw(&rest[..1]),
                        );
                        last_escaped = false;
                    }
                }
                position += 1;
                continue;
            }
            let first = rest[0];
            if matches!(first, '*' | '_' | '~') {
                let closer = match first {
                    '*' => closers.asterisk,
                    '_' => closers.underscore,
                    _ => closers.tilde,
                };
                if closer <= position as isize {
                    let run = rest.iter().take_while(|&&c| c == first).count();
                    let text: String = rest[..run].iter().collect();
                    match tokens.last_mut() {
                        Some(last)
                            if last.kind == Kind::Text && last_escaped == self.in_raw_block =>
                        {
                            last.text.push_str(&text);
                            last.raw.push_str(&text);
                        }
                        _ => {
                            tokens
                                .push(Token::leaf(Kind::Text, text.clone()).with_raw(&rest[..run]));
                            last_escaped = self.in_raw_block;
                        }
                    }
                    position += run;
                    previous = Some(first);
                    carry = true;
                    continue;
                }
            }
            if let Some((token, used)) = self.emphasis(rest, &masked, position, &closers, previous)
            {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some((token, used)) = self.code_span(rest) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some((token, used)) = self.line_break(rest) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some((token, used)) = self.strike(rest, &masked, position, &closers, previous) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if let Some((token, used)) = self.autolink(rest) {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            if !self.in_link
                && let Some((token, used)) = self.url(rest)
            {
                tokens.push(token.with_raw(&rest[..used]));
                position += used;
                continue;
            }
            let Some(found) = self.rules.text.find_at(rest, 0) else {
                break;
            };
            let raw = &rest[..found.end()];
            let text = if self.in_raw_block {
                raw.iter().collect()
            } else {
                self.decode_references(raw)
            };
            position += raw.len();
            if let Some(&last_character) = raw.last()
                && last_character != '_'
            {
                previous = Some(if last_character > '\u{ffff}' {
                    '\u{e000}'
                } else {
                    last_character
                });
            }
            carry = true;
            match tokens.last_mut() {
                Some(last) if last.kind == Kind::Text => {
                    last.text.push_str(&text);
                    last.raw.extend(raw);
                }
                _ => {
                    tokens.push(Token::leaf(Kind::Text, text).with_raw(raw));
                    last_escaped = self.in_raw_block;
                }
            }
        }
        tokens
    }

    fn mask(&self, source: &[char]) -> Vec<char> {
        let mut spans = Vec::with_capacity(source.len());
        let mut copied = 0;
        while let Some(found) = self.rules.code_or_escape.find_at(source, copied) {
            let (start, end) = (found.start(), found.end());
            spans.extend_from_slice(&source[copied..start]);
            if found.range(2).is_some() {
                spans.extend(std::iter::repeat_n('+', end - start));
            } else if let Some((run_start, run_end)) = found.range(1) {
                let run = run_end - run_start;
                spans.extend_from_slice(&source[start..start + run]);
                spans.extend(
                    source[start + run..end - run]
                        .iter()
                        .map(|&c| if c == '`' { '+' } else { c }),
                );
                spans.extend_from_slice(&source[end - run..end]);
            } else {
                spans.extend_from_slice(&source[start..end]);
            }
            copied = end;
        }
        spans.extend_from_slice(&source[copied..]);
        self.skip_blocks(&spans, source)
    }

    fn skip_blocks(&self, masked: &[char], source: &[char]) -> Vec<char> {
        let mut output = Vec::with_capacity(masked.len());
        let mut copied = 0;
        let mut search = 0;
        while let Some(found) = self.rules.block_skip.find_at(masked, search) {
            let start = found.start();
            let mut end = found.end();
            if masked[start] == '<' {
                let candidate = &source[start..];
                let tag = self
                    .rules
                    .tag
                    .find_at(candidate, 0)
                    .or_else(|| self.rules.autolink.find_at(candidate, 0));
                match tag {
                    None => {
                        search = start + 1;
                        continue;
                    }
                    Some(tag) => end = start + tag.end(),
                }
            }
            output.extend_from_slice(&masked[copied..start]);
            output.push('[');
            output.extend(std::iter::repeat_n('a', (end - start).saturating_sub(2)));
            output.push(']');
            copied = end;
            search = end;
        }
        output.extend_from_slice(&masked[copied..]);
        output
    }

    fn decode_references(&self, raw: &[char]) -> String {
        if self.rules.numeric_reference.find_at(raw, 0).is_none() {
            return raw.iter().collect();
        }
        let mut text = String::new();
        let mut copied = 0;
        while let Some(found) = self
            .rules
            .numeric_reference_or_ampersand
            .find_at(raw, copied)
        {
            text.extend(&raw[copied..found.start()]);
            let digits = found.text(raw, 1).map(|d| (d, 10));
            let hexadecimal = found.text(raw, 2).map(|d| (d, 16));
            match digits.or(hexadecimal) {
                None => text.push_str("&amp;"),
                Some((digits, radix)) => {
                    let digits: String = digits.iter().collect();
                    let code = u32::from_str_radix(&digits, radix).unwrap_or(0);
                    match char::from_u32(code) {
                        _ if code == 38 => text.push_str("&amp;"),
                        Some(character) if code != 0 => text.push(character),
                        _ => text.push('\u{fffd}'),
                    }
                }
            }
            copied = found.end();
        }
        text.extend(&raw[copied..]);
        text
    }

    fn escape(&self, rest: &[char]) -> Option<(Token, usize)> {
        if rest[0] != '\\' {
            return None;
        }
        self.rules.escape.find_at(rest, 0)?;
        Some((Token::leaf(Kind::Escape, rest[1].to_string()), 2))
    }

    fn tag(&mut self, rest: &[char]) -> Option<(Token, usize)> {
        if rest[0] != '<' {
            return None;
        }
        let found = self.rules.tag.find_at(rest, 0)?;
        let raw = &rest[..found.end()];
        if !self.in_link && tag_start(raw, "<a ") {
            self.in_link = true;
        } else if self.in_link && tag_start(raw, "</a>") {
            self.in_link = false;
        }
        if !self.in_raw_block && raw_block_tag(raw, false) {
            self.in_raw_block = true;
        } else if self.in_raw_block && raw_block_tag(raw, true) {
            self.in_raw_block = false;
        }
        Some((Token::leaf(Kind::Html, raw.iter().collect()), raw.len()))
    }

    fn tag_overflows(&self, source: &[char], label: &[char], prefix: usize) -> bool {
        if !label.contains(&'<') {
            return false;
        }
        let mut index = 0;
        while index < label.len() {
            if label[index] == '\\' {
                index += 2;
                continue;
            }
            if label[index] == '`'
                && let Some(code) = self.rules.code_span.find_at(&label[index..], 0)
            {
                index += code.end();
                continue;
            }
            if label[index] == '<' {
                let candidate = &source[prefix + index..];
                let tag = self
                    .rules
                    .tag
                    .find_at(candidate, 0)
                    .or_else(|| self.rules.autolink.find_at(candidate, 0));
                if let Some(tag) = tag {
                    if tag.end() > label.len() - index {
                        return true;
                    }
                    index += tag.end() - 1;
                }
            }
            index += 1;
        }
        false
    }

    fn link(&mut self, rest: &[char]) -> Option<(Token, usize)> {
        if !self.link_paren_possible || !matches!(rest[0], '[' | '!') {
            return None;
        }
        let found = self.rules.link.find_at(rest, 0)?;
        let is_image = rest[0] == '!';
        let label = found.text(rest, 1)?;
        if self.tag_overflows(rest, label, if is_image { 2 } else { 1 }) {
            return None;
        }
        let mut destination = found.text(rest, 2).unwrap_or(&[]);
        let mut end = found.end();
        let trimmed = trim(destination);
        if trimmed.first() == Some(&'<') {
            if trimmed.last() != Some(&'>') {
                return None;
            }
            let kept = without_trailing(&trimmed[..trimmed.len() - 1], '\\');
            if (trimmed.len() - kept).is_multiple_of(2) {
                return None;
            }
        } else {
            let unmatched = unbalanced_parenthesis(destination);
            if unmatched == -2 {
                return None;
            }
            if unmatched > -1 {
                let unmatched = unmatched as usize;
                let cut = (if is_image { 5 } else { 4 }) + label.len() + unmatched;
                destination = &destination[..unmatched];
                end = trim(&rest[..cut.min(end)]).len();
            }
        }
        let kept = without_trailing(&rest[..end - 1], '\\');
        if (end - kept).is_multiple_of(2) {
            return None;
        }
        if destination.first() == Some(&'<') {
            destination = &destination[1..destination.len().saturating_sub(1)];
        }
        let href = unescape_punctuation(destination);
        let text = self.link_label(label);
        let outer_in_link = self.in_link;
        let outer_emitted = self.link_emitted;
        let outer_raw = self.in_raw_block;
        self.in_link = true;
        self.link_emitted = false;
        let tokens = self.inline_tokens(&text);
        let emitted = self.link_emitted;
        self.link_emitted = outer_emitted;
        self.in_link = outer_in_link;
        if !is_image {
            if emitted {
                self.in_raw_block = outer_raw;
                return None;
            }
            self.link_emitted = true;
        }
        let kind = if is_image { Kind::Image } else { Kind::Link };
        Some((
            Token::container(kind, Some(href), text.iter().collect(), tokens),
            end,
        ))
    }

    fn link_label(&self, label: &[char]) -> Vec<char> {
        let mut text = Vec::with_capacity(label.len());
        let mut index = 0;
        while index < label.len() {
            if label[index] == '`'
                && let Some(code) = self.rules.code_span.find_at(&label[index..], 0)
            {
                text.extend_from_slice(&label[index..index + code.end()]);
                index += code.end();
                continue;
            }
            if label[index] == '\\' && matches!(label.get(index + 1), Some('[') | Some(']')) {
                text.push(label[index + 1]);
                index += 2;
                continue;
            }
            text.push(label[index]);
            index += 1;
        }
        text
    }

    fn reference(&self, rest: &[char]) -> Option<char> {
        let first = rest[0];
        if first != '[' && first != '!' {
            return None;
        }
        let found = self
            .rules
            .reference_link
            .find_at(rest, 0)
            .or_else(|| self.rules.short_reference_link.find_at(rest, 0))?;
        let label = found.text(rest, 1)?;
        if self.tag_overflows(rest, label, if first == '!' { 2 } else { 1 }) {
            return None;
        }
        Some(first)
    }

    fn emphasis(
        &mut self,
        rest: &[char],
        masked: &[char],
        position: usize,
        closers: &Closers,
        previous: Option<char>,
    ) -> Option<(Token, usize)> {
        let opener = self.rules.emphasis_opener.find_at(rest, 0)?;
        if (1..=4).all(|group| opener.range(group).is_none()) {
            return None;
        }
        let delimiter = rest[0];
        let same_as_previous = previous == Some(delimiter);
        let mut start = position;
        while start > 0 && masked[start - 1] == delimiter {
            start -= 1;
        }
        let before = start.checked_sub(1).map(|index| masked[index]);
        let before_is_boundary = before.is_some_and(boundary);
        let mut previous = previous;
        if start < position {
            previous = before;
        }
        let previous_is_boundary = if start < position {
            before_is_boundary
        } else {
            previous.is_some_and(boundary)
        };
        if opener.range(4).is_some() && previous.is_some_and(is_letter_or_number) {
            return None;
        }
        let punctuated = opener.range(1).is_some() || opener.range(3).is_some();
        if punctuated && previous.is_some() && !previous_is_boundary {
            return None;
        }
        let opener_length = opener.end() - 1;
        let mut remaining = opener_length as isize;
        let mut skipped = 0isize;
        let run_length = (position - start + opener_length) as isize;
        let flanked_before = before.is_some_and(|c| !is_space(c))
            && (punctuated || (delimiter == '*' && !before_is_boundary));
        let (closer_rule, last_closer) = if delimiter == '*' {
            (&self.rules.asterisk_closer, closers.asterisk)
        } else {
            (&self.rules.underscore_closer, closers.underscore)
        };
        let floor = (position + opener_length) as isize;
        if last_closer < floor {
            return None;
        }
        let tail = &masked[position + opener_length..];
        let reach = (last_closer - floor) as usize;
        let mut search = 0;
        while let Some(found) = closer_rule.find_at(tail, search) {
            if found.start() > reach {
                break;
            }
            search = found.end();
            let Some((run_start, run_end)) = (1..=6).find_map(|group| found.range(group)) else {
                continue;
            };
            let mut width = (run_end - run_start) as isize;
            let wide = width > remaining - opener_length as isize;
            let opens = found.range(3).is_some() || found.range(4).is_some();
            let closes_both = found.range(5).is_some() || found.range(6).is_some();
            if opens {
                remaining += width;
                continue;
            }
            if (closes_both || (flanked_before && wide))
                && run_length % 3 != 0
                && (run_length + width) % 3 == 0
            {
                if same_as_previous && closes_both {
                    break;
                }
                skipped += width;
                continue;
            }
            remaining -= width;
            if remaining > 0 {
                continue;
            }
            width = width.min(width + remaining + skipped);
            let end = (opener_length + found.start() + 1 + width.max(0) as usize).min(rest.len());
            let raw = &rest[..end];
            let (kind, depth) = if (opener_length as isize).min(width) % 2 == 1 {
                (Kind::Em, 1)
            } else {
                (Kind::Strong, 2)
            };
            if raw.len() < 2 * depth {
                return None;
            }
            let inner_source = &raw[depth..raw.len() - depth];
            let inner = self.inline_tokens(inner_source);
            return Some((
                Token::container(kind, None, inner_source.iter().collect(), inner),
                end,
            ));
        }
        None
    }

    fn strike(
        &mut self,
        rest: &[char],
        masked: &[char],
        position: usize,
        closers: &Closers,
        previous: Option<char>,
    ) -> Option<(Token, usize)> {
        if rest[0] != '~' {
            return None;
        }
        let opener = self.rules.strike_opener.find_at(rest, 0)?;
        let proceeds = opener.range(1).is_none()
            || previous.is_none_or(|c| c != '*' && c != '_' && boundary(c));
        if !proceeds {
            return None;
        }
        let opener_length = opener.end() - 1;
        let mut remaining = opener_length as isize;
        let floor = (position + opener_length) as isize;
        if closers.tilde < floor {
            return None;
        }
        let tail = &masked[position + opener_length..];
        let reach = (closers.tilde - floor) as usize;
        let mut search = 0;
        while let Some(found) = self.rules.strike_closer.find_at(tail, search) {
            if found.start() > reach {
                break;
            }
            search = found.end();
            let Some((run_start, run_end)) = (1..=6).find_map(|group| found.range(group)) else {
                continue;
            };
            let mut width = (run_end - run_start) as isize;
            if width != opener_length as isize {
                continue;
            }
            if found.range(3).is_some() || found.range(4).is_some() {
                remaining += width;
                continue;
            }
            remaining -= width;
            if remaining > 0 {
                continue;
            }
            width = width.min(width + remaining);
            let end = (opener_length + found.start() + 1 + width.max(0) as usize).min(rest.len());
            let raw = &rest[..end];
            if raw.len() < 2 * opener_length {
                return None;
            }
            let inner_source = &raw[opener_length..raw.len() - opener_length];
            let inner = self.inline_tokens(inner_source);
            return Some((
                Token::container(Kind::Del, None, inner_source.iter().collect(), inner),
                end,
            ));
        }
        None
    }

    fn code_span(&self, rest: &[char]) -> Option<(Token, usize)> {
        if rest[0] != '`' {
            return None;
        }
        let found = self.rules.code_span.find_at(rest, 0)?;
        let body: Vec<char> = found
            .text(rest, 2)?
            .iter()
            .map(|&c| if c == '\n' { ' ' } else { c })
            .collect();
        let padded = body.first() == Some(&' ') && body.last() == Some(&' ');
        let stripped = if padded && body.iter().any(|&c| c != ' ') {
            &body[1..body.len() - 1]
        } else {
            &body[..]
        };
        Some((
            Token::leaf(Kind::Codespan, stripped.iter().collect()),
            found.end(),
        ))
    }

    fn line_break(&self, rest: &[char]) -> Option<(Token, usize)> {
        if !matches!(rest[0], ' ' | '\\' | '\n') {
            return None;
        }
        let found = self.rules.line_break.find_at(rest, 0)?;
        Some((
            Token::container(Kind::Br, None, String::new(), Vec::new()),
            found.end(),
        ))
    }

    fn autolink(&self, rest: &[char]) -> Option<(Token, usize)> {
        if rest[0] != '<' {
            return None;
        }
        let found = self.rules.autolink.find_at(rest, 0)?;
        let text: String = found.text(rest, 1)?.iter().collect();
        let href = if found.range(2).is_some() {
            format!("mailto:{text}")
        } else {
            text.clone()
        };
        Some((Self::autolinked(text, href), found.end()))
    }

    fn url(&self, rest: &[char]) -> Option<(Token, usize)> {
        let found = self.rules.url.find_at(rest, 0)?;
        let mut matched: &[char] = &rest[..found.end()];
        if found.range(2).is_some() {
            let text: String = matched.iter().collect();
            let href = format!("mailto:{text}");
            return Some((Self::autolinked(text, href), matched.len()));
        }
        loop {
            let backpedaled = self
                .rules
                .backpedal
                .find_at(matched, 0)
                .map_or(&matched[..0], |found| &matched[found.start()..found.end()]);
            if backpedaled.len() == matched.len() {
                break;
            }
            matched = backpedaled;
        }
        let text: String = matched.iter().collect();
        let href = if found
            .text(rest, 1)
            .is_some_and(|c| c.iter().collect::<String>() == "www.")
        {
            format!("http://{text}")
        } else {
            text.clone()
        };
        Some((Self::autolinked(text, href), matched.len()))
    }

    fn autolinked(text: String, href: String) -> Token {
        let mut inner = Token::leaf(Kind::Text, text.clone());
        inner.raw = text.clone();
        Token::container(Kind::Link, Some(href), text, vec![inner])
    }
}
