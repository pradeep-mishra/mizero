use super::inline::characters::is_space;
use super::input::Input;
use super::look;
use super::markdown::{Markdown, escape_controls};
use super::renderer::{Cursor, Renderer, wrap, wrap_words};
use super::terminal::{self, Key};
use super::width::text_width;
use crate::agent::compact::estimate;
use crate::agent::events::AgentEvent;
use crate::agent::status::format_tokens;
use crate::agent::turn_loop::{AgentError, Live, Session, compact_now, error_message, submit};
use crate::config::{env_text, home_dir};
use crate::headless::setup;
use crate::llm::types::ErrorKind;
use crate::nodecompat::{push_joining_surrogates, replace_lone_surrogates, utf16_length};
use crate::session::journal::journal;
use crate::tools::bash::begin_exit;
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::io::{self, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const SIGNAL_BASE: i32 = 128;
const SPINNER_TICK: Duration = Duration::from_millis(80);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Class {
    Read,
    Search,
    Shell,
}

impl Class {
    fn words(self) -> (&'static str, &'static str) {
        match self {
            Class::Read => ("read", "file"),
            Class::Search => ("searched", "pattern"),
            Class::Shell => ("ran", "shell command"),
        }
    }
}

fn classify(command: &str) -> Class {
    let head = command.split('|').next().unwrap_or("");
    let mut words = head
        .trim_matches(is_space)
        .split(is_space)
        .filter(|word| !word.is_empty());
    let first = words.next().unwrap_or("");
    let second = words.next().unwrap_or("");
    if command
        .chars()
        .any(|character| character <= '\u{1f}' || character == '\u{7f}')
    {
        return Class::Shell;
    }
    if ["cat", "head", "tail", "less", "bat"].contains(&first) || (first == "sed" && second == "-n")
    {
        Class::Read
    } else if ["grep", "rg", "find", "fd", "ls"].contains(&first) {
        Class::Search
    } else {
        Class::Shell
    }
}

struct Asking {
    command: String,
    reply: Sender<bool>,
    at: Instant,
}

struct Call {
    command: String,
    output: Option<String>,
    exit: Option<String>,
    killed: bool,
}

#[cfg(test)]
mod tests;

enum AppEvent {
    Keys(Vec<Key>),
    Signal(i32),
    Resize,
    StdinEnded(Option<String>),
    Agent(AgentEvent),
    ConfirmAsk(String, Sender<bool>),
    Fail(String),
    TurnDone(Box<Session>, Result<String, AgentError>, String),
}

struct Screen {
    events: Sender<AppEvent>,
}

impl Screen {
    fn check(&self, result: io::Result<usize>) -> io::Result<usize> {
        if let Err(error) = &result {
            if error.kind() == io::ErrorKind::BrokenPipe || error.raw_os_error() == Some(5) {
                let _ = self.events.send(AppEvent::Signal(terminal::SIGHUP));
            } else {
                panic!("{error}");
            }
        }
        result
    }
}

impl Write for Screen {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.check(io::stdout().write(buf))
    }

    fn flush(&mut self) -> io::Result<()> {
        self.check(io::stdout().flush().map(|_| 0)).map(|_| ())
    }
}

type Drawer = Renderer<Screen, fn() -> (u16, u16)>;

struct Shown {
    model: String,
    window: f64,
    live: Arc<Mutex<Live>>,
    input: f64,
    output: f64,
    cwd: String,
    last_input: Option<f64>,
}

impl Shown {
    fn of(session: &Session) -> Shown {
        let mut shown = Shown {
            model: model_text(&session.model),
            window: session.context_window,
            live: Arc::clone(&session.live),
            input: 0.0,
            output: 0.0,
            cwd: String::new(),
            last_input: None,
        };
        shown.pull();
        shown
    }

    fn pull(&mut self) {
        let live = self.live.lock().unwrap();
        self.input = live.input;
        self.output = live.output;
        self.cwd = live.cwd.to_string_lossy().into_owned();
        self.last_input = live.last_input;
    }
}

fn model_text(model: &Value) -> String {
    match model {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

pub fn tilde(path: &str, home: &str) -> String {
    match path.strip_prefix(home) {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("~{rest}"),
        _ => path.to_string(),
    }
}

fn cut(text: &str, width: usize) -> String {
    let text = &*replace_lone_surrogates(text);
    if text_width(text) <= width {
        return text.to_string();
    }
    let mut kept = String::new();
    for character in text.chars() {
        let mut longer = kept.clone();
        longer.push(character);
        if text_width(&longer) >= width {
            break;
        }
        kept = longer;
    }
    kept + look::ELLIPSIS
}

fn command(
    session: Session,
    text: &str,
    emit: &dyn Fn(AgentEvent),
    abort: Arc<AtomicBool>,
    approver: Option<&dyn Fn(&str) -> bool>,
    fail: &dyn Fn(String),
) -> (Session, Result<String, AgentError>) {
    let name = text.split(' ').next().unwrap_or("");
    let argument = match text.find(' ') {
        Some(at) => text[at + 1..].trim_matches(is_space),
        None => text,
    };
    match name {
        "/compact" => compact_now(session, emit, abort),
        "/model" if !text.contains(' ') || argument.is_empty() => {
            fail("/model needs a model name, for example: /model anthropic/claude-opus-5.5".into());
            (session, Ok(String::new()))
        }
        "/model" => {
            let mut session = session;
            session.model = Value::String(argument.to_string());
            session.meta.model = Value::String(argument.to_string());
            (session, Ok(String::new()))
        }
        "/clear" => {
            journal(&session.dir, "end", json!({ "reason": "done" }));
            let mut known_dir = None;
            match setup(Some(model_text(&session.model)), None, true, &mut known_dir) {
                Ok(fresh) => (fresh, Ok(String::new())),
                Err(message) => (session, Err(AgentError::Io(message))),
            }
        }
        _ => submit(session, text, emit, abort, approver),
    }
}

fn bold_digits(row: &str) -> String {
    let mut text = String::new();
    let mut digits = String::new();
    for character in row.chars().chain(std::iter::once('\0')) {
        if character.is_ascii_digit() {
            digits.push(character);
            continue;
        }
        if !digits.is_empty() {
            text.push_str(&look::bold(&std::mem::take(&mut digits)));
        }
        if character != '\0' {
            text.push(character);
        }
    }
    text
}

fn columns() -> usize {
    terminal::size().0 as usize
}

fn screen_rows() -> usize {
    terminal::size().1 as usize
}

fn luminance(reply: &str) -> Option<f64> {
    let channels: Vec<f64> = reply
        .split_once("rgb:")?
        .1
        .splitn(3, '/')
        .map(|part| {
            let word: String = part
                .chars()
                .take_while(|character| character.is_ascii_alphanumeric() || *character == '_')
                .collect();
            let digits: String = word.chars().take_while(char::is_ascii_hexdigit).collect();
            match u64::from_str_radix(&digits, 16) {
                Ok(value) => value as f64 / (16f64.powi(word.len() as i32) - 1.0),
                Err(_) => f64::NAN,
            }
        })
        .collect();
    if channels.len() < 3 {
        return None;
    }
    Some(0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2])
}

struct App {
    session: Option<Session>,
    shown: Shown,
    dir: Arc<Mutex<PathBuf>>,
    home: String,
    used: f64,
    abort: Arc<AtomicBool>,
    queue: VecDeque<String>,
    input: Input,
    busy: bool,
    spin_tick: usize,
    reasoning: String,
    thought: String,
    wrote: bool,
    replied: bool,
    retrying: String,
    running: String,
    confirm: bool,
    asking: Option<Asking>,
    turn_saved: Option<Receiver<()>>,
    answered: Option<(Sender<bool>, bool)>,
    skipped: bool,
    run: Vec<Class>,
    calls: Vec<Call>,
    finished: Vec<Call>,
    markdown: Markdown,
    gap: bool,
    last: Option<String>,
    started: bool,
    renderer: Arc<Mutex<Drawer>>,
    events: Sender<AppEvent>,
}

impl App {
    fn status(&mut self, width: usize) -> String {
        if let Some(input) = self.shown.last_input {
            self.used = input;
        }
        let mut fields = vec![
            format!(
                "{}/{}",
                format_tokens(self.used),
                format_tokens(self.shown.window)
            ),
            self.shown.model.clone(),
            format!(
                "in {} out {}",
                format_tokens(self.shown.input),
                format_tokens(self.shown.output)
            ),
            escape_controls(&tilde(&self.shown.cwd, &self.home)),
        ];
        let mut lead = if self.busy { "esc to stop · " } else { "" };
        let text = |lead: &str, fields: &[String]| format!("{lead}{}", fields.join(" · "));
        while fields.len() > 1 && text_width(&text(lead, &fields)) > width {
            fields.pop();
        }
        if text_width(&text(lead, &fields)) > width {
            lead = "";
        }
        look::dim(&cut(&text(lead, &fields), width))
    }

    fn activity(&self, width: usize) -> String {
        let frame = look::SPINNER[self.spin_tick % look::SPINNER.len()];
        let label = if !self.running.is_empty() {
            format!("running {}", self.running)
        } else if !self.retrying.is_empty() {
            self.retrying.clone()
        } else if !self.reasoning.is_empty() {
            format!(
                "thinking… {} tokens",
                format_tokens(self.reasoning_tokens())
            )
        } else if self.wrote {
            "writing…".to_string()
        } else {
            "waiting for the model…".to_string()
        };
        look::dim(&cut(&format!("  {frame} {label}"), width))
    }

    fn reasoning_tokens(&self) -> f64 {
        (utf16_length(&self.reasoning) as f64 / 4.0).round()
    }

    fn prompt(&self, width: usize) -> (Vec<String>, Vec<String>) {
        if self.asking.is_none() {
            return (Vec::new(), Vec::new());
        }
        let question = "run this command? [y/N]";
        let hint = "enter or n refuses, esc stops the turn";
        let lead_full = format!(
            "  {} {} {}",
            look::yellow("run this command?"),
            look::bold("[y/N]"),
            look::dim(hint)
        );
        if text_width(&format!("  {question} {hint}")) <= width {
            return (vec![lead_full], Vec::new());
        }
        let lead = if text_width(&format!("  {question}")) <= width {
            format!(
                "  {} {}",
                look::yellow("run this command?"),
                look::bold("[y/N]")
            )
        } else {
            format!(
                "  {}",
                look::yellow(&cut(question, width.saturating_sub(2)))
            )
        };
        (
            vec![lead],
            vec![look::dim(&cut(&format!("  {hint}"), width))],
        )
    }

    fn strip(&mut self, renderer: &Drawer, extra: usize) -> (Vec<String>, Cursor) {
        let width = columns();
        let height = screen_rows();
        let (confirm_lead, confirm_hint) = self.prompt(width);
        let view = self.input.view(
            width,
            (height as isize - 3 - confirm_lead.len() as isize).clamp(1, 8) as usize,
        );
        let room = height as isize - view.rows.len() as isize - 3 - confirm_lead.len() as isize;
        let asking = self.asking.is_some();
        let activity_rows = if self.busy && !asking && room >= 2 {
            vec![String::new(), self.activity(width)]
        } else {
            Vec::new()
        };
        let hint_rows = if room - activity_rows.len() as isize >= 1 {
            confirm_hint
        } else {
            Vec::new()
        };
        let left = room - activity_rows.len() as isize - hint_rows.len() as isize;
        let command: Vec<String> = match &self.asking {
            Some(ask) => {
                let mut rows = vec![String::new()];
                for (index, row) in wrap_words(
                    &escape_controls(&ask.command),
                    width.saturating_sub(4).max(1),
                    false,
                )
                .into_iter()
                .enumerate()
                {
                    let lead = if index > 0 {
                        "    ".to_string()
                    } else {
                        format!("  {}", look::dim(look::SHELL_MARK))
                    };
                    rows.push(format!("{lead}{row}"));
                }
                rows
            }
            None => Vec::new(),
        };
        let command_shown = if left > 0 {
            command[command.len().saturating_sub(left as usize)..].to_vec()
        } else {
            Vec::new()
        };
        let live = self.markdown.push("", width).live;
        let content = if !live.is_empty() && self.gap {
            [vec![String::new()], live].concat()
        } else {
            live
        };
        let free = left - command_shown.len() as isize;
        let shown = if free > 0 {
            content[content.len().saturating_sub(free as usize)..].to_vec()
        } else {
            Vec::new()
        };
        let mut tail_rows = command_shown;
        tail_rows.extend(confirm_lead.iter().cloned());
        tail_rows.extend(hint_rows.iter().cloned());
        tail_rows.extend(activity_rows);
        let base = shown.len() + tail_rows.len() + view.rows.len() + 3;
        let pad = height.saturating_sub(renderer.shown() + extra + base);
        let mut lines = shown;
        lines.extend(vec![String::new(); pad]);
        lines.extend(tail_rows);
        let above = lines.len();
        let row = above + 1 + view.row;
        lines.push(look::rule(width));
        lines.extend(view.rows);
        lines.push(look::rule(width));
        lines.push(self.status(width));
        if asking && lines.len() > height {
            lines.truncate(height);
            let cursor = Cursor {
                row: 0,
                col: width.saturating_sub(1).min(text_width(&confirm_lead[0])),
                hidden: true,
            };
            return (lines, cursor);
        }
        if asking {
            let cursor = Cursor {
                row: (above - hint_rows.len()).saturating_sub(1),
                col: width
                    .saturating_sub(1)
                    .min(2 + text_width("run this command? [y/N]")),
                hidden: true,
            };
            return (lines, cursor);
        }
        let cursor = Cursor {
            row,
            col: view.col,
            hidden: false,
        };
        (lines, cursor)
    }

    fn draw(&mut self) {
        let renderer = Arc::clone(&self.renderer);
        let mut renderer = renderer.lock().unwrap();
        let (lines, cursor) = self.strip(&renderer, 0);
        renderer.set_live(&lines, Some(cursor));
    }

    fn commit(&mut self, lines: Vec<String>, bar: bool) {
        let out = if (self.gap || (bar && self.started)) && self.last.as_deref() != Some("") {
            [vec![String::new()], lines.clone()].concat()
        } else {
            lines.clone()
        };
        self.last = lines.last().cloned();
        let width = columns();
        let extra = out.iter().map(|line| wrap(line, width).len()).sum();
        let renderer = Arc::clone(&self.renderer);
        let mut renderer = renderer.lock().unwrap();
        let (next, cursor) = self.strip(&renderer, extra);
        renderer.commit(&out, &next, Some(cursor));
        self.gap = bar;
        self.started = true;
    }

    fn fail(&mut self, line: &str) {
        let rows = wrap_words(
            &format!("error: {}", escape_controls(line)),
            8.max(columns().saturating_sub(2)),
            false,
        );
        let mut lines = if self.gap {
            Vec::new()
        } else {
            vec![String::new()]
        };
        let first = rows.first().map_or("", |row| row.get(6..).unwrap_or(""));
        lines.push(format!(
            "{}{}{first}",
            look::bold(&look::red(look::ASSISTANT)),
            look::bold(&look::red("error:"))
        ));
        lines.extend(rows.iter().skip(1).map(|row| format!("  {row}")));
        lines.push(String::new());
        self.commit(lines, false);
    }

    fn dir(&self) -> PathBuf {
        self.dir.lock().unwrap().clone()
    }

    fn flush(&mut self) {
        let rows = std::mem::replace(&mut self.markdown, Markdown::new())
            .end()
            .commit;
        if !rows.is_empty() {
            self.commit(rows, false);
        }
    }

    fn answer(&mut self, key: Key) {
        let Some(ask) = &self.asking else {
            return;
        };
        if ask.at.elapsed() < Duration::from_millis(300) {
            return;
        }
        let refuse = matches!(&key, Key::Enter) || matches!(&key, Key::Text(text) if text == "n");
        if matches!(key, Key::Esc) {
            self.abort.store(true, Ordering::SeqCst);
            self.skipped = true;
        } else if refuse {
            let tail = " · refused";
            let command = escape_controls(&ask.command);
            let room = columns().saturating_sub(4 + tail.chars().count());
            let line = format!("  {}{}{tail}", look::SHELL_MARK, cut(&command, room));
            self.gap = true;
            self.commit(vec![look::dim(&line)], false);
            self.gap = true;
        } else if !matches!(&key, Key::Text(text) if text == "y") {
            return;
        }
        if let Some(ask) = self.asking.take() {
            self.answered = Some((ask.reply, !refuse));
        }
    }

    fn release(&mut self) {
        if let Some((reply, accepted)) = self.answered.take() {
            let _ = reply.send(accepted);
        }
    }

    fn end_run(&mut self) {
        self.running.clear();
        let mut counts: Vec<(Class, usize)> = Vec::new();
        for kind in std::mem::take(&mut self.run) {
            match counts.iter_mut().find(|(seen, _)| *seen == kind) {
                Some((_, count)) => *count += 1,
                None => counts.push((kind, 1)),
            }
        }
        if !self.calls.is_empty() {
            self.finished = std::mem::take(&mut self.calls);
        }
        if counts.is_empty() {
            return;
        }
        let text = counts
            .iter()
            .map(|(kind, count)| {
                let (verb, noun) = kind.words();
                let plural = if *count == 1 { "" } else { "s" };
                format!("{verb} {count} {noun}{plural}")
            })
            .collect::<Vec<_>>()
            .join(", ");
        let mut capitalised = text[..1].to_uppercase();
        capitalised.push_str(&text[1..]);
        let rows = wrap_words(&capitalised, 8.max(columns().saturating_sub(2)), false);
        self.gap = true;
        let lines = rows
            .iter()
            .map(|row| format!("  {}", look::dim(&bold_digits(row))))
            .collect();
        self.commit(lines, false);
        self.gap = true;
    }

    fn expand(&mut self) {
        let width = columns().saturating_sub(2).max(1);
        let narrow = columns().saturating_sub(4).max(1);
        let mut rows: Vec<String> = Vec::new();
        for line in self
            .thought
            .split('\n')
            .filter(|_| !self.thought.is_empty())
        {
            for row in wrap_words(&escape_controls(line), width, false) {
                rows.push(look::dim(&format!("  {row}")));
            }
        }
        if !rows.is_empty() && !self.finished.is_empty() {
            rows.push(String::new());
        }
        for call in &self.finished {
            let mut lines: Vec<&str> = call
                .output
                .as_deref()
                .map_or(Vec::new(), |output| output.split('\n').collect());
            let tail = if call.output.is_some() {
                lines.pop()
            } else {
                None
            };
            while lines.last() == Some(&"") {
                lines.pop();
            }
            for (index, row) in wrap_words(&escape_controls(&call.command), narrow, false)
                .into_iter()
                .enumerate()
            {
                let lead = if index > 0 {
                    "  ".to_string()
                } else {
                    look::dim(look::SHELL_MARK)
                };
                rows.push(format!("  {lead}{row}"));
            }
            for line in lines {
                for (index, row) in wrap_words(&escape_controls(line), narrow, true)
                    .into_iter()
                    .enumerate()
                {
                    let lead = if index > 0 {
                        look::wrapped()
                    } else {
                        look::gutter()
                    };
                    rows.push(format!("  {lead}{}", look::dim(&row)));
                }
            }
            if let Some(tail) = tail.filter(|tail| !tail.is_empty()) {
                let failed = !call.killed && call.exit.as_deref().is_some_and(|exit| exit != "0");
                let shown = if failed {
                    look::red(tail)
                } else {
                    look::dim(tail)
                };
                rows.push(format!("  {}{shown}", look::dim(look::CORNER)));
            }
        }
        self.thought.clear();
        self.finished.clear();
        if rows.is_empty() {
            return;
        }
        self.gap = true;
        self.commit(rows, false);
    }

    fn commit_thought(&mut self) {
        if self.reasoning.is_empty() {
            return;
        }
        let line = format!(
            "  thought for {} tokens (ctrl+o to expand)",
            format_tokens(self.reasoning_tokens())
        );
        self.commit(vec![look::dim(&cut(&line, columns()))], false);
        self.thought = std::mem::take(&mut self.reasoning);
        self.gap = true;
    }

    fn on_event(&mut self, event: AgentEvent) {
        if !matches!(event, AgentEvent::Retry { .. }) {
            self.retrying.clear();
        }
        match event {
            AgentEvent::Reasoning { delta } => {
                push_joining_surrogates(&mut self.reasoning, &delta);
                self.draw();
            }
            AgentEvent::Retry {
                attempt,
                wait_ms,
                status,
                ..
            } => {
                self.reasoning.clear();
                let shown = self.wrote;
                if shown {
                    self.flush();
                }
                self.markdown = Markdown::new();
                self.wrote = false;
                if shown {
                    let line = format!("retrying (attempt {})", attempt + 1);
                    self.commit(vec![look::dim(&line)], false);
                }
                if let Some(status) = status.filter(|status| *status != 0) {
                    self.retrying = format!(
                        "the model server is busy ({status}), retry {attempt} of 4 in {}s",
                        (wait_ms / 1000.0).ceil()
                    );
                }
                self.draw();
            }
            AgentEvent::Notice { text } => {
                self.end_run();
                self.commit_thought();
                self.commit(vec![look::dim(&text)], false);
            }
            AgentEvent::Text { delta } => {
                if !delta.trim_matches(is_space).is_empty() {
                    self.end_run();
                }
                self.commit_thought();
                self.wrote = true;
                self.replied = true;
                let rows = self.markdown.push(&delta, columns()).commit;
                if rows.is_empty() {
                    self.draw();
                } else {
                    self.commit(rows, false);
                }
            }
            AgentEvent::ToolStart { command, .. } => {
                self.shown.pull();
                self.commit_thought();
                self.wrote = false;
                self.replied = true;
                self.flush();
                self.running = escape_controls(command.split('\n').next().unwrap_or(""));
                if !self.abort.load(Ordering::SeqCst) {
                    self.run.push(classify(&command));
                }
                self.calls.push(Call {
                    command,
                    output: None,
                    exit: None,
                    killed: false,
                });
            }
            AgentEvent::ToolEnd {
                output,
                exit,
                killed,
                ..
            } => {
                self.shown.pull();
                self.commit_thought();
                self.running.clear();
                if output == "[refused by user]" || self.skipped {
                    self.run.pop();
                }
                self.skipped = false;
                if let Some(call) = self.calls.last_mut() {
                    call.output = Some(output);
                    call.exit = exit;
                    call.killed = killed;
                }
            }
            AgentEvent::Status { .. } => {
                self.shown.pull();
                self.commit_thought();
            }
            _ => self.commit_thought(),
        }
    }

    fn exit(&mut self, code: i32, reason: &str) -> ! {
        self.abort.store(true, Ordering::SeqCst);
        begin_exit();
        self.renderer.lock().unwrap().clear();
        let _ = terminal::stop(&mut io::stdout());
        if self.busy
            && self.running.is_empty()
            && self.asking.is_none()
            && let Some(saved) = self.turn_saved.take()
        {
            let _ = saved.recv_timeout(Duration::from_millis(1500));
        }
        journal(&self.dir(), "end", json!({ "reason": reason }));
        std::process::exit(code)
    }

    fn start_turn(&mut self) {
        let Some(text) = self.queue.pop_front() else {
            self.busy = false;
            self.draw();
            return;
        };
        self.busy = true;
        let width = columns();
        let rows: Vec<String> = text
            .split('\n')
            .enumerate()
            .flat_map(|(index, line)| {
                wrap(&escape_controls(line), width.saturating_sub(2).max(1))
                    .into_iter()
                    .enumerate()
                    .map(move |(part, row)| {
                        let lead = if index > 0 || part > 0 {
                            "  "
                        } else {
                            look::PROMPT
                        };
                        format!("{lead}{row}")
                    })
            })
            .collect();
        let bars = rows
            .iter()
            .map(|row| {
                look::bar(&format!(
                    "{row}{}",
                    " ".repeat(width.saturating_sub(text_width(row)))
                ))
            })
            .collect();
        self.commit(bars, true);
        self.abort = Arc::new(AtomicBool::new(false));
        self.wrote = false;
        self.replied = false;
        self.markdown = Markdown::new();
        let session = self.session.take().expect("session between turns");
        let abort = Arc::clone(&self.abort);
        let events = self.events.clone();
        let confirm = self.confirm;
        let (saved_sender, saved_receiver) = mpsc::channel();
        self.turn_saved = Some(saved_receiver);
        std::thread::spawn(move || {
            let approve = |command: &str| {
                if abort.load(Ordering::SeqCst) {
                    return true;
                }
                let (reply, answer) = mpsc::channel();
                let _ = events.send(AppEvent::ConfirmAsk(command.to_string(), reply));
                answer.recv().unwrap_or(false)
            };
            let approver: Option<&dyn Fn(&str) -> bool> = confirm.then_some(&approve);
            let emit = |event| {
                let _ = events.send(AppEvent::Agent(event));
            };
            let fail = |message: String| {
                let _ = events.send(AppEvent::Fail(message));
            };
            let (session, result) =
                command(session, &text, &emit, Arc::clone(&abort), approver, &fail);
            let _ = saved_sender.send(());
            let name = text.split(' ').next().unwrap_or("").to_string();
            let _ = events.send(AppEvent::TurnDone(Box::new(session), result, name));
        });
    }

    fn finish_turn(&mut self, session: Session, result: Result<String, AgentError>, name: &str) {
        self.shown = Shown::of(&session);
        *self.dir.lock().unwrap() = session.dir.clone();
        self.end_run();
        self.commit_thought();
        if result.is_ok() {
            match name {
                "/clear" => self.used = 0.0,
                "/compact" => self.used = estimate(&session.system, &session.messages).round(),
                _ => {}
            }
        }
        if let Err(failure) = result
            && !self.abort.load(Ordering::SeqCst)
        {
            self.flush();
            let mut fields = Map::new();
            let (kind, status, logged, shown) = match &failure {
                AgentError::Provider(error) => (
                    error.kind.as_str().to_string(),
                    error.status,
                    error.message.clone(),
                    if error.kind == ErrorKind::Fatal && error.status.is_none() {
                        error.message.clone()
                    } else {
                        error_message(error)
                    },
                ),
                other => (
                    "fatal".to_string(),
                    None,
                    other.to_string(),
                    other.to_string(),
                ),
            };
            fields.insert("kind".into(), kind.into());
            if let Some(status) = status {
                fields.insert("status".into(), status.into());
            }
            fields.insert("message".into(), logged.into());
            journal(&session.dir, "error", Value::Object(fields));
            self.session = Some(session);
            self.fail(&shown);
        } else {
            self.session = Some(session);
        }
        self.flush();
        if self.abort.load(Ordering::SeqCst) && self.replied {
            let line = "  stopped by esc, the reply above is incomplete";
            self.commit(vec![look::dim(line)], false);
        }
        self.start_turn();
    }

    fn on_key(&mut self, key: Key) {
        let width = columns();
        match key {
            Key::CtrlC if self.input.text().is_empty() => {
                let reason = if self.busy { "aborted" } else { "done" };
                self.exit(0, reason)
            }
            Key::CtrlC => self.input.clear(),
            Key::Osc(reply) => {
                if let Some(value) = luminance(&reply) {
                    look::set_background(value);
                }
            }
            key if self.asking.is_some() => self.answer(key),
            Key::Text(text) | Key::Paste(text) => self.input.insert(&text),
            Key::AltEnter | Key::ShiftEnter => self.input.insert("\n"),
            Key::Backspace => self.input.backspace(),
            Key::Delete => self.input.remove(),
            Key::Left => self.input.left(),
            Key::Right => self.input.right(),
            Key::Up => {
                if !self.input.up(width, false) {
                    self.input.previous();
                }
            }
            Key::Down => {
                if !self.input.down(width, false) {
                    self.input.next();
                }
            }
            Key::ShiftLeft => self.input.select_left(),
            Key::ShiftRight => self.input.select_right(),
            Key::ShiftUp => {
                self.input.up(width, true);
            }
            Key::ShiftDown => {
                self.input.down(width, true);
            }
            Key::Esc => {
                if self.busy {
                    self.abort.store(true, Ordering::SeqCst);
                }
            }
            Key::CtrlO => {
                if !self.busy {
                    self.expand();
                }
            }
            Key::Enter if self.input.text() == "/exit" => {
                let reason = if self.busy { "aborted" } else { "done" };
                self.exit(0, reason)
            }
            Key::Enter => {
                if !self.input.text().is_empty() {
                    let text = self.input.take();
                    self.queue.push_back(text);
                    if !self.busy {
                        return self.start_turn();
                    }
                }
            }
        }
        self.draw();
    }
}

fn panic_text(payload: &(dyn std::any::Any + Send)) -> String {
    match (
        payload.downcast_ref::<&str>(),
        payload.downcast_ref::<String>(),
    ) {
        (Some(text), _) => text.to_string(),
        (_, Some(text)) => text.clone(),
        _ => "Box<dyn Any>".to_string(),
    }
}

fn fatal(message: &str, dir: &Path, renderer: &Mutex<Drawer>) -> ! {
    begin_exit();
    let restore = || {
        if let Ok(mut renderer) = renderer.try_lock() {
            renderer.clear();
        }
    };
    let code = terminal::fatal_exit(message, dir, restore, &mut io::stdout(), &mut io::stderr());
    std::process::exit(code)
}

pub fn run(args: &[String], model: Option<String>, resume: Option<String>) -> i32 {
    let mut known_dir = None;
    let session = match setup(model, resume.clone(), true, &mut known_dir) {
        Ok(session) => session,
        Err(message) => {
            let _ = writeln!(io::stderr(), "error: {message}");
            return 1;
        }
    };
    let used = if resume.is_some() {
        estimate(&session.system, &session.messages).round()
    } else {
        0.0
    };
    let color = look::color_enabled(&env_text, args, io::stdout().is_terminal());
    look::set_color(color);
    let (events, received) = mpsc::channel();
    let keys = events.clone();
    let ended = events.clone();
    let signals = events.clone();
    let started = terminal::start(
        move |batch| {
            let _ = keys.send(AppEvent::Keys(batch));
        },
        move |failure| {
            let _ = ended.send(AppEvent::StdinEnded(failure));
        },
        move |number| {
            let event = if number == terminal::SIGWINCH {
                AppEvent::Resize
            } else {
                AppEvent::Signal(number)
            };
            let _ = signals.send(event);
        },
        color,
        &mut io::stdout(),
    );
    if let Err(error) = started {
        let _ = writeln!(io::stderr(), "error: {error}");
        return 1;
    }
    let renderer: Arc<Mutex<Drawer>> = Arc::new(Mutex::new(Renderer::new(
        Screen {
            events: events.clone(),
        },
        terminal::size as fn() -> (u16, u16),
    )));
    let dir = Arc::new(Mutex::new(session.dir.clone()));
    let hook_renderer = Arc::clone(&renderer);
    let hook_dir = Arc::clone(&dir);
    std::panic::set_hook(Box::new(move |info| {
        let dir = hook_dir.lock().map_or_else(
            |poisoned| poisoned.into_inner().clone(),
            |guard| guard.clone(),
        );
        fatal(&panic_text(info.payload()), &dir, &hook_renderer)
    }));
    let mut app = App {
        shown: Shown::of(&session),
        home: home_dir(&env_text).to_string_lossy().into_owned(),
        used,
        abort: Arc::new(AtomicBool::new(false)),
        queue: VecDeque::new(),
        input: Input::new(),
        busy: false,
        spin_tick: 0,
        reasoning: String::new(),
        thought: String::new(),
        wrote: false,
        replied: false,
        retrying: String::new(),
        running: String::new(),
        confirm: args.iter().any(|arg| arg == "--confirm"),
        asking: None,
        turn_saved: None,
        answered: None,
        skipped: false,
        run: Vec::new(),
        calls: Vec::new(),
        finished: Vec::new(),
        markdown: Markdown::new(),
        gap: false,
        last: None,
        started: false,
        renderer,
        events,
        dir,
        session: Some(session),
    };
    if resume.is_some() {
        let id = app
            .dir()
            .file_name()
            .map_or(String::new(), |name| name.to_string_lossy().into_owned());
        let turns = app.session.as_ref().map_or(0, |session| session.meta.turns);
        let line = format!(
            "resumed session {id} · {turns} turns · {}",
            escape_controls(&tilde(&app.shown.cwd, &app.home))
        );
        app.commit(vec![look::dim(&cut(&line, columns()))], false);
    }
    app.draw();
    let mut tick = Instant::now() + SPINNER_TICK;
    loop {
        let wait = if app.busy {
            tick.saturating_duration_since(Instant::now())
        } else {
            Duration::MAX
        };
        let event = match received.recv_timeout(wait) {
            Ok(event) => event,
            Err(RecvTimeoutError::Timeout) => {
                tick = Instant::now() + SPINNER_TICK;
                if app.asking.is_none() {
                    app.spin_tick += 1;
                    app.draw();
                }
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => app.exit(1, "error"),
        };
        match event {
            AppEvent::Keys(batch) => {
                let was_busy = app.busy;
                for key in batch {
                    app.on_key(key);
                }
                app.release();
                if app.busy && !was_busy {
                    tick = Instant::now() + SPINNER_TICK;
                }
            }
            AppEvent::Resize => app.draw(),
            AppEvent::Signal(number) => app.exit(SIGNAL_BASE + number, "aborted"),
            AppEvent::StdinEnded(None) => app.exit(SIGNAL_BASE + terminal::SIGHUP, "aborted"),
            AppEvent::StdinEnded(Some(message)) => fatal(&message, &app.dir(), &app.renderer),
            AppEvent::Agent(event) => app.on_event(event),
            AppEvent::Fail(message) => app.fail(&message),
            AppEvent::ConfirmAsk(command, reply) => {
                app.asking = Some(Asking {
                    command,
                    reply,
                    at: Instant::now(),
                });
                app.draw();
            }
            AppEvent::TurnDone(session, result, name) => app.finish_turn(*session, result, &name),
        }
    }
}
