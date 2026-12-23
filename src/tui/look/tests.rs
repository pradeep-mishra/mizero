use super::*;
use serde_json::Value;

const RENDERER: &str = include_str!("../../../test/golden/renderer.json");

fn look_golden() -> Value {
    let golden: Value = serde_json::from_str(RENDERER).unwrap();
    golden["look"].clone()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

type Style = fn(&str) -> String;

fn styles() -> Vec<(&'static str, Style)> {
    vec![
        ("bar", bar),
        ("bold", bold),
        ("reverse", reverse),
        ("dim", dim),
        ("italic", italic),
        ("underline", underline),
        ("red", red),
        ("yellow", yellow),
        ("heading", heading),
        ("tableBorder", table_border),
    ]
}

#[test]
fn the_golden_look_lists_exactly_the_keys_these_tests_check() {
    let golden = look_golden();
    let keys: Vec<&str> = golden["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(text)
        .collect();
    assert_eq!(
        keys,
        [
            "assistant",
            "prompt",
            "hang",
            "bullet",
            "nested",
            "gutter",
            "wrapped",
            "corner",
            "shellMark",
            "rule",
            "table",
            "bar",
            "bold",
            "reverse",
            "dim",
            "italic",
            "underline",
            "red",
            "yellow",
            "link",
            "code",
            "heading",
            "spinner",
            "ellipsis"
        ]
    );
}

#[test]
fn look_holds_every_glyph_of_the_golden_look() {
    let golden = look_golden();
    let glyphs = &golden["glyphs"];
    assert_eq!(ASSISTANT, text(&glyphs["assistant"]));
    assert_eq!(PROMPT, text(&glyphs["prompt"]));
    assert_eq!(BULLET, text(&glyphs["bullet"]));
    assert_eq!(NESTED, text(&glyphs["nested"]));
    assert_eq!(CORNER, text(&glyphs["corner"]));
    assert_eq!(SHELL_MARK, text(&glyphs["shellMark"]));
    assert_eq!(ELLIPSIS, text(&glyphs["ellipsis"]));
    let spinner: Vec<&str> = glyphs["spinner"]
        .as_array()
        .unwrap()
        .iter()
        .map(text)
        .collect();
    assert_eq!(SPINNER.to_vec(), spinner);
    let table = &glyphs["table"];
    let expected = [
        (TABLE_TL, "tl"),
        (TABLE_TM, "tm"),
        (TABLE_TR, "tr"),
        (TABLE_ML, "ml"),
        (TABLE_MM, "mm"),
        (TABLE_MR, "mr"),
        (TABLE_BL, "bl"),
        (TABLE_BM, "bm"),
        (TABLE_BR, "br"),
        (TABLE_BAR, "bar"),
        (TABLE_LINE, "line"),
    ];
    for (glyph, key) in expected {
        assert_eq!(glyph, text(&table[key]), "table {key}");
    }
    assert_eq!(table.as_object().unwrap().len(), expected.len());
}

#[test]
fn every_style_equals_the_golden_with_colour_on() {
    let golden = look_golden();
    set_color(true);
    set_background(1.0);
    assert_eq!(gutter(), text(&golden["gutter"]));
    assert_eq!(wrapped(), text(&golden["wrapped"]));
    for case in golden["rules"].as_array().unwrap() {
        let columns = case["columns"].as_u64().unwrap() as usize;
        assert_eq!(rule(columns), text(&case["out"]), "rule {columns}");
    }
    for (name, style) in styles() {
        let cases = golden["styles"][name].as_array().unwrap();
        assert!(!cases.is_empty(), "{name}");
        for case in cases {
            let input = text(&case["text"]);
            assert_eq!(style(input), text(&case["out"]), "{name} {input:?}");
        }
    }
    set_background(1.0);
}

fn accent_goldens() {
    let golden = look_golden();
    set_color(true);
    for accent in golden["accents"].as_array().unwrap() {
        let luminance = accent["luminance"].as_f64().unwrap();
        set_background(luminance);
        for (name, style) in [("code", code as Style), ("link", link as Style)] {
            for case in accent[name].as_array().unwrap() {
                let input = text(&case["text"]);
                assert_eq!(
                    style(input),
                    text(&case["out"]),
                    "{name} at luminance {luminance} {input:?}"
                );
            }
        }
        assert_eq!(
            paint(Role::Call, "x"),
            text(&accent["code"][0]["out"]),
            "call at luminance {luminance}"
        );
    }
}

#[test]
fn the_accent_goldens_hold_in_a_process_of_their_own() {
    if std::env::var_os("MIZERO_ACCENT_CHILD").is_some() {
        accent_goldens();
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "tui::look::tests::the_accent_goldens_hold_in_a_process_of_their_own",
            "--test-threads=1",
        ])
        .env("MIZERO_ACCENT_CHILD", "1")
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{text}");
    assert!(text.contains("1 passed"), "{text}");
}

const COLOUR: &str = include_str!("../../../test/golden/colour.json");

fn decide(case: &Value) -> bool {
    let env: std::collections::HashMap<String, String> = case["env"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(key, value)| (key.clone(), value.as_str().unwrap().to_string()))
        .collect();
    let args: Vec<String> = case["args"]
        .as_array()
        .unwrap()
        .iter()
        .map(|arg| arg.as_str().unwrap().to_string())
        .collect();
    color_enabled(
        &|name| env.get(name).cloned(),
        &args,
        case["tty"].as_bool().unwrap(),
    )
}

fn colour_cases() -> Vec<Value> {
    let golden: Value = serde_json::from_str(COLOUR).unwrap();
    golden["cases"].as_array().unwrap().clone()
}

fn check_colour(select: impl Fn(&Value) -> bool) {
    let chosen: Vec<Value> = colour_cases()
        .into_iter()
        .filter(|case| select(case))
        .collect();
    assert!(!chosen.is_empty());
    for case in chosen {
        assert_eq!(decide(&case), case["color"].as_bool().unwrap(), "{case}");
    }
}

fn has(case: &Value, key: &str, value: &str) -> bool {
    case["env"][key].as_str() == Some(value)
}

fn argument(case: &Value, flag: &str) -> bool {
    case["args"]
        .as_array()
        .unwrap()
        .iter()
        .any(|arg| arg == flag)
}

#[test]
fn the_colour_matrix_equals_picocolors_for_every_golden_case() {
    assert!(colour_cases().len() >= 7000);
    check_colour(|_| true);
}

#[test]
fn the_golden_matrix_has_both_answers() {
    let cases = colour_cases();
    assert!(cases.iter().any(|case| case["color"] == true));
    assert!(cases.iter().any(|case| case["color"] == false));
}

#[test]
fn no_color_set_non_empty_or_the_no_color_flag_decides_as_picocolors_does() {
    check_colour(|case| case["env"].get("NO_COLOR").is_some() || argument(case, "--no-color"));
}

#[test]
fn no_color_set_empty_does_not_turn_colour_off() {
    check_colour(|case| has(case, "NO_COLOR", ""));
}

#[test]
fn force_color_zero_forces_colour_on_as_picocolors_does() {
    check_colour(|case| has(case, "FORCE_COLOR", "0"));
}

#[test]
fn force_color_one_and_other_values() {
    check_colour(|case| {
        ["1", "2", "true", "false", ""]
            .iter()
            .any(|value| has(case, "FORCE_COLOR", value))
    });
}

#[test]
fn ci_turns_colour_on_without_a_terminal() {
    check_colour(|case| case["env"].get("CI").is_some());
}

#[test]
fn term_dumb_turns_colour_off_on_a_terminal_unless_forced() {
    check_colour(|case| has(case, "TERM", "dumb"));
}

#[test]
fn the_color_flag_forces_colour_on_without_a_terminal() {
    check_colour(|case| argument(case, "--color") && !argument(case, "--no-color"));
}

#[test]
fn a_terminal_with_a_normal_term_gets_colour_and_a_pipe_does_not() {
    check_colour(|case| {
        case["env"].as_object().unwrap().len() == 1
            && has(case, "TERM", "xterm-256color")
            && case["args"].as_array().unwrap().is_empty()
    });
}

#[test]
fn near_miss_flags_change_nothing() {
    check_colour(|case| argument(case, "--colour") || argument(case, "--no-color=1"));
}

#[test]
fn paint_gives_every_role_its_values_table_code_closed_by_39() {
    set_color(true);
    set_background(1.0);
    let esc = char::from(27u8);
    let table = [
        (Role::Comment, "90"),
        (Role::Str, "32"),
        (Role::Number, "33"),
        (Role::Keyword, "35"),
        (Role::Call, "38;5;63"),
        (Role::Type, "36"),
        (Role::Added, "32"),
        (Role::Removed, "31"),
        (Role::Hunk, "36"),
    ];
    for (role, code) in table {
        let painted = paint(role, "a b");
        assert_eq!(painted, format!("{esc}[{code}ma b{esc}[39m"), "{code}");
        assert!(!painted.contains(&format!("{esc}[0m")), "{code}");
        assert!(!painted.contains(&format!("{esc}[34m")), "{code}");
    }
}

#[test]
fn paint_keeps_wide_characters_inside_the_span() {
    set_color(true);
    set_background(1.0);
    let esc = char::from(27u8);
    assert_eq!(
        paint(Role::Str, "\u{5b57}\u{1f600}"),
        format!("{esc}[32m\u{5b57}\u{1f600}{esc}[39m")
    );
}

#[test]
fn paint_returns_the_text_unchanged_with_colour_off() {
    if std::env::var_os("MIZERO_PAINT_CHILD").is_some() {
        for role in [
            Role::Comment,
            Role::Str,
            Role::Number,
            Role::Keyword,
            Role::Call,
            Role::Type,
            Role::Added,
            Role::Removed,
            Role::Hunk,
        ] {
            assert_eq!(paint(role, "a b"), "a b");
        }
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "tui::look::tests::paint_returns_the_text_unchanged_with_colour_off",
            "--test-threads=1",
        ])
        .env("MIZERO_PAINT_CHILD", "1")
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{text}");
    assert!(text.contains("1 passed"), "{text}");
}
