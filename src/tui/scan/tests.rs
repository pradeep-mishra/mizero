use super::*;
use crate::tui::look;

const KEYWORDS: [&str; 28] = [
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

fn one(line: &str) -> String {
    colours();
    Scan::new("").line(line)
}

fn lines(info: &str, source: &[&str]) -> Vec<String> {
    colours();
    let mut scan = Scan::new(info);
    source.iter().map(|line| scan.line(line)).collect()
}

fn without_sgr(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(character) = chars.next() {
        if character == char::from(27u8) {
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

#[test]
fn every_one_of_the_28_keywords_is_one_magenta_span() {
    assert_eq!(KEYWORDS.len(), 28);
    for word in KEYWORDS {
        assert_eq!(one(word), magenta(word), "{word}");
    }
}

#[test]
fn names_that_only_contain_a_keyword_or_differ_in_case_are_plain() {
    for word in ["iffy", "format", "FOR", "selfish", "nilly"] {
        assert_eq!(one(word), word, "{word}");
    }
    assert_eq!(one("If"), cyan("If"));
    assert_eq!(one("Else"), cyan("Else"));
}

#[test]
fn a_keyword_between_other_text_is_one_span() {
    assert_eq!(
        one("let x = 1;"),
        format!("{} x = {};", magenta("let"), yellow("1"))
    );
}

#[test]
fn capitalised_names_are_cyan() {
    assert_eq!(one("Some"), cyan("Some"));
    assert_eq!(one("Ok"), cyan("Ok"));
    assert_eq!(one("McDonald"), cyan("McDonald"));
    assert_eq!(one("Some(x)"), format!("{}(x)", cyan("Some")));
    assert_eq!(
        one("Vec::new()"),
        format!("{}::{}()", cyan("Vec"), blue("new"))
    );
}

#[test]
fn names_without_a_lower_case_letter_after_the_first_are_plain() {
    for word in ["ALL_CAPS", "SELECT", "A1", "X", "_Some"] {
        assert_eq!(one(word), word, "{word}");
    }
}

#[test]
fn keyword_beats_capitalised_beats_call() {
    assert_eq!(one("None"), magenta("None"));
    assert_eq!(one("if(x)"), format!("{}(x)", magenta("if")));
    assert_eq!(one("match("), format!("{}(", magenta("match")));
    assert_eq!(one("Some("), format!("{}(", cyan("Some")));
}

#[test]
fn a_name_directly_followed_by_a_paren_is_a_blue_call() {
    assert_eq!(one("foo(1)"), format!("{}({})", blue("foo"), yellow("1")));
    assert_eq!(one("foo (1)"), format!("foo ({})", yellow("1")));
    assert_eq!(one("a.b_c(d)"), format!("a.{}(d)", blue("b_c")));
}

#[test]
fn numbers_are_one_yellow_span_with_their_trailing_name_characters() {
    for number in ["30_000", "0x1F", "1.5", "1u32", "7"] {
        assert_eq!(one(number), yellow(number), "{number}");
    }
    assert_eq!(one("x = 10;"), format!("x = {};", yellow("10")));
}

#[test]
fn a_digit_after_a_name_character_is_not_a_number() {
    for name in ["x1", "utf8", "a_1", "_9"] {
        assert_eq!(one(name), name, "{name}");
    }
}

#[test]
fn a_number_runs_over_name_characters_and_dots_but_stops_at_a_bracket() {
    assert_eq!(
        one("arr[0].len()"),
        format!("arr[{}].{}()", yellow("0"), blue("len"))
    );
    assert_eq!(one("x.0.len()"), format!("x.{}()", yellow("0.len")));
}

#[test]
fn strings_of_each_quote_are_one_green_span() {
    assert_eq!(one("\"a\""), green("\"a\""));
    assert_eq!(one("'a'"), green("'a'"));
    assert_eq!(one("`a`"), green("`a`"));
    assert_eq!(one("say 'hi' now"), format!("say {} now", green("'hi'")));
}

#[test]
fn two_strings_side_by_side_are_two_spans() {
    assert_eq!(
        one("\"a\"\"b\""),
        format!("{}{}", green("\"a\""), green("\"b\""))
    );
}

#[test]
fn a_backslash_escapes_the_next_character_inside_a_string() {
    assert_eq!(one("\"a \\\" b\""), green("\"a \\\" b\""));
    assert_eq!(one("\"a\\\\\" b"), format!("{} b", green("\"a\\\\\"")));
}

#[test]
fn an_apostrophe_after_a_letter_digit_or_underscore_opens_nothing() {
    assert_eq!(one("don't"), "don't");
    assert_eq!(one("a1'b"), "a1'b");
    assert_eq!(one("_'x"), "_'x");
}

#[test]
fn an_unclosed_double_or_single_quote_ends_at_the_end_of_the_line() {
    assert_eq!(one("x \"abc"), format!("x {}", green("\"abc")));
    assert_eq!(one("x 'abc"), format!("x {}", green("'abc")));
}

#[test]
fn an_unclosed_quote_does_not_carry_to_the_next_line() {
    assert_eq!(
        lines("", &["\"abc", "x"]),
        [green("\"abc"), "x".to_string()]
    );
    assert_eq!(lines("", &["'abc", "x"]), [green("'abc"), "x".to_string()]);
}

#[test]
fn nothing_opens_inside_a_string() {
    assert_eq!(one("\"http://x\""), green("\"http://x\""));
    assert_eq!(one("\"if 1 foo()\""), green("\"if 1 foo()\""));
    assert_eq!(one("\"# no\""), green("\"# no\""));
}

#[test]
fn line_comments_run_to_the_end_of_the_line() {
    assert_eq!(one("// c"), grey("// c"));
    assert_eq!(one("# c"), grey("# c"));
    assert_eq!(one("x // c"), format!("x {}", grey("// c")));
    assert_eq!(one("x # c"), format!("x {}", grey("# c")));
    assert_eq!(one("  // c"), format!("  {}", grey("// c")));
}

#[test]
fn a_comment_marker_glued_to_text_is_plain() {
    assert_eq!(one("a#b"), "a#b");
    assert_eq!(one("a//b"), "a//b");
    assert_eq!(one("x/* y"), "x/* y");
}

#[test]
fn a_double_dash_comments_only_at_the_start_before_a_space_or_the_end() {
    assert_eq!(one("-- note"), grey("-- note"));
    assert_eq!(one("--"), grey("--"));
    assert_eq!(one("  -- note"), format!("  {}", grey("-- note")));
    assert_eq!(one("--release"), "--release");
    assert_eq!(one("--amend"), "--amend");
    assert_eq!(one("x -- y"), "x -- y");
    assert_eq!(one("ls --"), "ls --");
}

#[test]
fn a_block_comment_on_one_line_is_one_span_and_the_rest_continues() {
    assert_eq!(one("/* a */ b"), format!("{} b", grey("/* a */")));
    assert_eq!(
        one("x /* a */ if"),
        format!("x {} {}", grey("/* a */"), magenta("if"))
    );
}

#[test]
fn nothing_opens_inside_a_comment() {
    assert_eq!(one("// don't"), grey("// don't"));
    assert_eq!(one("# \"q\" 1 if"), grey("# \"q\" 1 if"));
    assert_eq!(one("/* \"x\" // y */"), grey("/* \"x\" // y */"));
}

#[test]
fn a_backtick_string_carries_over_three_lines_and_closes_on_the_third() {
    assert_eq!(
        lines("", &["a `b", "c 1 if", "d` e"]),
        [
            format!("a {}", green("`b")),
            green("c 1 if"),
            format!("{} e", green("d`")),
        ]
    );
}

#[test]
fn a_block_comment_carries_over_three_lines_and_closes_on_the_third() {
    assert_eq!(
        lines("", &["a /* b", "c \"x\" 1", "d */ e"]),
        [
            format!("a {}", grey("/* b")),
            grey("c \"x\" 1"),
            format!("{} e", grey("d */")),
        ]
    );
}

#[test]
fn a_closed_backtick_string_and_block_comment_carry_nothing() {
    assert_eq!(
        lines("", &["`a` /* b */", "x"]),
        [
            format!("{} {}", green("`a`"), grey("/* b */")),
            "x".to_string()
        ]
    );
}

#[test]
fn an_empty_line_inside_a_carried_comment_stays_empty() {
    assert_eq!(
        lines("", &["/* a", "", "b */"]),
        [grey("/* a"), String::new(), grey("b */")]
    );
}

#[test]
fn the_accepted_quirks_are_pinned() {
    assert_eq!(
        one("&'static str {"),
        format!("&{}", green("'static str {"))
    );
    assert_eq!(one("n // 2"), format!("n {}", grey("// 2")));
    assert_eq!(one("ls /*"), format!("ls {}", grey("/*")));
}

#[test]
fn ansi_bytes_after_escape_controls_are_scanned_as_visible_text() {
    assert_eq!(
        one("^[[31mraw^[[0m"),
        format!("^[[{}^[[{}", yellow("31mraw"), yellow("0m"))
    );
}

#[test]
fn a_diff_is_chosen_by_the_first_word_of_the_info_string_in_any_case() {
    for info in [
        "diff",
        "DIFF",
        "patch",
        "PATCH",
        "Diff linenos",
        "diff linenos",
    ] {
        assert_eq!(
            lines(info, &["+a", "-b", "@@ -1 +1 @@"]),
            [green("+a"), red("-b"), cyan("@@ -1 +1 @@")],
            "{info}"
        );
    }
}

#[test]
fn only_the_first_word_of_the_info_string_chooses_a_diff() {
    for info in ["text diff", "differ", "patches", "rust", ""] {
        assert_eq!(lines(info, &["+a"]), ["+a".to_string()], "{info:?}");
    }
}

#[test]
fn a_diff_is_chosen_by_a_first_non_blank_line_starting_with_hunk_marks() {
    assert_eq!(
        lines("", &["@@ -1 +1 @@", "+x", "-y", "z"]),
        [cyan("@@ -1 +1 @@"), green("+x"), red("-y"), "z".to_string()]
    );
    assert_eq!(
        lines("", &["", "  ", "diff --git a/x b/x", "+x"]),
        [
            String::new(),
            "  ".to_string(),
            "diff --git a/x b/x".to_string(),
            green("+x")
        ]
    );
}

#[test]
fn a_first_line_of_three_dashes_and_a_path_does_not_choose_a_diff() {
    assert_eq!(
        lines("", &["--- a/x", "+++ b/x", "+1"]),
        [
            "--- a/x".to_string(),
            "+++ b/x".to_string(),
            format!("+{}", yellow("1"))
        ]
    );
}

#[test]
fn a_diff_line_is_one_span_from_its_first_non_space_character_with_no_tokens_inside() {
    assert_eq!(
        lines(
            "diff",
            &["+let x = 1; // c", "-\"s\" if", "@@ fn main() @@"]
        ),
        [
            green("+let x = 1; // c"),
            red("-\"s\" if"),
            cyan("@@ fn main() @@")
        ]
    );
    assert_eq!(
        lines("diff", &["  +x", " -foo", "\t@@ h"]),
        [
            format!("  {}", green("+x")),
            format!(" {}", red("-foo")),
            format!("\t{}", cyan("@@ h"))
        ]
    );
}

#[test]
fn a_diff_plus_and_minus_headers_follow_the_line_rule() {
    assert_eq!(
        lines("diff", &["+++ b/x", "--- a/x"]),
        [green("+++ b/x"), red("--- a/x")]
    );
}

#[test]
fn a_plain_line_in_a_diff_is_unstyled() {
    assert_eq!(
        lines("diff", &["context", " indented context", "", "x if 1"]),
        [
            "context".to_string(),
            " indented context".to_string(),
            String::new(),
            "x if 1".to_string()
        ]
    );
}

#[test]
fn a_block_that_is_not_a_diff_never_gets_diff_colours() {
    assert_eq!(
        lines("rust", &["+ let x", "-1", "@@ h"]),
        [
            format!("+ {} x", magenta("let")),
            format!("-{}", yellow("1")),
            "@@ h".to_string()
        ]
    );
}

#[test]
fn the_diff_choice_is_made_on_the_first_non_blank_line_only() {
    assert_eq!(
        lines("", &["@@ a", "x", "+b"]),
        [cyan("@@ a"), "x".to_string(), green("+b")]
    );
    assert_eq!(
        lines("", &["x", "@@ a", "+b"]),
        ["x".to_string(), "@@ a".to_string(), "+b".to_string()]
    );
}

fn seeded(seed: u64) -> impl FnMut() -> u64 {
    let mut state = seed;
    move || {
        state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        state >> 33
    }
}

#[test]
fn two_thousand_seeded_lines_give_back_their_text_once_the_sgr_is_removed() {
    colours();
    let alphabet = [
        "\"",
        "'",
        "`",
        "\\",
        "/",
        "*",
        "#",
        "-",
        "0",
        "1",
        "9",
        "a",
        "Z",
        "x",
        "_",
        "{",
        "}",
        "(",
        ")",
        " ",
        " ",
        "if",
        "None",
        "Some",
        "\u{5b57}",
        "\u{1f600}",
        "//",
        "/*",
        "*/",
        "--",
        "@@ ",
        "+",
        ".",
    ];
    let mut next = seeded(7);
    let esc = char::from(27u8);
    let opener = format!("{esc}[");
    let closer = format!("{esc}[39m");
    for info in ["", "diff", "rust"] {
        let mut scan = Scan::new(info);
        for case in 0..2000 {
            let length = (next() % 24) as usize;
            let source: String = (0..length)
                .map(|_| alphabet[(next() % alphabet.len() as u64) as usize])
                .collect();
            let painted = scan.line(&source);
            assert_eq!(without_sgr(&painted), source, "info {info:?} case {case}");
            assert_eq!(
                painted.matches(&opener).count(),
                2 * painted.matches(&closer).count(),
                "info {info:?} case {case}: {painted:?}"
            );
        }
    }
}
