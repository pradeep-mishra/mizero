use super::*;
use crate::tui::look;
use serde_json::Value;
use std::io::{self, Write};
use std::sync::{Arc, Mutex};

const RENDERER: &str = include_str!("../../../test/golden/renderer.json");

fn golden() -> Value {
    serde_json::from_str(RENDERER).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item.as_str().unwrap().to_string())
        .collect()
}

fn number(value: &Value) -> u16 {
    value.as_u64().unwrap() as u16
}

struct Window {
    size: (u16, u16),
    narrow_on_next_write: Option<u16>,
}

struct Screen {
    bytes: Arc<Mutex<Vec<u8>>>,
    window: Arc<Mutex<Window>>,
}

impl Write for Screen {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut window = self.window.lock().unwrap();
        if let Some(columns) = window.narrow_on_next_write.take() {
            window.size.0 = columns;
        }
        self.bytes.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn cursor_of(step: &Value) -> Option<Cursor> {
    step.get("cursor").map(|cursor| Cursor {
        row: cursor["row"].as_u64().unwrap() as usize,
        col: cursor["col"].as_u64().unwrap() as usize,
        hidden: cursor["hidden"].as_bool().unwrap_or(false),
    })
}

fn play(script: &Value) -> Vec<String> {
    let bytes = Arc::new(Mutex::new(Vec::new()));
    let window = Arc::new(Mutex::new(Window {
        size: (number(&script["cols"]), number(&script["rows"])),
        narrow_on_next_write: None,
    }));
    let screen = Screen {
        bytes: bytes.clone(),
        window: window.clone(),
    };
    let reader = window.clone();
    let mut renderer = Renderer::new(screen, move || reader.lock().unwrap().size);
    let mut outputs = Vec::new();
    for step in script["steps"].as_array().unwrap() {
        let start = bytes.lock().unwrap().len();
        match step["op"].as_str().unwrap() {
            "live" => renderer.set_live(&strings(&step["lines"]), cursor_of(step)),
            "commit" => renderer.commit(
                &strings(&step["lines"]),
                &strings(&step["live"]),
                cursor_of(step),
            ),
            "clear" => renderer.clear(),
            "size" => window.lock().unwrap().size = (number(&step["cols"]), number(&step["rows"])),
            "resizeOnWrite" => {
                window.lock().unwrap().narrow_on_next_write = Some(number(&step["cols"]))
            }
            other => panic!("unknown op {other}"),
        }
        let written = bytes.lock().unwrap()[start..].to_vec();
        outputs.push(String::from_utf8(written).unwrap());
    }
    outputs
}

fn script(name: &str) -> Value {
    golden()["scripts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|script| script["name"] == name)
        .unwrap_or_else(|| panic!("no script {name}"))
        .clone()
}

fn has_csi_ending(text: &str, last: u8) -> bool {
    let bytes = text.as_bytes();
    (0..bytes.len()).any(|start| {
        if !bytes[start..].starts_with(b"\x1b[") {
            return false;
        }
        let rest = &bytes[start + 2..];
        let digits = rest.iter().take_while(|byte| byte.is_ascii_digit()).count();
        rest.get(digits) == Some(&last)
    })
}

#[test]
fn wrap_equals_the_golden_rows_for_every_case() {
    let golden = golden();
    for case in golden["wrap"].as_array().unwrap() {
        let line = case["line"].as_str().unwrap();
        let cols = case["cols"].as_u64().unwrap() as usize;
        assert_eq!(
            wrap(line, cols),
            strings(&case["rows"]),
            "{line:?} at {cols}"
        );
    }
}

#[test]
fn wrap_words_equals_the_golden_rows_for_every_case() {
    let golden = golden();
    for case in golden["wrapWords"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        let width = case["width"].as_u64().unwrap() as usize;
        let keep_paths = case["keepPaths"].as_bool().unwrap();
        assert_eq!(
            wrap_words(text, width, keep_paths),
            strings(&case["rows"]),
            "{text:?} at {width} keep_paths {keep_paths}"
        );
    }
}

#[test]
fn settle_equals_the_golden_rows_for_every_case() {
    let golden = golden();
    for case in golden["settle"].as_array().unwrap() {
        let rows = strings(&case["rows"]);
        assert_eq!(settle(&rows), strings(&case["settled"]), "{rows:?}");
    }
}

#[test]
fn every_captured_call_sequence_not_named_in_its_own_test_writes_the_ts_bytes_for_each_call() {
    let golden = golden();
    let scripts = golden["scripts"].as_array().unwrap();
    assert!(scripts.len() >= 190);
    for script in scripts {
        let name = script["name"].as_str().unwrap();
        if NAMED_SCRIPTS.contains(&name) || REPRO_SCRIPTS.contains(&name) {
            continue;
        }
        let outputs = play(script);
        for (index, (output, step)) in outputs
            .iter()
            .zip(script["steps"].as_array().unwrap())
            .enumerate()
        {
            assert_eq!(
                output,
                step["out"].as_str().unwrap(),
                "{name} step {index} {}",
                step["op"]
            );
        }
    }
}

#[test]
fn every_call_writes_nothing_or_one_synchronized_frame_with_no_screen_clear_and_no_style_reset() {
    let golden = golden();
    let markers = &golden["markers"];
    let begin = markers["syncBegin"].as_str().unwrap();
    let end = markers["syncEnd"].as_str().unwrap();
    let forbidden = strings(&markers["forbidden"]);
    let mut frames = 0;
    for script in golden["scripts"].as_array().unwrap() {
        let name = script["name"].as_str().unwrap();
        for output in play(script).iter().filter(|output| !output.is_empty()) {
            assert!(
                output.starts_with(begin) && output.ends_with(end),
                "{name}: {output:?}"
            );
            assert_eq!(output.matches(begin).count(), 1, "{name}: {output:?}");
            assert_eq!(output.matches(end).count(), 1, "{name}: {output:?}");
            for code in &forbidden {
                assert!(!output.contains(code.as_str()), "{name}: {output:?}");
            }
            frames += 1;
        }
    }
    assert!(frames >= 450);
}

#[test]
fn a_narrower_size_answer_between_two_frames_with_no_resize_call_draws_the_next_frame_at_the_new_width()
 {
    let script = script("width-change-rewraps");
    let outputs = play(&script);
    let last = outputs.last().unwrap();
    assert_eq!(last, script["steps"][3]["out"].as_str().unwrap());
    assert!(last.contains(&"a".repeat(10)));
    assert!(!last.contains(&"a".repeat(11)));
    assert!(!last.contains(&"b".repeat(11)));
}

#[test]
fn a_commit_frame_written_while_the_window_narrows_is_followed_by_a_redraw_at_the_new_width() {
    let script = script("narrowing-during-commit-write");
    let outputs = play(&script);
    for (index, step) in script["steps"].as_array().unwrap().iter().enumerate() {
        assert_eq!(
            outputs[index],
            step["out"].as_str().unwrap(),
            "step {index}"
        );
    }
}

#[test]
fn a_block_taller_than_the_window_is_rewritten_from_the_first_changed_row() {
    let outputs = play(&script("taller-block-rewrites-from-first-change"));
    let last = outputs.last().unwrap();
    assert!(!has_csi_ending(last, b'L'), "{last:?}");
    assert!(!last.contains("r0"), "{last:?}");
    assert!(last.contains("new"));
}

#[test]
fn growing_with_the_rows_below_unchanged_inserts_lines_and_shrinking_deletes_them() {
    let grown = play(&script("grow-inserts"));
    assert!(has_csi_ending(grown.last().unwrap(), b'L'));
    for below in ["rule", "input", "status"] {
        assert!(!grown.last().unwrap().contains(below));
    }
    let shrunk = play(&script("shrink-deletes"));
    assert!(has_csi_ending(shrunk.last().unwrap(), b'M'));
    for below in ["rule", "input", "status"] {
        assert!(!shrunk.last().unwrap().contains(below));
    }
}

#[test]
fn an_exactly_window_wide_row_is_erased_before_it_is_written() {
    let outputs = play(&script("window-wide-row-rewritten"));
    let row = "y".repeat(10);
    assert!(
        outputs[1].contains(&format!("\r\x1b[2K{row}")),
        "{:?}",
        outputs[1]
    );
}

#[test]
fn a_commit_with_no_rows_and_nothing_changed_writes_nothing() {
    let outputs = play(&script("commit-nothing"));
    assert_eq!(outputs[1], "");
}

const REPRO_SCRIPTS: [&str; 2] = [
    "repro-a-resize-to-fewer-rows-with-committed-lines",
    "repro-b-narrow-with-committed-window-wide-lines",
];

fn assert_script_matches(name: &str) {
    let script = script(name);
    let outputs = play(&script);
    for (index, step) in script["steps"].as_array().unwrap().iter().enumerate() {
        assert_eq!(
            outputs[index],
            step["out"].as_str().unwrap(),
            "{name} step {index}"
        );
    }
}

#[test]
fn renderer_repro_a_a_resize_to_fewer_rows_with_committed_lines_writes_the_ts_frames() {
    assert_script_matches(REPRO_SCRIPTS[0]);
}

#[test]
fn renderer_repro_b_a_narrowing_with_committed_window_wide_lines_writes_the_ts_frames() {
    assert_script_matches(REPRO_SCRIPTS[1]);
}

const GENERATED: &str = include_str!("../../../test/golden/generated.json");

const ALLOWED_SGR_CODES: [&str; 17] = [
    "1", "2", "3", "4", "7", "22", "23", "24", "27", "31", "33", "38;5;63", "38;5;111", "39", "49",
    "97", "100",
];

fn sgr_codes(text: &str) -> Vec<String> {
    let mut codes = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("\x1b[") {
        rest = &rest[start + 2..];
        let end = rest
            .find(|c: char| !(c.is_ascii_digit() || c == ';'))
            .unwrap();
        if rest.as_bytes()[end] == b'm' {
            let body = &rest[..end];
            codes.extend(if body.is_empty() {
                vec!["0".to_string()]
            } else {
                body.split(';').map(String::from).collect()
            });
        }
    }
    codes
}

fn merged_extended_codes(codes: &[String]) -> Vec<String> {
    let mut merged = Vec::new();
    let mut at = 0;
    while at < codes.len() {
        if (codes[at] == "38" || codes[at] == "48") && codes.get(at + 1).is_some_and(|c| c == "5") {
            merged.push(codes[at..at + 3].join(";"));
            at += 3;
        } else {
            merged.push(codes[at].clone());
            at += 1;
        }
    }
    merged
}

const CODE_COLOURS: [&str; 9] = [
    "31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111", "39",
];

fn without_code_colour(frame: &str, golden: &str) -> String {
    look::set_color(true);
    let gutter = look::gutter();
    let delimiters: Vec<char> = frame.chars().filter(|c| matches!(c, '\r' | '\n')).collect();
    let parts: Vec<&str> = frame.split(['\r', '\n']).collect();
    let wanted: Vec<&str> = golden.split(['\r', '\n']).collect();
    if parts.len() != wanted.len() {
        return frame.to_string();
    }
    let mut out = String::new();
    for (index, part) in parts.iter().enumerate() {
        let want = wanted[index];
        let on_gutter = want.contains(&gutter);
        let overflow = index >= 2
            && wanted[index - 1].is_empty()
            && wanted[index - 2].contains(&gutter)
            && !want.is_empty()
            && !want.chars().all(|c| look::TABLE_LINE.contains(c))
            && !want.contains(char::from(27u8))
            && !want.starts_with("  ")
            && !want.starts_with(look::ASSISTANT);
        if on_gutter || overflow {
            out.push_str(&CODE_COLOURS.iter().fold(part.to_string(), |text, code| {
                text.replace(&format!("{}[{code}m", char::from(27u8)), "")
            }));
        } else {
            out.push_str(part);
        }
        if let Some(delimiter) = delimiters.get(index) {
            out.push(*delimiter);
        }
    }
    out
}

fn without_code_colour_frames(frames: &[String], golden: &[String]) -> Vec<String> {
    frames
        .iter()
        .zip(golden)
        .map(|(frame, want)| without_code_colour(frame, want))
        .collect()
}

#[test]
fn gen_frames_replays_the_ts_inputs_and_writes_whole_sync_frames_with_only_dl_24_codes() {
    look::set_color(true);
    let golden: Value = serde_json::from_str(GENERATED).unwrap();
    let cases = golden["genFrames"].as_array().unwrap();
    assert_eq!(cases.len(), 200);
    for (index, case) in cases.iter().enumerate() {
        let width = case["width"].as_u64().unwrap() as usize;
        let rows = number(&case["rows"]);
        let bytes = Arc::new(Mutex::new(Vec::new()));
        let window = Arc::new(Mutex::new(Window {
            size: (width as u16, rows),
            narrow_on_next_write: None,
        }));
        let screen = Screen {
            bytes: bytes.clone(),
            window: window.clone(),
        };
        let reader = window.clone();
        let mut renderer = Renderer::new(screen, move || reader.lock().unwrap().size);
        let mut markdown = crate::tui::markdown::Markdown::new();
        let strip = vec![
            look::TABLE_LINE.repeat(width),
            look::PROMPT.to_string(),
            look::TABLE_LINE.repeat(width),
            "status".to_string(),
        ];
        let mut current = Vec::new();
        let mut outputs = Vec::new();
        let mut apply = |commit: &[String], next: Option<&[String]>| {
            if !commit.is_empty() {
                let start = bytes.lock().unwrap().len();
                renderer.commit(commit, &current, None);
                outputs.push(String::from_utf8(bytes.lock().unwrap()[start..].to_vec()).unwrap());
            }
            if let Some(next) = next {
                current = next.to_vec();
                let start = bytes.lock().unwrap().len();
                renderer.set_live(next, None);
                outputs.push(String::from_utf8(bytes.lock().unwrap()[start..].to_vec()).unwrap());
            }
        };
        apply(&[], Some(&strip));
        for piece in strings(&case["pieces"]) {
            let step = markdown.push(&piece, width);
            let next: Vec<String> = step.live.iter().chain(strip.iter()).cloned().collect();
            apply(&step.commit, Some(&next));
        }
        apply(&markdown.end().commit, None);
        apply(&[], Some(&strip));
        let want = strings(&case["outputs"]);
        assert_eq!(outputs.len(), want.len(), "case {index} width {width}");
        let outputs = without_code_colour_frames(&outputs, &want);
        assert_eq!(outputs, want, "case {index} width {width}");
        let written: Vec<&String> = outputs.iter().filter(|out| !out.is_empty()).collect();
        assert!(written.len() > 1, "case {index}");
        for write in &written {
            assert!(
                write.starts_with("\x1b[?2026h") && write.ends_with("\x1b[?2026l"),
                "case {index}"
            );
            assert_eq!(write.matches("\x1b[?2026h").count(), 1, "case {index}");
        }
        let all: String = written.iter().map(|w| w.as_str()).collect();
        assert!(
            !all.contains("\x1b[2J") && !all.contains("\x1b[3J"),
            "case {index}"
        );
        let codes = merged_extended_codes(&sgr_codes(&all));
        let stray: Vec<&String> = codes
            .iter()
            .filter(|code| !ALLOWED_SGR_CODES.contains(&code.as_str()))
            .collect();
        assert!(stray.is_empty(), "case {index}: {stray:?}");
    }
}

macro_rules! script_tests {
    ($($test:ident => $name:literal),* $(,)?) => {
        const NAMED_SCRIPTS: &[&str] = &[$($name),*];
        $(
            #[test]
            fn $test() {
                assert_script_matches($name);
            }
        )*
    };
}

script_tests! {
    script_live_cursor_after_input => "live-cursor-after-input",
    script_commit_above_live => "commit-above-live",
    script_repeated_live => "repeated-live",
    script_wrap_25_at_10 => "wrap-25-at-10",
    script_six_wide_at_10 => "six-wide-at-10",
    script_styled_wrap => "styled-wrap",
    script_taller_than_window => "taller-than-window",
    script_clear_keeps_committed => "clear-keeps-committed",
    script_commit_once => "commit-once",
    script_one_row_changed => "one-row-changed",
    script_grow_at_bottom_of_full_screen => "grow-at-bottom-of-full-screen",
    script_cursor_spots => "cursor-spots",
    script_no_clear_screen_no_reset => "no-clear-screen-no-reset",
    script_paragraph_tokens_100 => "paragraph-tokens-100",
    script_paragraph_tokens_300 => "paragraph-tokens-300",
    script_rewritten_bold_row => "rewritten-bold-row",
    script_rewritten_row_style_not_carried => "rewritten-row-style-not-carried",
    script_growing_styled_line => "growing-styled-line",
    script_cursor_after_wide => "cursor-after-wide",
    script_cursor_on_window_wide_row => "cursor-on-window-wide-row",
    script_commit_unchanged_strip_100 => "commit-unchanged-strip-100",
    script_commit_unchanged_strip_300 => "commit-unchanged-strip-300",
    script_settle_256_foreground => "settle-256-foreground",
    script_settle_foreground_replaced => "settle-foreground-replaced",
    script_settle_all_slots => "settle-all-slots",
    script_settle_closed_span => "settle-closed-span",
    script_pinning_live_height => "pinning-live-height",
    script_pinning_commit_takes_blank => "pinning-commit-takes-blank",
    script_pinning_commit_past_reserve => "pinning-commit-past-reserve",
    script_narrowing_after_commits => "narrowing-after-commits",
    script_narrowing_while_streaming => "narrowing-while-streaming",
    script_taller_and_shorter_window => "taller-and-shorter-window",
}

fn planted_frame(code: &str) -> (String, String) {
    look::set_color(true);
    let esc = char::from(27u8);
    let golden = format!("{esc}[2K  {}code\r{esc}[2K  paragraph", look::gutter());
    let shown = golden
        .replace("code", &format!("{esc}[{code}mcode{esc}[39m"))
        .replace("paragraph", &format!("{esc}[{code}mparagraph{esc}[39m"));
    (golden, shown)
}

#[test]
fn the_frame_allowance_removes_code_colours_on_gutter_segments_only() {
    for code in ["31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111"] {
        let (golden, shown) = planted_frame(code);
        let cleaned = without_code_colour(&shown, &golden);
        assert!(cleaned.contains("code\r"), "{code}");
        assert!(!cleaned.contains(&format!("[{code}mcode")), "{code}");
        assert!(cleaned.contains(&format!("[{code}mparagraph")), "{code}");
    }
}

#[test]
fn the_frame_allowance_keeps_sgr_34_and_sgr_0_on_a_gutter_segment() {
    for code in ["34", "0"] {
        let (golden, shown) = planted_frame(code);
        let cleaned = without_code_colour(&shown, &golden);
        assert!(cleaned.contains(&format!("[{code}mcode")), "{code}");
    }
}

#[test]
fn a_planted_code_outside_a_gutter_segment_still_differs_from_the_golden_frame() {
    let (golden, shown) = planted_frame("32");
    assert_ne!(without_code_colour(&shown, &golden), golden);
}

fn overflow_frames(code: &str) -> (String, String) {
    look::set_color(true);
    let esc = char::from(27u8);
    let golden = format!(
        "{esc}[2K  {}wwww\r\n`\r\n  paragraph\r\n{esc}[2K  {}short\r\n\r\nstray",
        look::gutter(),
        look::gutter()
    );
    let shown = golden
        .replace("\n`", &format!("\n{esc}[{code}m`{esc}[39m"))
        .replace("paragraph", &format!("{esc}[{code}mparagraph{esc}[39m"))
        .replace("stray", &format!("{esc}[{code}mstray{esc}[39m"));
    (golden, shown)
}

#[test]
fn a_colour_on_the_gutterless_overflow_of_a_fenced_row_is_removed() {
    for code in ["31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111"] {
        let (golden, shown) = overflow_frames(code);
        let cleaned = without_code_colour(&shown, &golden);
        assert!(cleaned.contains("\n`\r"), "{code}");
        assert!(cleaned.contains(&format!("[{code}mparagraph")), "{code}");
        assert!(cleaned.contains(&format!("[{code}mstray")), "{code}");
    }
}

#[test]
fn an_overflow_colour_of_sgr_34_stays() {
    let (golden, shown) = overflow_frames("34");
    assert!(without_code_colour(&shown, &golden).contains("[34m`"));
}

#[test]
fn a_planted_code_on_a_row_that_is_not_an_overflow_still_differs_from_the_golden_frame() {
    let (golden, shown) = overflow_frames("32");
    assert_ne!(without_code_colour(&shown, &golden), golden);
}

#[test]
fn a_code_on_the_strip_rule_row_after_a_fence_is_not_removed() {
    look::set_color(true);
    let esc = char::from(27u8);
    let rule = look::TABLE_LINE.repeat(20);
    let golden = format!("{esc}[2K  {}wwww\r\n{rule}", look::gutter());
    for code in ["31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111"] {
        let shown = golden.replace(&rule, &format!("{esc}[{code}m{rule}{esc}[39m"));
        let cleaned = without_code_colour(&shown, &golden);
        assert!(cleaned.contains(&format!("[{code}m{rule}")), "{code}");
        assert_ne!(cleaned, golden, "{code}");
    }
}
