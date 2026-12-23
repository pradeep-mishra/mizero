use super::*;
use crate::tui::look;
use crate::tui::width::text_width;
use serde_json::Value;

const MARKDOWN: &str = include_str!("../../../test/golden/markdown.json");

fn golden() -> Value {
    serde_json::from_str(MARKDOWN).unwrap()
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item.as_str().unwrap().to_string())
        .collect()
}

fn plain(row: &str) -> String {
    let mut out = String::new();
    let mut chars = row.chars().peekable();
    while let Some(character) = chars.next() {
        if character == char::from(27u8) && chars.peek() == Some(&'[') {
            for next in chars.by_ref() {
                if next == 'm' {
                    break;
                }
            }
        } else {
            out.push(character);
        }
    }
    out
}

const CODE_COLOURS: [&str; 9] = [
    "31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111", "39",
];

fn fenced_gutter_row(golden_row: &str) -> bool {
    look::set_color(true);
    golden_row
        .strip_prefix("  ")
        .or_else(|| golden_row.strip_prefix(look::ASSISTANT))
        .is_some_and(|rest| rest.starts_with(&look::gutter()))
}

fn without_code_colour(rows: &[String], golden: &[String]) -> Vec<String> {
    rows.iter()
        .enumerate()
        .map(|(index, row)| {
            if !golden
                .get(index)
                .is_some_and(|want| fenced_gutter_row(want))
            {
                return row.clone();
            }
            CODE_COLOURS.iter().fold(row.clone(), |text, code| {
                text.replace(&format!("{}[{code}m", char::from(27u8)), "")
            })
        })
        .collect()
}

fn marked(text: &str) -> String {
    format!("{}{text}", look::ASSISTANT)
}

fn plains(rows: &[String]) -> Vec<String> {
    rows.iter().map(|row| plain(row)).collect()
}

fn is_gutter_row(plain_row: &str) -> bool {
    plain_row.starts_with(&format!("{}{} ", look::ASSISTANT, look::TABLE_BAR))
        || plain_row.starts_with(&format!("  {} ", look::TABLE_BAR))
}

fn pieces(text: &str, cuts: &[usize]) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut bounds = vec![0];
    bounds.extend_from_slice(cuts);
    bounds.push(chars.len());
    bounds
        .windows(2)
        .map(|pair| chars[pair[0]..pair[1]].iter().collect())
        .collect()
}

fn drain(text: &str, width: usize, cuts: &[usize]) -> (Vec<String>, Vec<Out>) {
    look::set_color(true);
    let mut markdown = Markdown::new();
    let mut outputs: Vec<Out> = pieces(text, cuts)
        .iter()
        .map(|piece| markdown.push(piece, width))
        .collect();
    outputs.push(markdown.end());
    let rows = outputs.iter().flat_map(|out| out.commit.clone()).collect();
    (rows, outputs)
}

fn assert_within(outputs: &[Out], width: usize, context: &str) {
    for out in outputs {
        for row in out.commit.iter().chain(out.live.iter()) {
            assert!(
                text_width(row) <= width,
                "{context}: row wider than {width}: {}",
                plain(row)
            );
        }
    }
}

fn check_reply(name: &str) {
    let golden = golden();
    let reply = golden["replies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|reply| reply["name"] == name)
        .unwrap_or_else(|| panic!("no golden reply {name}"));
    let text = reply["text"].as_str().unwrap();
    let length = text.chars().count();
    for entry in reply["widths"].as_array().unwrap() {
        let width = entry["width"].as_u64().unwrap() as usize;
        let want = strings(&entry["rows"]);
        let context = format!("{name} width {width}");

        look::set_color(true);
        let mut markdown = Markdown::new();
        let pushed = markdown.push(text, width);
        assert_eq!(
            without_code_colour(&pushed.commit, &strings(&entry["push"]["commit"])),
            strings(&entry["push"]["commit"]),
            "{context} push commit"
        );
        assert_eq!(
            without_code_colour(&pushed.live, &strings(&entry["push"]["live"])),
            strings(&entry["push"]["live"]),
            "{context} push live"
        );
        let ended = markdown.end();
        assert_eq!(
            without_code_colour(&ended.commit, &strings(&entry["end"]["commit"])),
            strings(&entry["end"]["commit"]),
            "{context} end commit"
        );
        assert!(ended.live.is_empty(), "{context} end live");

        let every: Vec<usize> = (1..length).collect();
        let (rows, outputs) = drain(text, width, &every);
        assert_eq!(
            without_code_colour(&rows, &want),
            want,
            "{context} single characters"
        );
        assert_within(&outputs, width, &format!("{context} single characters"));

        for at in 1..length {
            let (rows, outputs) = drain(text, width, &[at]);
            assert_eq!(
                without_code_colour(&rows, &want),
                want,
                "{context} cut at {at}"
            );
            assert_within(&outputs, width, &format!("{context} cut at {at}"));
        }
    }
}

macro_rules! replies {
    ($($test:ident => $name:expr,)*) => {
        $(
            #[test]
            fn $test() {
                check_reply($name);
            }
        )*

        const REPLIES: &[&str] = &[$($name),*];
    };
}

replies! {
    paragraph_wraps => "paragraph-wraps",
    words_wrap_at_spaces => "words-wrap-at-spaces",
    word_400_chars => "word-400-chars",
    long_word_after_short_words => "long-word-after-short-words",
    only_spaces => "only-spaces",
    blank_row_between_blocks => "blank-row-between-blocks",
    many_blank_lines => "many-blank-lines",
    whitespace_blank_lines => "whitespace-blank-lines",
    leading_and_trailing_blanks => "leading-and-trailing-blanks",
    bold_italic_code => "bold-italic-code",
    styled_everything => "styled-everything",
    link_with_address => "link-with-address",
    link_text_is_address => "link-text-is-address",
    headings => "headings",
    heading_mid => "heading-mid",
    heading_tight => "heading-tight",
    lists_nested => "lists-nested",
    list_ordered => "list-ordered",
    list_wrapped => "list-wrapped",
    list_paren_ordered => "list-paren-ordered",
    list_star_and_plus => "list-star-and-plus",
    fence_with_language => "fence-with-language",
    fence_wrapped => "fence-wrapped",
    fence_open => "fence-open",
    fence_open_with_newline => "fence-open-with-newline",
    fence_first => "fence-first",
    fence_only => "fence-only",
    fence_indented_code => "fence-indented-code",
    fence_long_word => "fence-long-word",
    marker_open_bold => "marker-open-bold",
    marker_open_code => "marker-open-code",
    marker_star_arithmetic => "marker-star-arithmetic",
    marker_orphan_closer => "marker-orphan-closer",
    marker_open_em_orphan => "marker-open-em-orphan",
    marker_code_across_lines => "marker-code-across-lines",
    marker_glob => "marker-glob",
    marker_escaped_stars => "marker-escaped-stars",
    marker_intraword => "marker-intraword",
    marker_three_lines => "marker-three-lines",
    marker_bullet_with_star => "marker-bullet-with-star",
    marker_www_autolink => "marker-www-autolink",
    marker_u2e3a => "marker-u2e3a",
    pipe_in_paragraph => "pipe-in-paragraph",
    controls_esc_cr => "controls-esc-cr",
    controls_crlf => "controls-crlf",
    controls_tab_bel => "controls-tab-bel",
    controls_in_fence => "controls-in-fence",
    controls_in_heading => "controls-in-heading",
    controls_in_list => "controls-in-list",
    controls_in_table => "controls-in-table",
    commit_rule_text => "commit-rule-text",
    live_width_text => "live-width-text",
    table_small => "table-small",
    table_styled_cells => "table-styled-cells",
    table_one_column => "table-one-column",
    table_only => "table-only",
    table_shrinks => "table-shrinks",
    table_wrapped_cell => "table-wrapped-cell",
    table_wide_cell => "table-wide-cell",
    table_longest_word => "table-longest-word",
    table_forced_narrow => "table-forced-narrow",
    table_between_blocks => "table-between-blocks",
    table_then_text_no_gap => "table-then-text-no-gap",
    table_aligned_delimiters => "table-aligned-delimiters",
    table_delimiter_no_edge_pipes => "table-delimiter-no-edge-pipes",
    table_short_row => "table-short-row",
    table_long_row => "table-long-row",
    table_cjk => "table-cjk",
    table_two_tables => "table-two-tables",
    table_header_only => "table-header-only",
    table_header_only_then_text => "table-header-only-then-text",
    table_header_only_styled => "table-header-only-styled",
    table_without_leading_pipes => "table-without-leading-pipes",
    table_indented => "table-indented",
    table_half_sent_last_row => "table-half-sent-last-row",
    table_half_sent_no_trailing_pipe => "table-half-sent-no-trailing-pipe",
    table_in_fence => "table-in-fence",
    split_reply => "split-reply",
    emoji_and_cjk => "emoji-and-cjk",
    emoji_wrap => "emoji-wrap",
    cjk_wrap => "cjk-wrap",
    combining_and_zwj => "combining-and-zwj",
    long_link_address => "long-link-address",
    long_bold_run => "long-bold-run",
    long_code_run => "long-code-run",
    heading_wrapped => "heading-wrapped",
    nested_three_deep_list => "nested-three-deep-list",
    list_with_inline => "list-with-inline",
    blank_between_list_items => "blank-between-list-items",
    paragraph_then_list_then_paragraph => "paragraph-then-list-then-paragraph",
    fence_then_text_tight => "fence-then-text-tight",
    no_trailing_newline => "no-trailing-newline",
    single_newline => "single-newline",
    empty => "empty",
}

#[test]
fn every_golden_reply_is_a_named_test() {
    let golden = golden();
    let names: Vec<&str> = golden["replies"]
        .as_array()
        .unwrap()
        .iter()
        .map(|reply| reply["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, REPLIES);
    assert_eq!(golden["widths"], serde_json::json!([20, 40, 100, 300]));
}

fn check_script(name: &str) {
    let golden = golden();
    let script = golden["scripts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|script| script["name"] == name)
        .unwrap_or_else(|| panic!("no golden script {name}"));
    look::set_color(true);
    let mut markdown = Markdown::new();
    let steps = script["steps"].as_array().unwrap();
    let outputs = script["outputs"].as_array().unwrap();
    assert_eq!(steps.len(), outputs.len());
    for (index, (step, want)) in steps.iter().zip(outputs).enumerate() {
        let out = match step[0].as_str().unwrap() {
            "push" => markdown.push(
                step[1].as_str().unwrap(),
                step[2].as_u64().unwrap() as usize,
            ),
            "end" => markdown.end(),
            other => panic!("unknown step {other}"),
        };
        assert_eq!(
            without_code_colour(&out.commit, &strings(&want["commit"])),
            strings(&want["commit"]),
            "{name} step {index} commit"
        );
        assert_eq!(
            without_code_colour(&out.live, &strings(&want["live"])),
            strings(&want["live"]),
            "{name} step {index} live"
        );
    }
}

macro_rules! scripts {
    ($($test:ident => $name:expr,)*) => {
        $(
            #[test]
            fn $test() {
                check_script($name);
            }
        )*

        const SCRIPTS: &[&str] = &[$($name),*];
    };
}

scripts! {
    commit_rule => "commit-rule",
    open_fence => "open-fence",
    narrower_window => "narrower-window",
    table_lines_stay_live => "table-lines-stay-live",
    header_before_delimiter => "header-before-delimiter",
    header_only_end_first => "header-only-end-first",
    table_fits_ending_push => "table-fits-ending-push",
    indented_table_chunks => "indented-table-chunks",
    orphan_closer => "orphan-closer",
    bold_open_then_line => "bold-open-then-line",
    fence_open_live => "fence-open-live",
    width_change_mid_table => "width-change-mid-table",
    blank_line_pending => "blank-line-pending",
    end_twice => "end-twice",
}

#[test]
fn every_golden_script_is_a_named_test() {
    let golden = golden();
    let names: Vec<&str> = golden["scripts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|script| script["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, SCRIPTS);
}

fn whole(text: &str, width: usize) -> (Vec<String>, Vec<String>) {
    let (rows, outputs) = drain(text, width, &[]);
    (rows, outputs.last().unwrap().live.clone())
}

#[test]
fn a_400_character_word_at_20_columns_breaks_18_per_row_and_loses_nothing() {
    let text = format!("{}\n", "x".repeat(400));
    let (rows, live) = whole(&text, 20);
    assert!(live.is_empty());
    let shown = plains(&rows);
    assert_eq!(shown.len(), 23);
    assert_eq!(shown[0], format!("{}{}", look::ASSISTANT, "x".repeat(18)));
    for row in &shown[1..22] {
        assert_eq!(*row, format!("  {}", "x".repeat(18)));
    }
    let letters: usize = shown.iter().map(|row| row.matches('x').count()).sum();
    assert_eq!(letters, 400);
    for row in &rows {
        assert!(text_width(row) <= 20);
    }
}

#[test]
fn a_fence_left_open_keeps_the_gutter_live_and_then_committed() {
    look::set_color(true);
    let mut markdown = Markdown::new();
    let out = markdown.push("intro\n\n```\nopen line\nlast bit", 40);
    let shown: Vec<String> = plains(&out.commit)
        .into_iter()
        .chain(plains(&out.live))
        .collect();
    assert!(
        shown.contains(&format!("  {} last bit", look::TABLE_BAR)),
        "{shown:?}"
    );
    let end = markdown.end();
    assert!(plains(&end.commit).contains(&format!("  {} last bit", look::TABLE_BAR)));
    assert!(end.live.is_empty());
}

#[test]
fn a_pipe_in_a_paragraph_line_is_plain_text_not_a_table() {
    let (rows, _) = whole("a | b | c\nnext\n", 40);
    assert_eq!(plains(&rows), [marked("a | b | c"), "  next".to_string()]);
}

#[test]
fn a_table_whose_last_row_is_half_sent_lexes_as_a_row() {
    look::set_color(true);
    let mut markdown = Markdown::new();
    let mut committed = Vec::new();
    for delta in ["intro\n\n", "| a | b |\n", "|---|---|\n"] {
        committed.extend(markdown.push(delta, 40).commit);
    }
    let out = markdown.push("| 1 | 2 |\n| 3 | ", 40);
    committed.extend(out.commit);
    let live = plains(&out.live).join("\n");
    assert!(live.contains(look::TABLE_TL), "{live}");
    assert!(live.contains('1'));
    let boxed = |text: &str| {
        text.chars().any(|c| {
            [
                look::TABLE_TL,
                look::TABLE_TM,
                look::TABLE_TR,
                look::TABLE_ML,
                look::TABLE_MM,
                look::TABLE_MR,
                look::TABLE_BL,
                look::TABLE_BM,
                look::TABLE_BR,
            ]
            .iter()
            .any(|glyph| glyph.contains(c))
        })
    };
    assert!(!boxed(&plains(&committed).join("\n")));
}

#[test]
fn a_table_that_ends_before_its_delimiter_row_commits_as_paragraph_text() {
    look::set_color(true);
    let mut markdown = Markdown::new();
    let first = markdown.push("| a | b |\n| c | d |\n", 40);
    assert!(first.commit.is_empty());
    assert!(plains(&first.live).join("\n").contains("| a | b |"));
    let next = markdown.push("next", 40);
    assert_eq!(
        plains(&next.commit),
        [marked("| a | b |"), "  | c | d |".to_string()]
    );
    let (rows, live) = whole("| a | b |\n", 40);
    assert_eq!(plains(&rows), [marked("| a | b |")]);
    assert!(live.is_empty());
}

#[test]
fn a_source_line_commits_only_after_the_next_line_has_begun() {
    look::set_color(true);
    let mut markdown = Markdown::new();
    let steps: [(&str, Vec<String>, Vec<String>); 4] = [
        ("one", vec![], vec![marked("one")]),
        ("\n", vec![], vec![marked("one")]),
        ("tw", vec![marked("one")], vec!["  tw".to_string()]),
        (
            "o\nthree",
            vec!["  two".to_string()],
            vec!["  three".to_string()],
        ),
    ];
    for (delta, commit, live) in steps {
        let out = markdown.push(delta, 40);
        assert_eq!(plains(&out.commit), commit, "{delta:?}");
        assert_eq!(plains(&out.live), live, "{delta:?}");
    }
    let end = markdown.end();
    assert_eq!(plains(&end.commit), ["  three"]);
    assert!(end.live.is_empty());
}

#[test]
fn escape_controls_equals_the_ts_text_for_every_golden_text() {
    for case in golden()["controls"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(
            escape_controls(text),
            case["out"].as_str().unwrap(),
            "{text:?}"
        );
    }
}

#[test]
fn the_golden_controls_include_esc_lone_cr_bel_and_tab() {
    let golden = golden();
    let texts: Vec<&str> = golden["controls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| case["text"].as_str().unwrap())
        .collect();
    for text in ["\x1b", "\r", "\x07", "\t"] {
        assert!(texts.contains(&text), "{text:?}");
    }
}

#[test]
fn gen_split_replays_the_ts_inputs_and_agrees_with_the_ts_rows() {
    let golden = golden();
    let cases = golden["genSplit"].as_array().unwrap();
    assert_eq!(cases.len(), 200);
    for (index, case) in cases.iter().enumerate() {
        let src = case["src"].as_str().unwrap();
        let width = case["width"].as_u64().unwrap() as usize;
        let cuts: Vec<usize> = case["cuts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|cut| cut.as_u64().unwrap() as usize)
            .collect();
        assert_eq!(
            src.chars().count(),
            src.encode_utf16().count(),
            "case {index}"
        );
        let want = strings(&case["rows"]);
        let (whole_rows, _) = drain(src, width, &[]);
        assert_eq!(
            without_code_colour(&whole_rows, &want),
            want,
            "case {index} width {width} whole"
        );
        let (split_rows, outputs) = drain(src, width, &cuts);
        assert_eq!(
            without_code_colour(&split_rows, &want),
            want,
            "case {index} width {width} cuts {cuts:?}"
        );
        assert!(outputs.last().unwrap().live.is_empty(), "case {index}");
        for row in plains(&split_rows).iter().filter(|row| !is_gutter_row(row)) {
            assert!(
                !row.contains("**") && !row.contains('`') && !row.contains("|---|"),
                "case {index}: {row}"
            );
        }
    }
}

#[test]
fn gen_wrap_replays_the_ts_inputs_and_agrees_with_the_ts_rows() {
    let golden = golden();
    let cases = golden["genWrap"].as_array().unwrap();
    assert_eq!(cases.len(), 200);
    for (index, case) in cases.iter().enumerate() {
        let src = case["src"].as_str().unwrap();
        let width = case["width"].as_u64().unwrap() as usize;
        let cuts: Vec<usize> = case["cuts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|cut| cut.as_u64().unwrap() as usize)
            .collect();
        let words = strings(&case["words"]);
        let (rows, outputs) = drain(src, width, &cuts);
        assert_eq!(rows, strings(&case["rows"]), "case {index} width {width}");
        assert_within(&outputs, width, &format!("case {index}"));
        let tokens: Vec<String> = plains(&rows)
            .iter()
            .flat_map(|row| row.split_whitespace().map(String::from).collect::<Vec<_>>())
            .filter(|token| token != look::ASSISTANT.trim())
            .collect();
        assert_eq!(tokens.concat(), words.concat(), "case {index}");
    }
}

#[test]
fn narrow_windows_with_wide_characters_equal_the_ts_rows() {
    let golden = golden();
    let cases = golden["narrow"].as_array().unwrap();
    assert!(cases.len() >= 50);
    for case in cases {
        let width = case["width"].as_u64().unwrap() as usize;
        let name = case["name"].as_str().unwrap();
        let text = case["text"].as_str().unwrap();
        let (rows, _) = drain(text, width, &[]);
        let want = strings(&case["rows"]);
        assert_eq!(
            without_code_colour(&rows, &want),
            want,
            "{name} width {width}"
        );
    }
}

#[test]
fn a_wide_character_in_a_column_shrunk_to_one_cell_gets_no_extra_space() {
    look::set_color(true);
    let (rows, _) = drain("| \u{5b57} | b | c | d |\n|---|---|---|---|\n", 17, &[]);
    let shown = plains(&rows);
    assert_eq!(
        shown[2],
        format!(
            "  {}\u{5b57} {}   {}   {}   {}",
            look::TABLE_BAR,
            look::TABLE_BAR,
            look::TABLE_BAR,
            look::TABLE_BAR,
            look::TABLE_BAR
        )
    );
}

#[test]
fn gen_markers_replays_the_ts_inputs_with_no_stray_escape_or_colour_outside_the_allowed_set() {
    let golden = golden();
    let allowed = [
        "1", "2", "3", "4", "22", "23", "24", "38;5;63", "38;5;111", "39",
    ];
    look::set_color(true);
    let red_open = look::red("x").split('x').next().unwrap().to_string();
    let cases = golden["genSplit"].as_array().unwrap();
    assert_eq!(cases.len(), 200);
    for (index, case) in cases.iter().enumerate() {
        let width = case["width"].as_u64().unwrap() as usize;
        let src = case["src"].as_str().unwrap();
        let (rows, _) = drain(src, width, &[]);
        let joined = without_code_colour(&rows, &strings(&case["rows"])).concat();
        assert!(!joined.contains(red_open.as_str()), "case {index}");
        let mut rest = joined.as_str();
        while let Some(start) = rest.find("\x1b[") {
            rest = &rest[start + 2..];
            let end = rest.find('m').expect("escape without an m");
            let parts: Vec<&str> = rest[..end].split(';').collect();
            let mut at = 0;
            while at < parts.len() {
                let code = if parts[at] == "38" {
                    at += 3;
                    parts[at - 3..at].join(";")
                } else {
                    at += 1;
                    parts[at - 1].to_string()
                };
                assert!(allowed.contains(&code.as_str()), "case {index}: {code}");
            }
            rest = &rest[end..];
        }
        assert_eq!(
            joined.matches('\x1b').count(),
            joined.matches("\x1b[").count(),
            "case {index}"
        );
    }
}

fn planted(row: &str, code: &str) -> String {
    let esc = char::from(27u8);
    format!("{esc}[{code}m{row}{esc}[39m")
}

fn split_reply_rows() -> Vec<String> {
    let golden = golden();
    let reply = golden["replies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|reply| reply["name"] == "split-reply")
        .unwrap();
    strings(&reply["widths"][1]["rows"])
}

#[test]
fn the_allowance_removes_code_colours_on_fenced_rows_only() {
    let rows = split_reply_rows();
    assert_eq!(rows.iter().filter(|row| fenced_gutter_row(row)).count(), 4);
    for (index, row) in rows.iter().enumerate() {
        for code in ["31", "32", "33", "35", "36", "90", "38;5;63", "38;5;111"] {
            let mut shown = rows.clone();
            shown[index] = planted(row, code);
            let cleaned = without_code_colour(&shown, &rows);
            if fenced_gutter_row(row) {
                assert_eq!(cleaned, rows, "row {index} code {code}");
            } else {
                assert_ne!(cleaned, rows, "row {index} code {code}");
            }
        }
    }
}

#[test]
fn the_allowance_never_removes_sgr_34_or_sgr_0_even_on_a_fenced_row() {
    let rows = split_reply_rows();
    let index = rows.iter().position(|row| fenced_gutter_row(row)).unwrap();
    for code in ["34", "0", "94"] {
        let mut shown = rows.clone();
        shown[index] = planted(&rows[index], code);
        assert_ne!(without_code_colour(&shown, &rows), rows, "code {code}");
    }
}

#[test]
fn a_planted_code_on_a_paragraph_row_fails_the_golden_comparison() {
    let golden = golden();
    let reply = golden["replies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|reply| reply["name"] == "paragraph-wraps")
        .unwrap();
    let want = strings(&reply["widths"][1]["rows"]);
    assert_eq!(without_code_colour(&want, &want), want);
    let mut shown = want.clone();
    shown[0] = planted(&want[0], "32");
    assert_ne!(without_code_colour(&shown, &want), want);
}

fn colours() {
    look::set_color(true);
    look::set_background(1.0);
}

fn span(code: &str, text: &str) -> String {
    let esc = char::from(27u8);
    format!("{esc}[{code}m{text}{esc}[39m")
}

fn grey(text: &str) -> String {
    span("90", text)
}

fn green(text: &str) -> String {
    span("32", text)
}

fn yellow(text: &str) -> String {
    span("33", text)
}

fn magenta(text: &str) -> String {
    span("35", text)
}

fn blue(text: &str) -> String {
    span("38;5;63", text)
}

fn cyan(text: &str) -> String {
    span("36", text)
}

fn red(text: &str) -> String {
    span("31", text)
}

fn code_row(content: &str) -> String {
    colours();
    format!("  {}{content}", look::gutter())
}

fn reply_with(info: &str, lines: &[&str]) -> String {
    format!("intro\n\n```{info}\n{}\n```\n\nafter\n", lines.join("\n"))
}

fn rows_of_block(content: &[String]) -> Vec<String> {
    let mut rows = vec![marked("intro"), String::new()];
    rows.extend(content.iter().map(|line| code_row(line)));
    rows.push(String::new());
    rows.push("  after".to_string());
    rows
}

fn colour_open_at_end(row: &str) -> bool {
    let mut open = false;
    let mut rest = row;
    while let Some(start) = rest.find("\x1b[") {
        rest = &rest[start + 2..];
        let end = rest.find('m').unwrap();
        match &rest[..end] {
            "31" | "32" | "33" | "35" | "36" | "90" | "38;5;63" | "38;5;111" => open = true,
            "39" => open = false,
            _ => {}
        }
        rest = &rest[end..];
    }
    open
}

fn assert_coloured_rows_are_closed_and_gutter_first(rows: &[String], context: &str) {
    colours();
    for row in rows.iter().filter(|row| fenced_gutter_row(row)) {
        assert!(
            row.starts_with(&format!("  {}", look::gutter()))
                || row.starts_with(&format!("{}{}", look::ASSISTANT, look::gutter())),
            "{context}: a colour before the gutter: {row:?}"
        );
        assert!(
            !colour_open_at_end(row),
            "{context}: colour open at the end: {row:?}"
        );
    }
}

fn check_language(info: &str, source: &[&str], content: Vec<String>) {
    colours();
    let reply = reply_with(info, source);
    let (rows, _) = drain(&reply, 100, &[]);
    assert_eq!(rows, rows_of_block(&content), "{info:?} at 100");
    for width in [20, 40, 100] {
        let (rows, _) = drain(&reply, width, &[]);
        assert_coloured_rows_are_closed_and_gutter_first(&rows, &format!("{info:?} at {width}"));
        let shown: String = plains(&rows)
            .iter()
            .filter(|row| is_gutter_row(row))
            .map(|row| {
                row.split_once(&format!("{} ", look::TABLE_BAR))
                    .unwrap()
                    .1
                    .replace(' ', "")
            })
            .collect();
        assert_eq!(
            shown,
            source
                .concat()
                .replace(char::from(27u8), "^[")
                .replace(' ', ""),
            "{info:?} at {width}"
        );
    }
}

#[test]
fn a_rust_block_has_its_exact_rows_with_codes() {
    check_language(
        "rust",
        &[
            "fn main() {",
            "    let n = 30; // count",
            "    println!(\"hi {}\", Some(n));",
            "}",
        ],
        vec![
            format!("{} {}() {{", magenta("fn"), blue("main")),
            format!(
                "    {} n = {}; {}",
                magenta("let"),
                yellow("30"),
                grey("// count")
            ),
            format!("    println!({}, {}(n));", green("\"hi {}\""), cyan("Some")),
            "}".to_string(),
        ],
    );
}

#[test]
fn a_python_block_has_its_exact_rows_with_codes() {
    check_language(
        "python",
        &[
            "def add(a, b):",
            "    # sum",
            "    return a + 1.5 if True else None",
        ],
        vec![
            format!("{} {}(a, b):", magenta("def"), blue("add")),
            format!("    {}", grey("# sum")),
            format!(
                "    {} a + {} {} {} {} {}",
                magenta("return"),
                yellow("1.5"),
                magenta("if"),
                cyan("True"),
                magenta("else"),
                magenta("None")
            ),
        ],
    );
}

#[test]
fn a_javascript_block_with_a_backtick_string_and_a_block_comment_over_lines() {
    check_language(
        "js",
        &["const s = `a", "b ${x}`; /* note", "more */ let y = 2;"],
        vec![
            format!("{} s = {}", magenta("const"), green("`a")),
            format!("{}; {}", green("b ${x}`"), grey("/* note")),
            format!(
                "{} {} y = {};",
                grey("more */"),
                magenta("let"),
                yellow("2")
            ),
        ],
    );
}

#[test]
fn a_shell_block_has_its_exact_rows_with_codes() {
    check_language(
        "sh",
        &["# build", "echo \"done\" --release", "ls --all 2>&1"],
        vec![
            grey("# build"),
            format!("echo {} --release", green("\"done\"")),
            format!("ls --all {}>&{}", yellow("2"), yellow("1")),
        ],
    );
}

#[test]
fn a_sql_block_has_its_exact_rows_with_codes() {
    check_language(
        "sql",
        &["-- users", "SELECT name FROM users WHERE id = 7;"],
        vec![
            grey("-- users"),
            format!("SELECT name FROM users WHERE id = {};", yellow("7")),
        ],
    );
}

#[test]
fn an_unnamed_block_has_its_exact_rows_with_codes() {
    check_language(
        "",
        &["Total: 12 items, 'quoted'"],
        vec![format!(
            "{}: {} items, {}",
            cyan("Total"),
            yellow("12"),
            green("'quoted'")
        )],
    );
}

#[test]
fn ansi_bytes_in_a_block_show_as_caret_text_and_the_visible_text_is_scanned() {
    let esc = char::from(27u8);
    let line = format!("{esc}[31mraw{esc}[0m");
    check_language(
        "",
        &[&line],
        vec![format!("^[[{}^[[{}", yellow("31mraw"), yellow("0m"))],
    );
}

#[test]
fn a_long_string_at_20_columns_wraps_into_rows_that_each_carry_and_close_the_colour() {
    colours();
    let reply = reply_with("", &["s = \"aaa bbb ccc ddd eee fff ggg hhh\""]);
    let (rows, _) = drain(&reply, 20, &[]);
    assert_eq!(
        rows,
        rows_of_block(&[
            format!("s = {}", green("\"aaa bbb ccc")),
            green("ddd eee fff ggg"),
            green("hhh\""),
        ])
    );
}

fn diff_rows(info: &str, source: &[&str], content: Vec<String>) {
    colours();
    let (rows, _) = drain(&reply_with(info, source), 100, &[]);
    assert_eq!(rows, rows_of_block(&content), "{info:?}");
}

#[test]
fn a_block_with_the_info_word_diff_is_coloured_by_line() {
    diff_rows(
        "diff",
        &[
            "--- a/x",
            "+++ b/x",
            "@@ -1 +1 @@",
            "-let a",
            "+let b",
            " ctx",
        ],
        vec![
            red("--- a/x"),
            green("+++ b/x"),
            cyan("@@ -1 +1 @@"),
            red("-let a"),
            green("+let b"),
            " ctx".to_string(),
        ],
    );
}

#[test]
fn a_block_whose_first_line_starts_with_a_hunk_mark_is_a_diff() {
    diff_rows(
        "",
        &["@@ -1 +1 @@", "+x", "-y", "z"],
        vec![cyan("@@ -1 +1 @@"), green("+x"), red("-y"), "z".to_string()],
    );
}

#[test]
fn a_block_whose_first_line_is_diff_git_is_a_diff() {
    diff_rows(
        "",
        &["diff --git a/f b/f", "+x"],
        vec!["diff --git a/f b/f".to_string(), green("+x")],
    );
}

#[test]
fn a_block_that_starts_with_dashes_and_no_info_word_gets_token_colours() {
    diff_rows(
        "",
        &["--- a/x", "+1"],
        vec!["--- a/x".to_string(), format!("+{}", yellow("1"))],
    );
}

#[test]
fn a_rust_block_with_plus_and_minus_lines_gets_no_diff_colours() {
    diff_rows(
        "rust",
        &["+ let x", "-1"],
        vec![
            format!("+ {} x", magenta("let")),
            format!("-{}", yellow("1")),
        ],
    );
}

#[test]
fn text_after_the_closing_fence_and_the_next_block_carry_no_colour_from_an_open_string() {
    colours();
    let reply = "intro\n\n```\nlet q = `open\n```\ntext let 1\n\n```\nplain words 1\n```\n";
    let (rows, _) = drain(reply, 100, &[]);
    assert_eq!(
        rows,
        [
            marked("intro"),
            String::new(),
            code_row(&format!("{} q = {}", magenta("let"), green("`open"))),
            String::new(),
            "  text let 1".to_string(),
            String::new(),
            code_row(&format!("plain words {}", yellow("1"))),
        ]
    );
}

#[test]
fn an_unclosed_fence_ends_coloured_as_far_as_it_went() {
    colours();
    let (rows, outputs) = drain("intro\n\n```\nlet a = 1 // c\nfoo(2)", 100, &[]);
    assert_eq!(
        rows,
        [
            marked("intro"),
            String::new(),
            code_row(&format!(
                "{} a = {} {}",
                magenta("let"),
                yellow("1"),
                grey("// c")
            )),
            code_row(&format!("{}({})", blue("foo"), yellow("2"))),
        ]
    );
    assert!(outputs.last().unwrap().live.is_empty());
}

#[test]
fn an_empty_block_and_a_block_of_blank_lines_are_the_rows_of_22f8391() {
    colours();
    let gutter_row = format!("  {}", look::gutter());
    let cases: [(&str, Vec<String>); 3] = [
        (
            "intro\n\n```\n```\n\nafter\n",
            vec![marked("intro"), String::new(), "  after".to_string()],
        ),
        (
            "intro\n\n```\n\n\n```\n\nafter\n",
            vec![
                marked("intro"),
                String::new(),
                gutter_row.clone(),
                gutter_row.clone(),
                String::new(),
                "  after".to_string(),
            ],
        ),
        (
            "intro\n\n```\n   \n\t\n```\n\nafter\n",
            vec![
                marked("intro"),
                String::new(),
                format!("{gutter_row}   "),
                format!("{gutter_row}  "),
                String::new(),
                "  after".to_string(),
            ],
        ),
    ];
    for (reply, want) in cases {
        for width in [20, 40, 100] {
            let (rows, _) = drain(reply, width, &[]);
            assert_eq!(rows, want, "{reply:?} at {width}");
        }
    }
}

fn mixed_reply() -> String {
    [
        "intro\n\n```rust\nfn main() {\n    let n = 30; // count\n    println!(\"hi {}\", Some(n));\n}\n```\n\n",
        "```js\nconst s = `a\nb ${x}`; /* note\nmore */ let y = 2;\n```\n\n",
        "```python\ndef add(a, b):\n    # sum\n    return a + 1.5 if True else None\n```\n\n",
        "```sh\n# build\necho \"done\" --release\n```\n\n",
        "```diff\n@@ -1 +1 @@\n-let a\n+let b\n```\n\n",
        "```\nlet s = \"aaa bbb ccc ddd eee fff ggg hhh\" // tail\n```\n\nafter let 1\n",
    ]
    .concat()
}

#[test]
fn a_reply_cut_at_every_character_position_equals_the_whole_reply_rows_and_codes() {
    colours();
    let reply = mixed_reply();
    let length = reply.chars().count();
    for width in [20, 40] {
        let (whole, _) = drain(&reply, width, &[]);
        assert_coloured_rows_are_closed_and_gutter_first(&whole, &format!("whole at {width}"));
        for at in 1..length {
            let (rows, _) = drain(&reply, width, &[at]);
            assert_eq!(rows, whole, "width {width} cut at {at}");
        }
    }
}

#[test]
fn a_reply_cut_at_forty_seeded_random_multi_chunk_points_equals_the_whole_reply() {
    colours();
    let reply = mixed_reply();
    let length = reply.chars().count();
    let mut state: u64 = 12345;
    let mut next = move || {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (state >> 33) as usize
    };
    for width in [20, 40, 100] {
        let (whole, _) = drain(&reply, width, &[]);
        for case in 0..40 {
            let count = 2 + next() % 7;
            let mut cuts: Vec<usize> = (0..count).map(|_| 1 + next() % (length - 1)).collect();
            cuts.sort_unstable();
            cuts.dedup();
            let (rows, outputs) = drain(&reply, width, &cuts);
            assert_eq!(rows, whole, "width {width} case {case} cuts {cuts:?}");
            assert!(outputs.last().unwrap().live.is_empty());
        }
    }
}

#[test]
fn a_live_code_row_cut_at_40_columns_rewraps_at_100_and_committed_rows_keep_their_wrap() {
    colours();
    let mut markdown = Markdown::new();
    let first = markdown.push(
        "intro\n\n```\nlet s = \"aaa bbb ccc ddd eee fff ggg hhh",
        40,
    );
    assert_eq!(first.commit, [marked("intro")]);
    assert_eq!(
        first.live,
        [
            String::new(),
            code_row(&format!(
                "{} s = {}",
                magenta("let"),
                green("\"aaa bbb ccc ddd eee fff ggg")
            )),
            code_row(&green("hhh")),
        ]
    );
    let widened = markdown.push("", 100);
    assert_eq!(
        widened.live,
        [
            String::new(),
            code_row(&format!(
                "{} s = {}",
                magenta("let"),
                green("\"aaa bbb ccc ddd eee fff ggg hhh")
            ))
        ]
    );
}

#[test]
fn committed_code_rows_keep_their_40_column_wrap_after_the_window_widens() {
    colours();
    let mut markdown = Markdown::new();
    let first = markdown.push(
        "intro\n\n```\nlet s = \"aaa bbb ccc ddd eee fff ggg hhh\"\nx",
        40,
    );
    let second = markdown.push(" 1\n```\n", 100);
    let ended = markdown.end();
    let rows: Vec<String> = first
        .commit
        .iter()
        .chain(&second.commit)
        .chain(&ended.commit)
        .cloned()
        .collect();
    assert_eq!(
        rows,
        [
            marked("intro"),
            String::new(),
            code_row(&format!(
                "{} s = {}",
                magenta("let"),
                green("\"aaa bbb ccc ddd eee fff ggg")
            )),
            code_row(&green("hhh\"")),
            code_row(&format!("x {}", yellow("1"))),
        ]
    );
}

#[test]
fn with_colour_off_the_block_rows_are_the_golden_rows_without_any_code() {
    if std::env::var_os("MIZERO_MARKDOWN_OFF_CHILD").is_some() {
        let golden = golden();
        let mut checked = 0;
        for reply in golden["replies"].as_array().unwrap() {
            let text = reply["text"].as_str().unwrap();
            if !text.contains("```") {
                continue;
            }
            for entry in reply["widths"].as_array().unwrap() {
                let width = entry["width"].as_u64().unwrap() as usize;
                let mut markdown = Markdown::new();
                let mut rows = markdown.push(text, width).commit;
                rows.extend(markdown.end().commit);
                assert_eq!(
                    rows,
                    plains(&strings(&entry["rows"])),
                    "{} at {width}",
                    reply["name"]
                );
                checked += 1;
            }
        }
        assert!(checked >= 40, "{checked}");
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "tui::markdown::tests::with_colour_off_the_block_rows_are_the_golden_rows_without_any_code",
            "--test-threads=1",
        ])
        .env("MIZERO_MARKDOWN_OFF_CHILD", "1")
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{text}");
    assert!(text.contains("1 passed"), "{text}");
}

#[test]
fn an_indented_jsdoc_block_keeps_its_indent_once_with_the_comment_coloured_after_it() {
    check_language(
        "js",
        &["/**", " * Adds two numbers.", " * @param a", " */"],
        vec![
            grey("/**"),
            format!(" {}", grey("* Adds two numbers.")),
            format!(" {}", grey("* @param a")),
            format!(" {}", grey("*/")),
        ],
    );
}

#[test]
fn an_indented_line_under_a_carried_backtick_string_keeps_its_indent_once() {
    check_language(
        "js",
        &["const s = `top", "    indented text", "    end`; x"],
        vec![
            format!("{} s = {}", magenta("const"), green("`top")),
            format!("    {}", green("indented text")),
            format!("    {}; x", green("end`")),
        ],
    );
}

#[test]
fn a_deep_indent_under_a_carried_comment_is_exact_and_the_same_at_every_cut() {
    check_language(
        "js",
        &["/*", "        deep", "   */ let a = 1;"],
        vec![
            grey("/*"),
            format!("        {}", grey("deep")),
            format!("   {} {} a = {};", grey("*/"), magenta("let"), yellow("1")),
        ],
    );
    let reply = reply_with("js", &["/*", "        deep", "   */ let a = 1;"]);
    let whole = drain(&reply, 100, &[]).0;
    for cut in 1..reply.chars().count() {
        assert_eq!(drain(&reply, 100, &[cut]).0, whole, "cut {cut}");
    }
    let shown = plains(&whole);
    assert!(
        shown
            .iter()
            .all(|row| !row.contains("[90m") && !row.contains("90m")),
        "{shown:?}"
    );
}

fn check_wide_indent(info: &str, lines: &[&str]) {
    colours();
    let reply = reply_with(info, lines);
    for width in [20, 40, 100] {
        let (rows, _) = drain(&reply, width, &[]);
        assert_coloured_rows_are_closed_and_gutter_first(&rows, &format!("{info:?} at {width}"));
        let shown: Vec<String> = plains(&rows)
            .iter()
            .filter(|row| is_gutter_row(row))
            .map(|row| {
                row.split_once(&format!("{} ", look::TABLE_BAR))
                    .unwrap()
                    .1
                    .to_string()
            })
            .collect();
        if width == 100 {
            assert_eq!(shown, lines, "{info:?}");
        } else {
            assert_eq!(
                shown.concat().replace(' ', ""),
                lines.concat().replace(' ', ""),
                "{info:?} at {width}"
            );
        }
        assert!(
            rows.iter().all(|row| !plain(row).contains("90m")),
            "{rows:?}"
        );
    }
}

#[test]
fn three_no_break_spaces_under_a_carried_comment_render_without_a_panic() {
    check_wide_indent("js", &["/*", "\u{a0}\u{a0}\u{a0}text */"]);
}

#[test]
fn two_ideographic_spaces_under_a_carried_backtick_render_without_a_panic() {
    check_wide_indent("js", &["let s = `a", "\u{3000}\u{3000}b`;"]);
}
