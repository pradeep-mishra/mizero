use super::look;
use super::markdown::escape_controls;
use super::width::{graphemes, text_width};

#[cfg(test)]
mod tests;

pub struct View {
    pub rows: Vec<String>,
    pub row: usize,
    pub col: usize,
}

struct Row {
    text: String,
    from: usize,
    to: usize,
    last: bool,
    graphemes: Vec<String>,
}

pub struct Input {
    text: String,
    cursor: usize,
    draft: String,
    history_index: Option<usize>,
    history: Vec<String>,
    wanted_column: Option<usize>,
    anchor: Option<usize>,
}

fn split(text: &str) -> Vec<String> {
    graphemes(text).into_iter().map(str::to_string).collect()
}

fn joined_width(parts: &[String]) -> usize {
    text_width(&escape_controls(&parts.concat()))
}

impl Input {
    pub fn new() -> Self {
        Input {
            text: String::new(),
            cursor: 0,
            draft: String::new(),
            history_index: None,
            history: Vec::new(),
            wanted_column: None,
            anchor: None,
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    fn range(&self) -> Option<(usize, usize)> {
        let anchor = self.anchor.filter(|anchor| *anchor != self.cursor)?;
        Some((anchor.min(self.cursor), anchor.max(self.cursor)))
    }

    fn remove_selection(&mut self) -> bool {
        let selected = self.range();
        self.anchor = None;
        let Some((start, end)) = selected else {
            return false;
        };
        self.wanted_column = None;
        let mut parts = split(&self.text);
        parts.drain(start.min(parts.len())..end.min(parts.len()));
        self.text = parts.concat();
        self.cursor = start;
        true
    }

    fn layout(&self, width: usize) -> Vec<Row> {
        let mut rows: Vec<Row> = Vec::new();
        let selected = self.range();
        let total = graphemes(&self.text).len();
        let mut base = 0;
        let columns = width.saturating_sub(2).max(1);
        for (index, line) in self.text.split('\n').enumerate() {
            let mut parts: Vec<Vec<String>> = vec![Vec::new()];
            let mut used = vec![0];
            for grapheme in graphemes(line) {
                let escaped = escape_controls(grapheme);
                let size = text_width(&escaped).max(
                    escaped
                        .chars()
                        .map(|point| text_width(point.encode_utf8(&mut [0; 4])))
                        .sum(),
                );
                if used[used.len() - 1] + size > columns && !parts[parts.len() - 1].is_empty() {
                    parts.push(Vec::new());
                    used.push(0);
                }
                let last = parts.len() - 1;
                parts[last].push(grapheme.to_string());
                used[last] += size;
            }
            let mut from = 0;
            let count = parts.len();
            for (part, pieces) in parts.into_iter().enumerate() {
                let first = base + from;
                let shown: String = pieces
                    .iter()
                    .enumerate()
                    .map(|(offset, grapheme)| {
                        let escaped = escape_controls(grapheme);
                        match selected {
                            Some((start, end)) if (start..end).contains(&(first + offset)) => {
                                look::reverse(&escaped)
                            }
                            _ => escaped,
                        }
                    })
                    .collect();
                let to = first + pieces.len();
                let last = part == count - 1;
                let newline = match selected {
                    Some((start, end))
                        if last
                            && (start..end).contains(&to)
                            && to < total
                            && used[part] < columns =>
                    {
                        look::reverse(" ")
                    }
                    _ => String::new(),
                };
                let lead = if index > 0 || part > 0 {
                    "  "
                } else {
                    look::PROMPT
                };
                rows.push(Row {
                    text: format!("{lead}{shown}{newline}"),
                    from: first,
                    to,
                    last,
                    graphemes: pieces,
                });
                from = to - base;
            }
            base += from + 1;
        }
        let end = rows.len() - 1;
        if text_width(&rows[end].text) >= width {
            rows[end].last = false;
            let at = rows[end].to;
            rows.push(Row {
                text: "  ".to_string(),
                from: at,
                to: at,
                last: true,
                graphemes: Vec::new(),
            });
        }
        rows
    }

    fn locate(&self, rows: &[Row]) -> (usize, usize) {
        let row = rows
            .iter()
            .position(|entry| self.cursor < entry.to || (self.cursor == entry.to && entry.last))
            .unwrap_or(0);
        let entry = &rows[row];
        let count = self
            .cursor
            .saturating_sub(entry.from)
            .min(entry.graphemes.len());
        (row, 2 + joined_width(&entry.graphemes[..count]))
    }

    fn vertical(&mut self, columns: usize, upward: bool, extend: bool) -> bool {
        self.anchor = if extend {
            Some(self.anchor.unwrap_or(self.cursor))
        } else {
            None
        };
        let rows = self.layout(columns);
        let (row, col) = self.locate(&rows);
        let target = if upward {
            row.checked_sub(1).and_then(|above| rows.get(above))
        } else {
            rows.get(row + 1)
        };
        let Some(target) = target else {
            if extend {
                self.cursor = if upward {
                    0
                } else {
                    graphemes(&self.text).len()
                };
            }
            return extend;
        };
        let wanted = *self.wanted_column.get_or_insert(col);
        let limit = target
            .graphemes
            .len()
            .saturating_sub(usize::from(!target.last));
        let mut count = 0;
        while count < limit && 2 + joined_width(&target.graphemes[..count + 1]) <= wanted {
            count += 1;
        }
        self.cursor = target.from + count;
        true
    }

    fn recall(&mut self, value: String) {
        self.wanted_column = None;
        self.anchor = None;
        self.cursor = graphemes(&value).len();
        self.text = value;
    }

    fn remove_grapheme(&mut self, at: usize) {
        self.wanted_column = None;
        let mut parts = split(&self.text);
        if at < parts.len() {
            parts.remove(at);
        }
        self.text = parts.concat();
    }

    pub fn insert(&mut self, value: &str) {
        self.remove_selection();
        self.wanted_column = None;
        let parts = split(&self.text);
        let at = self.cursor.min(parts.len());
        let before = parts[..at].concat() + value;
        self.cursor = graphemes(&before).len();
        self.text = before + &parts[at..].concat();
    }

    pub fn backspace(&mut self) {
        if self.remove_selection() {
            return;
        }
        if self.cursor > 0 {
            self.cursor -= 1;
            self.remove_grapheme(self.cursor);
        }
    }

    pub fn remove(&mut self) {
        if self.remove_selection() {
            return;
        }
        self.remove_grapheme(self.cursor);
    }

    pub fn left(&mut self) {
        self.wanted_column = None;
        let selected = self.range();
        self.anchor = None;
        self.cursor = selected.map_or(self.cursor.saturating_sub(1), |(start, _)| start);
    }

    pub fn right(&mut self) {
        self.wanted_column = None;
        let selected = self.range();
        self.anchor = None;
        let total = graphemes(&self.text).len();
        self.cursor = selected.map_or(total.min(self.cursor + 1), |(_, end)| end);
    }

    pub fn clear(&mut self) {
        self.wanted_column = None;
        self.anchor = None;
        self.text.clear();
        self.cursor = 0;
        self.history_index = None;
    }

    pub fn take(&mut self) -> String {
        self.wanted_column = None;
        self.anchor = None;
        let taken = std::mem::take(&mut self.text);
        self.history.insert(0, taken.clone());
        self.cursor = 0;
        self.history_index = None;
        taken
    }

    pub fn previous(&mut self) {
        let index = self.history_index.map_or(0, |index| index + 1);
        if index >= self.history.len() {
            return;
        }
        if self.history_index.is_none() {
            self.draft = self.text.clone();
        }
        self.history_index = Some(index);
        self.recall(self.history[index].clone());
    }

    pub fn next(&mut self) {
        let Some(index) = self.history_index else {
            return;
        };
        self.history_index = index.checked_sub(1);
        let value = match self.history_index {
            Some(earlier) => self.history[earlier].clone(),
            None => self.draft.clone(),
        };
        self.recall(value);
    }

    pub fn up(&mut self, width: usize, extend: bool) -> bool {
        self.vertical(width, true, extend)
    }

    pub fn down(&mut self, width: usize, extend: bool) -> bool {
        self.vertical(width, false, extend)
    }

    pub fn select_left(&mut self) {
        self.wanted_column = None;
        self.anchor.get_or_insert(self.cursor);
        self.cursor = self.cursor.saturating_sub(1);
    }

    pub fn select_right(&mut self) {
        self.wanted_column = None;
        self.anchor.get_or_insert(self.cursor);
        self.cursor = graphemes(&self.text).len().min(self.cursor + 1);
    }

    pub fn view(&self, width: usize, max: usize) -> View {
        let rows = self.layout(width);
        let (row, col) = self.locate(&rows);
        let start = rows.len().saturating_sub(max).min(row);
        View {
            rows: rows
                .into_iter()
                .skip(start)
                .take(max)
                .map(|entry| entry.text)
                .collect(),
            row: row - start,
            col,
        }
    }
}
