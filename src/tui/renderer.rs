use super::width::text_width;
use crate::nodecompat::{LONE_LENGTH, replace_lone_surrogates, starts_with_lone_surrogate};
use std::io::Write;

#[cfg(test)]
mod tests;

pub fn wrap(line: &str, cols: usize) -> Vec<String> {
    let mut rows = Vec::new();
    let mut current = String::new();
    let mut width = 0;
    let mut at = 0;
    while let Some(character) = line[at..].chars().next() {
        if let Some(sequence) = line[at..].strip_prefix("\x1b[") {
            let left =
                sequence.trim_start_matches(|next: char| next.is_ascii_digit() || next == ';');
            if left.starts_with('m') {
                let end = line.len() - left.len() + 1;
                current.push_str(&line[at..end]);
                at = end;
                continue;
            }
        }
        let length = if starts_with_lone_surrogate(&line[at..]) {
            LONE_LENGTH
        } else {
            character.len_utf8()
        };
        let piece = &line[at..at + length];
        at += length;
        let character_width = text_width(piece);
        if width + character_width > cols {
            rows.push(std::mem::take(&mut current));
            width = 0;
        }
        current.push_str(piece);
        width += character_width;
    }
    rows.push(current);
    rows
}

fn slot_of_open(code: &str) -> Option<&'static str> {
    if code.starts_with("38;5;") {
        return Some("color");
    }
    match code.parse::<u32>().ok()? {
        1 | 2 => Some("weight"),
        3 => Some("italic"),
        4 => Some("underline"),
        30..=37 | 90..=97 => Some("color"),
        40..=47 | 100..=107 => Some("background"),
        _ => None,
    }
}

fn slot_of_close(code: &str) -> Option<&'static str> {
    match code {
        "22" => Some("weight"),
        "23" => Some("italic"),
        "24" => Some("underline"),
        "39" => Some("color"),
        "49" => Some("background"),
        _ => None,
    }
}

fn closer(slot: &str) -> u32 {
    match slot {
        "weight" => 22,
        "italic" => 23,
        "underline" => 24,
        "color" => 39,
        _ => 49,
    }
}

fn style_codes(row: &str) -> Vec<&str> {
    let mut codes = Vec::new();
    for (start, _) in row.match_indices("\x1b[") {
        let rest = &row[start + 2..];
        let digits = rest.len()
            - rest
                .trim_start_matches(|next: char| next.is_ascii_digit())
                .len();
        if digits == 0 {
            continue;
        }
        let mut end = digits;
        if let Some(after) = rest[digits..].strip_prefix(";5;") {
            let more = after.len()
                - after
                    .trim_start_matches(|next: char| next.is_ascii_digit())
                    .len();
            if more > 0 {
                end = digits + 3 + more;
            }
        }
        if rest[end..].starts_with('m') {
            codes.push(&rest[..end]);
        }
    }
    codes
}

pub fn settle(rows: &[String]) -> Vec<String> {
    let mut open: Vec<(&'static str, Vec<String>)> = Vec::new();
    rows.iter()
        .map(|row| {
            let prefix: String = open
                .iter()
                .flat_map(|(_, codes)| codes.iter().map(String::as_str))
                .collect();
            for code in style_codes(row) {
                if let Some(slot) = slot_of_open(code) {
                    let sequence = format!("\x1b[{code}m");
                    match open.iter_mut().find(|(name, _)| *name == slot) {
                        Some((_, codes)) if slot == "weight" => codes.push(sequence),
                        Some((_, codes)) => *codes = vec![sequence],
                        None => open.push((slot, vec![sequence])),
                    }
                } else if let Some(slot) = slot_of_close(code) {
                    open.retain(|(name, _)| *name != slot);
                }
            }
            let closing: String = open
                .iter()
                .map(|(slot, _)| format!("\x1b[{}m", closer(slot)))
                .collect();
            format!("{prefix}{row}{closing}")
        })
        .collect()
}

pub fn wrap_words(text: &str, width: usize, keep_paths: bool) -> Vec<String> {
    let mut rows = Vec::new();
    let mut line = String::new();
    let mut used = 0;
    let mut carried = String::new();
    let mut spaces = 1;
    for piece in text.split(' ') {
        if piece.is_empty() {
            spaces += 1;
            continue;
        }
        if text_width(piece) == 0 {
            carried.push_str(piece);
            continue;
        }
        let word = std::mem::take(&mut carried) + piece;
        let size = text_width(&word);
        let gap = if used > 0 { spaces } else { 0 };
        spaces = 1;
        if size > width {
            if used > 0 {
                rows.push(std::mem::take(&mut line));
            }
            if keep_paths && word.contains('/') {
                rows.push(word);
                line.clear();
                used = 0;
                continue;
            }
            let mut parts = wrap(&word, width);
            line = parts.pop().unwrap_or_default();
            rows.extend(parts);
            used = text_width(&line);
            continue;
        }
        if used > 0 && used + gap + size > width {
            rows.push(std::mem::take(&mut line));
            used = 0;
        }
        if used > 0 {
            line.push_str(&" ".repeat(gap));
            used += gap;
        }
        line.push_str(&word);
        used += size;
    }
    if used > 0 {
        rows.push(line + &carried);
    }
    rows
}

pub struct Cursor {
    pub row: usize,
    pub col: usize,
    pub hidden: bool,
}

pub struct Renderer<W: Write, S: Fn() -> (u16, u16)> {
    out: W,
    size: S,
    live: Vec<String>,
    cursor: Option<Cursor>,
    rows: Vec<String>,
    pos: usize,
    col: Option<usize>,
    width: usize,
    above: Vec<String>,
    body: String,
    painted_at_stale_width: bool,
    hidden_now: bool,
}

impl<W: Write, S: Fn() -> (u16, u16)> Renderer<W, S> {
    pub fn new(out: W, size: S) -> Self {
        let width = size().0 as usize;
        Renderer {
            out,
            size,
            live: Vec::new(),
            cursor: None,
            rows: Vec::new(),
            pos: 0,
            col: None,
            width,
            above: Vec::new(),
            body: String::new(),
            painted_at_stale_width: false,
            hidden_now: false,
        }
    }

    fn columns(&self) -> usize {
        (self.size)().0 as usize
    }

    fn screen_rows(&self) -> usize {
        (self.size)().1 as usize
    }

    fn flush(&mut self) {
        let hidden = self.cursor.as_ref().is_some_and(|cursor| cursor.hidden);
        if !self.body.is_empty() || hidden != self.hidden_now {
            self.hidden_now = hidden;
            let show = if hidden { "" } else { "\x1b[?25h" };
            let frame = format!("\x1b[?2026h\x1b[?25l{}{show}\x1b[?2026l", self.body);
            let frame = replace_lone_surrogates(&frame);
            let _ = self.out.write_all(frame.as_bytes());
            let _ = self.out.flush();
            self.painted_at_stale_width = self.columns() != self.width;
        }
        self.body.clear();
    }

    fn go(&mut self, row: usize) {
        if row > self.pos {
            self.body += &format!("\x1b[{}B", row - self.pos);
        } else if row < self.pos {
            self.body += &format!("\x1b[{}A", self.pos - row);
        }
        self.pos = row;
    }

    fn put(&mut self, row: usize, text: &str) {
        self.go(row);
        self.body += "\r\x1b[2K";
        self.body += text;
        self.col = None;
    }

    fn erase(&mut self) {
        if self.rows.is_empty() {
            return;
        }
        self.go(0);
        self.body += "\r\x1b[J";
        self.rows.clear();
        self.col = None;
    }

    fn high(&self, list: &[String]) -> usize {
        let columns = self.columns();
        list.iter().map(|row| wrap(row, columns).len()).sum()
    }

    fn rewrap(&mut self) {
        let columns = self.columns();
        let screen_rows = self.screen_rows();
        if columns == self.width && self.rows.len() <= screen_rows {
            return;
        }
        let before = self.high(&self.rows[..self.pos.min(self.rows.len())]);
        let in_row = self.col.unwrap_or(0) / columns;
        self.width = columns;
        if self.rows.is_empty() {
            return;
        }
        let wanted = if self.painted_at_stale_width {
            self.pos
        } else {
            before + in_row
        };
        self.pos = wanted.min(screen_rows.saturating_sub(1));
        self.erase();
    }

    fn cursor_spot(&self, wrapped: &[Vec<String>], next: &[String]) -> (usize, usize) {
        let last = next.len() - 1;
        let edge = self.width.saturating_sub(1);
        let Some(cursor) = &self.cursor else {
            return (last, edge.min(text_width(&next[last])));
        };
        let count = |pieces: &[Vec<String>]| pieces.iter().map(Vec::len).sum::<usize>();
        let dropped = count(wrapped).saturating_sub(next.len());
        let empty = vec![String::new()];
        let line_rows = wrapped.get(cursor.row).unwrap_or(&empty);
        let mut start = 0;
        let mut index = 0;
        while index < line_rows.len() - 1 && cursor.col >= start + text_width(&line_rows[index]) {
            start += text_width(&line_rows[index]);
            index += 1;
        }
        let row =
            (count(&wrapped[..cursor.row.min(wrapped.len())]) + index).saturating_sub(dropped);
        (last.min(row), edge.min(cursor.col - start))
    }

    fn paint(&mut self, committed: &[String]) {
        let wrapped: Vec<Vec<String>> = self
            .live
            .iter()
            .map(|line| wrap(line, self.width))
            .collect();
        let settled = settle(&wrapped.concat());
        let tail = settled[settled.len().saturating_sub(self.screen_rows())..].to_vec();
        let next = [committed, &tail].concat();
        let rows_count = self.rows.len();
        let mut head = 0;
        while head < rows_count && head < next.len() && self.rows[head] == next[head] {
            head += 1;
        }
        let mut same = 0;
        while same < rows_count - head
            && same < next.len() - head
            && self.rows[rows_count - 1 - same] == next[next.len() - 1 - same]
        {
            same += 1;
        }
        let screen_rows = self.screen_rows();
        if next.len() != rows_count
            && same > 0
            && next.len() <= screen_rows
            && rows_count <= screen_rows
        {
            if next.len() > rows_count {
                let delta = next.len() - rows_count;
                let at = rows_count - same;
                self.go(rows_count - 1);
                self.body += &"\r\n".repeat(delta);
                self.pos += delta;
                self.go(at);
                self.body += &format!("\x1b[{delta}L");
                self.rows.splice(at..at, vec![String::new(); delta]);
            } else {
                let delta = rows_count - next.len();
                let at = next.len() - same;
                self.go(at);
                self.body += &format!("\x1b[{delta}M");
                self.rows.drain(at..at + delta);
            }
            self.col = None;
        }
        if self.rows.len() == next.len() {
            for (index, row) in next.iter().enumerate() {
                if *row != self.rows[index] {
                    self.put(index, row);
                }
            }
        } else {
            if head > 0 && head == self.rows.len() {
                self.go(head - 1);
                self.body += "\r\n";
            } else {
                self.go(head);
                self.body += "\r\x1b[J";
            }
            self.body += &next[head..].join("\r\n");
            self.pos = head.max(next.len().saturating_sub(1));
            self.col = None;
        }
        if !tail.is_empty() {
            let (row, column) = self.cursor_spot(&wrapped, &tail);
            self.go(committed.len() + row);
            if Some(column) != self.col {
                self.body += &format!("\x1b[{}G", column + 1);
            }
            self.col = Some(column);
        } else if !committed.is_empty() {
            self.go(committed.len() - 1);
            self.body += "\r\n";
            self.pos = committed.len();
            self.col = Some(0);
        }
        self.rows = tail;
        self.pos -= committed.len();
    }

    pub fn set_live(&mut self, lines: &[String], at: Option<Cursor>) {
        self.live = lines.to_vec();
        self.cursor = at;
        self.rewrap();
        self.paint(&[]);
        self.flush();
    }

    pub fn shown(&self) -> usize {
        let screen_rows = self.screen_rows();
        let recent = &self.above[self.above.len().saturating_sub(screen_rows)..];
        self.high(recent)
            .min(screen_rows.saturating_sub(self.high(&self.rows)))
    }

    pub fn commit(&mut self, lines: &[String], live: &[String], at: Option<Cursor>) {
        self.live = live.to_vec();
        self.cursor = at;
        self.rewrap();
        let wrapped: Vec<String> = lines
            .iter()
            .flat_map(|line| wrap(line, self.width))
            .collect();
        let done = settle(&wrapped);
        self.above.extend(done.iter().cloned());
        let excess = self.above.len().saturating_sub(500);
        self.above.drain(..excess);
        self.paint(&done);
        self.flush();
    }

    pub fn clear(&mut self) {
        self.rewrap();
        self.erase();
        self.flush();
        self.live.clear();
        self.cursor = None;
    }
}
