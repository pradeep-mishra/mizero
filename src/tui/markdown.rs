use crate::nodecompat::push_joining_surrogates;
use std::sync::OnceLock;

use super::inline::characters::{
    is_closing_punctuation, is_final_quote, is_initial_quote, is_letter_or_number,
    is_opening_punctuation, is_space,
};
use super::inline::regex::Regex;
use super::inline::{Kind, Token, lex_inline, lex_table};
use super::look;
use super::renderer::{settle, wrap_words};
use super::scan::Scan;
use super::width::text_width;

#[cfg(test)]
mod tests;

pub fn escape_controls(text: &str) -> String {
    text.replace('\t', "  ")
        .chars()
        .map(|character| match character {
            '\n' => "\n".to_string(),
            '\x00'..='\x1f' | '\x7f' => format!("^{}", (character as u8 ^ 64) as char),
            other => other.to_string(),
        })
        .collect()
}

pub struct Out {
    pub commit: Vec<String>,
    pub live: Vec<String>,
}

#[derive(Clone)]
struct State {
    started: bool,
    marked: bool,
    kind: &'static str,
    gap: bool,
    fence: bool,
    scan: Scan,
    orphans: Vec<String>,
}

struct Patterns {
    heading: Regex,
    item: Regex,
    delimiter: Regex,
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| Patterns {
        heading: Regex::new(r"^#{1,6}\s+(.*)$"),
        item: Regex::new(r"^(\s*)([-*+]|\d+[.)])\s+(.*)$"),
        delimiter: Regex::new(r"^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$"),
    })
}

fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

fn inline(tokens: &[Token]) -> String {
    tokens
        .iter()
        .map(|token| match token.kind {
            Kind::Strong => look::bold(&inline(&token.tokens)),
            Kind::Em => look::italic(&inline(&token.tokens)),
            Kind::Codespan => look::code(&token.text),
            Kind::Link => {
                let href = token.href.as_deref().unwrap_or("");
                let suffix = if token.text == href {
                    String::new()
                } else {
                    look::dim(&format!(" ({href})"))
                };
                look::link(&inline(&token.tokens)) + &suffix
            }
            Kind::Del => inline(&token.tokens),
            Kind::Br => " ".to_string(),
            _ => token.text.clone(),
        })
        .collect()
}

fn leaves(tokens: &[Token], after: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        let following = tokens.get(index + 1).map_or(after, |next| &next.raw);
        match token.kind {
            Kind::Text => found.push((token.text.clone(), following.to_string())),
            Kind::Em | Kind::Strong | Kind::Del | Kind::Link | Kind::Image => {
                found.extend(leaves(&token.tokens, following))
            }
            _ => {}
        }
    }
    found
}

fn unit(character: char) -> char {
    if character > '\u{ffff}' {
        '\u{e000}'
    } else {
        character
    }
}

fn opens_word(next: &[char]) -> bool {
    let skipped = next
        .iter()
        .take_while(|&&c| {
            is_opening_punctuation(c) || is_initial_quote(c) || matches!(c, '"' | '\'' | '`')
        })
        .count();
    next.get(skipped).is_some_and(|&c| is_letter_or_number(c))
}

fn opens_run(next: &[char], before: Option<char>) -> bool {
    next.first().is_some_and(|&c| {
        !(is_space(c)
            || is_closing_punctuation(c)
            || is_final_quote(c)
            || matches!(c, '"' | '\'' | '`' | '/' | '*'))
    }) && before.is_none_or(|c| {
        is_space(c) || is_opening_punctuation(c) || is_initial_quote(c) || matches!(c, '"' | '\'')
    })
}

fn openers(tokens: &[Token], carried: bool) -> Vec<String> {
    let mut found = Vec::new();
    for (text, after) in leaves(tokens, "") {
        let characters: Vec<char> = text.chars().collect();
        let mut index = 0;
        while index < characters.len() {
            let mark = characters[index];
            if mark != '*' && mark != '`' {
                index += 1;
                continue;
            }
            let length = characters[index..]
                .iter()
                .take_while(|&&c| c == mark)
                .count();
            let run: String = std::iter::repeat_n(mark, length).collect();
            let next: Vec<char> = characters[index + length..]
                .iter()
                .copied()
                .chain(after.chars())
                .collect();
            let before = index.checked_sub(1).map(|at| unit(characters[at]));
            index += length;
            let ascii = |c: char| c.is_ascii_alphanumeric();
            if mark == '`'
                || (carried
                    && before.is_none()
                    && next.first().is_some_and(|c| "*`\u{2e3a}".contains(*c)))
            {
                found.push(run);
            } else if run == "*"
                && before.is_some_and(ascii)
                && next.first().is_some_and(|&c| ascii(c))
            {
            } else if opens_word(&next) || (length > 1 && opens_run(&next, before)) {
                found.push(run);
            }
        }
    }
    found
}

fn markers(shown: &str) -> isize {
    shown.chars().filter(|&c| c == '*' || c == '`').count() as isize + 1
}

fn visible_after_cleanup(shown: &str) -> Vec<char> {
    let characters: Vec<char> = shown.chars().collect();
    let mut kept = Vec::new();
    let mut index = 0;
    while index < characters.len() {
        let rest = &characters[index..];
        if rest[0] == '\x1b' && rest.get(1) == Some(&'[') {
            let digits = rest[2..]
                .iter()
                .take_while(|&&c| c.is_ascii_digit() || c == ';')
                .count();
            if rest.get(2 + digits) == Some(&'m') {
                index += 3 + digits;
                continue;
            }
        }
        if rest[0] == ' ' && rest.get(1) == Some(&'(') {
            let after: String = rest[2..].iter().take(8).collect();
            let scheme = ["https://", "http://", "mailto:"]
                .iter()
                .find(|scheme| after.starts_with(**scheme));
            if let Some(scheme) = scheme {
                let body = rest[2 + scheme.len()..]
                    .iter()
                    .take_while(|&&c| !is_space(c) && c != ')')
                    .count();
                if rest.get(2 + scheme.len() + body) == Some(&')') {
                    index += 3 + scheme.len() + body;
                    continue;
                }
            }
        }
        if !is_space(rest[0]) {
            kept.push(rest[0]);
        }
        index += 1;
    }
    kept
}

fn kept(shown: &str, line: &[char], closing: bool) -> bool {
    let visible = visible_after_cleanup(shown);
    let mut at = 0;
    (closing || !visible.is_empty())
        && visible.iter().all(|character| {
            match line[at.min(line.len())..]
                .iter()
                .position(|c| c == character)
            {
                Some(found) => {
                    at += found + 1;
                    true
                }
                None => false,
            }
        })
}

fn count(text: &str, mark: char) -> usize {
    text.chars().filter(|&c| c == mark).count()
}

struct Styled {
    text: String,
    closed: Vec<String>,
}

fn styled(text: &str, orphans: &[String]) -> Styled {
    let line: Vec<char> = text.chars().filter(|&c| !is_space(c)).collect();
    let line_text: String = line.iter().collect();
    let carries: Vec<&[String]> = if orphans.is_empty() {
        vec![&[]]
    } else {
        vec![orphans, &[]]
    };
    for carried in carries {
        let out = attempt(text, carried);
        let joined = carried.concat();
        let closing = !line.is_empty()
            && line.iter().all(|&c| c == '*' || c == '`')
            && ['*', '`']
                .iter()
                .all(|&mark| count(&joined, mark) >= count(&line_text, mark));
        if kept(&out.text, &line, closing) {
            return out;
        }
    }
    Styled {
        text: inline(&lex_inline(trim(text))),
        closed: Vec::new(),
    }
}

fn close(run: &str) -> String {
    if run.starts_with('`') {
        format!("\x01{run}")
    } else {
        run.to_string()
    }
}

fn attempt(text: &str, orphans: &[String]) -> Styled {
    let mut joins: isize = if orphans.is_empty() { 0 } else { 1 };
    let mut source = [orphans.concat(), trim(text).to_string()]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\u{2e3a}");
    let tokens = lex_inline(&source);
    let mut shown = inline(&tokens);
    let found = openers(&tokens, !orphans.is_empty());
    let code = found
        .iter()
        .position(|run| run.starts_with('`'))
        .map_or(found.len(), |at| at + 1);
    let mut tries: Vec<String> = found[code.saturating_sub(3)..code].to_vec();
    tries.reverse();
    let whole = inline(&lex_inline(
        &(source.clone() + &tries.iter().map(|run| close(run)).collect::<String>()),
    ));
    let tried_length: isize = tries.iter().map(|run| run.len() as isize).sum();
    let mut closed: Vec<String> = if markers(&whole) == markers(&shown) - tried_length {
        shown = whole;
        tries
    } else {
        let mut kept_runs = Vec::new();
        for run in tries {
            let tried = source.clone() + &close(&run);
            let result = inline(&lex_inline(&tried));
            if markers(&result) >= markers(&shown) {
                continue;
            }
            source = tried;
            shown = result;
            kept_runs.push(run);
        }
        kept_runs
    };
    let text = shown
        .chars()
        .filter_map(|mark| match mark {
            '\x01' => None,
            '\u{2e3a}' => {
                joins -= 1;
                (joins < 0).then_some(mark)
            }
            other => Some(other),
        })
        .collect();
    closed.reverse();
    Styled { text, closed }
}

fn wrap_to(text: &str, width: isize) -> Vec<String> {
    wrap_words(text, width.max(1) as usize, false)
}

fn render(source: &str, state: &State, width: usize) -> (Vec<String>, State) {
    let line = escape_controls(source.strip_suffix('\r').unwrap_or(source));
    let mut next = state.clone();
    let mut rows: Vec<String> = Vec::new();
    let mut kind = state.kind;
    let columns = width as isize;
    let mut body = |lead: &str, hang: &str, parts: Vec<String>| {
        for (index, part) in parts.into_iter().enumerate() {
            rows.push(format!("{}{part}", if index > 0 { hang } else { lead }));
        }
    };
    let content = line.trim_start_matches(is_space);
    if content.starts_with("```") {
        next.fence = !state.fence;
        next.scan = Scan::new(content.trim_start_matches('`'));
        next.orphans = Vec::new();
    } else if state.fence {
        kind = "fence";
        let indent = &line[..line.len() - content.len()];
        let indent_width = indent.chars().count() as isize;
        let scanned = next.scan.line(&line);
        let parts = wrap_to(&scanned[indent.len()..], columns - 4 - indent_width);
        let gutter = format!("  {}", look::gutter());
        let parts = if parts.is_empty() {
            vec![indent.to_string()]
        } else {
            let mut shown = vec![format!("{indent}{}", parts[0])];
            shown.extend(parts[1..].iter().cloned());
            shown
        };
        body(&gutter, &gutter, settle(&parts));
    } else if trim(&line).is_empty() {
        next.gap = state.started;
        next.orphans = Vec::new();
    } else {
        let characters: Vec<char> = line.chars().collect();
        let heading = patterns().heading.find_at(&characters, 0);
        let item = patterns().item.find_at(&characters, 0);
        next.orphans = Vec::new();
        if let Some(heading) = heading {
            kind = "heading";
            let out = styled(
                &heading
                    .text(&characters, 1)
                    .unwrap()
                    .iter()
                    .collect::<String>(),
                &[],
            );
            body("  ", "  ", wrap_to(&look::heading(&out.text), columns - 2));
        } else if let Some(item) = item {
            kind = "list";
            let marker: String = item.text(&characters, 2).unwrap().iter().collect();
            let depth = item.text(&characters, 1).unwrap().len() / 2;
            let bullet = if marker.chars().any(|c| c.is_ascii_digit()) {
                format!(
                    "{} ",
                    marker
                        .strip_suffix(')')
                        .map_or(marker.clone(), |m| format!("{m}."))
                )
            } else if depth > 0 {
                look::NESTED.to_string()
            } else {
                look::BULLET.to_string()
            };
            let lead = format!("  {}{bullet}", "  ".repeat(depth));
            let out = styled(
                &item
                    .text(&characters, 3)
                    .unwrap()
                    .iter()
                    .collect::<String>(),
                &[],
            );
            next.orphans = out.closed;
            let lead_width = lead.chars().count();
            body(
                &lead,
                &" ".repeat(lead_width),
                wrap_to(&out.text, columns - lead_width as isize),
            );
        } else {
            kind = "paragraph";
            let out = styled(&line, &state.orphans);
            next.orphans = out.closed;
            body("  ", "  ", wrap_to(&out.text, columns - 2));
        }
    }
    place(rows, kind, state, next)
}

fn place(
    mut rows: Vec<String>,
    kind: &'static str,
    state: &State,
    mut next: State,
) -> (Vec<String>, State) {
    if !rows.is_empty() {
        if state.started && (state.gap || kind != state.kind) {
            rows.insert(0, String::new());
        }
        if !state.marked {
            if let Some(first) = rows.iter().position(|row| !row.is_empty()) {
                rows[first] = format!("{}{}", look::ASSISTANT, &rows[first][2..]);
            }
            next.marked = true;
        }
        next.started = true;
        next.kind = kind;
        next.gap = false;
    }
    (rows, next)
}

fn is_pipe(line: &str) -> bool {
    line.trim_start_matches(is_space).starts_with('|')
}

fn is_delimiter(line: &str) -> bool {
    let characters: Vec<char> = line.chars().collect();
    line.contains('-') && patterns().delimiter.find_at(&characters, 0).is_some()
}

fn layout_table(sources: &[String], width: usize) -> Option<Vec<String>> {
    if sources.len() < 2 || !is_delimiter(&sources[1]) {
        return None;
    }
    let joined: Vec<String> = sources
        .iter()
        .map(|line| escape_controls(line.strip_suffix('\r').unwrap_or(line)))
        .collect();
    let table = lex_table(&joined.join("\n"))?;
    let columns = table.header.len();
    let mut grid: Vec<Vec<String>> = vec![
        table
            .header
            .iter()
            .map(|cell| look::bold(&inline(cell)))
            .collect(),
    ];
    for row in &table.rows {
        grid.push(
            (0..columns)
                .map(|c| row.get(c).map_or(String::new(), |cell| inline(cell)))
                .collect(),
        );
    }
    let floor: Vec<usize> = (0..columns)
        .map(|c| {
            grid.iter()
                .flat_map(|row| row[c].split(' ').map(text_width))
                .max()
                .unwrap_or(0)
                .max(1)
        })
        .collect();
    let mut sizes: Vec<usize> = (0..columns)
        .map(|c| {
            grid.iter()
                .map(|row| text_width(&row[c]))
                .max()
                .unwrap_or(0)
                .max(1)
        })
        .collect();
    let room = width as isize - 2 - 3 * columns as isize - 1;
    while sizes.iter().sum::<usize>() as isize > room {
        let mut pool: Vec<usize> = (0..columns).filter(|&c| sizes[c] > floor[c]).collect();
        if pool.is_empty() {
            pool = (0..columns).filter(|&c| sizes[c] > 1).collect();
        }
        let Some(best) = pool
            .into_iter()
            .reduce(|best, c| if sizes[c] > sizes[best] { c } else { best })
        else {
            break;
        };
        sizes[best] -= 1;
    }
    let border = look::table_border;
    let edge = |left: &str, middle: &str, right: &str| {
        let spans: Vec<String> = sizes
            .iter()
            .map(|size| look::TABLE_LINE.repeat(size + 2))
            .collect();
        format!(
            "  {}",
            border(&format!("{left}{}{right}", spans.join(middle)))
        )
    };
    let lines = |cells: &[Vec<String>], center: bool| -> Vec<String> {
        let height = cells.iter().map(Vec::len).max().unwrap_or(0);
        (0..height)
            .map(|k| {
                let parts: Vec<String> = cells
                    .iter()
                    .enumerate()
                    .map(|(c, cell)| {
                        let text = cell.get(k).map_or("", String::as_str);
                        let pad = sizes[c] as isize - text_width(text) as isize;
                        let left = if center { pad.div_euclid(2) } else { 0 };
                        format!(
                            "{}{text}{}",
                            " ".repeat((left + 1).max(0) as usize),
                            " ".repeat((pad - left + 1).max(0) as usize)
                        )
                    })
                    .collect();
                format!(
                    "  {}{}{}",
                    border(look::TABLE_BAR),
                    parts.join(&border(look::TABLE_BAR)),
                    border(look::TABLE_BAR)
                )
            })
            .collect()
    };
    let wrapped: Vec<Vec<Vec<String>>> = grid
        .iter()
        .map(|row| {
            row.iter()
                .enumerate()
                .map(|(c, text)| {
                    if text.is_empty() {
                        vec![String::new()]
                    } else {
                        settle(&wrap_words(text, sizes[c], false))
                    }
                })
                .collect()
        })
        .collect();
    let mut rows = vec![edge(look::TABLE_TL, look::TABLE_TM, look::TABLE_TR)];
    rows.extend(lines(&wrapped[0], true));
    for row in &wrapped[1..] {
        rows.push(edge(look::TABLE_ML, look::TABLE_MM, look::TABLE_MR));
        rows.extend(lines(row, false));
    }
    rows.push(edge(look::TABLE_BL, look::TABLE_BM, look::TABLE_BR));
    Some(rows)
}

pub struct Markdown {
    state: State,
    rest: String,
    pending: Option<String>,
    last: usize,
    table: Vec<String>,
}

impl Markdown {
    pub fn new() -> Markdown {
        Markdown {
            state: State {
                started: false,
                marked: false,
                kind: "",
                gap: false,
                fence: false,
                scan: Scan::new(""),
                orphans: Vec::new(),
            },
            rest: String::new(),
            pending: None,
            last: 80,
            table: Vec::new(),
        }
    }

    fn thread(lines: &[String], from: &State, width: usize) -> (Vec<String>, State) {
        let mut at = from.clone();
        let mut rows = Vec::new();
        for line in lines {
            let (shown, next) = render(line, &at, width);
            at = next;
            rows.extend(shown);
        }
        (rows, at)
    }

    fn table_out(sources: &[String], from: &State, width: usize) -> (Vec<String>, State) {
        match layout_table(sources, width) {
            None => Self::thread(sources, from, width),
            Some(laid) => place(laid, "table", from, from.clone()),
        }
    }

    fn flush(&mut self, width: usize) -> Vec<String> {
        if self.table.is_empty() {
            return Vec::new();
        }
        let (rows, state) = Self::table_out(&self.table, &self.state, width);
        self.state = state;
        self.table.clear();
        rows
    }

    fn take(&mut self, lines: Vec<String>, width: usize) -> Vec<String> {
        let mut commit = Vec::new();
        for line in lines {
            if is_pipe(&line) && !self.state.fence {
                self.table.push(line);
                continue;
            }
            commit.extend(self.flush(width));
            let (rows, state) = Self::thread(&[line], &self.state, width);
            self.state = state;
            commit.extend(rows);
        }
        commit
    }

    fn piece(&self) -> Option<&str> {
        self.pending
            .as_deref()
            .or((!self.rest.is_empty()).then_some(self.rest.as_str()))
    }

    fn live(&self, width: usize) -> Vec<String> {
        let piece = self.piece();
        let mut sources = self.table.clone();
        if let Some(piece) = piece
            && is_pipe(piece)
            && !self.state.fence
        {
            sources.push(piece.to_string());
        }
        if !sources.is_empty() {
            return Self::table_out(&sources, &self.state, width).0;
        }
        piece.map_or(Vec::new(), |piece| render(piece, &self.state, width).0)
    }

    pub fn push(&mut self, delta: &str, width: usize) -> Out {
        self.last = width;
        let mut joined = std::mem::take(&mut self.rest);
        push_joining_surrogates(&mut joined, delta);
        let mut parts: Vec<String> = joined.split('\n').map(str::to_string).collect();
        self.rest = parts.pop().unwrap_or_default();
        let mut lines: Vec<String> = self.pending.take().into_iter().chain(parts).collect();
        if self.rest.is_empty() {
            self.pending = lines.pop();
        }
        let mut commit = self.take(lines, width);
        let flushes = self
            .piece()
            .is_some_and(|piece| !trim(piece).is_empty() && !is_pipe(piece));
        if !self.table.is_empty() && flushes {
            commit.extend(self.flush(width));
        }
        Out {
            commit,
            live: self.live(width),
        }
    }

    pub fn end(&mut self) -> Out {
        let mut lines: Vec<String> = self.pending.take().into_iter().collect();
        if !self.rest.is_empty() {
            lines.push(std::mem::take(&mut self.rest));
        }
        let mut commit = self.take(lines, self.last);
        commit.extend(self.flush(self.last));
        Out {
            commit,
            live: Vec::new(),
        }
    }
}
