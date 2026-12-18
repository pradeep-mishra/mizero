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
    assert_eq!(HANG, glyphs["hang"].as_u64().unwrap() as usize);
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
fn every_style_equals_the_golden_with_colour_on_and_is_plain_text_with_colour_off() {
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
    }
    set_background(1.0);
    set_color(false);
    for (name, style) in styles()
        .into_iter()
        .chain([("code", code as Style), ("link", link as Style)])
    {
        for case in golden["styles"]["bold"].as_array().unwrap() {
            let input = text(&case["text"]);
            assert_eq!(style(input), input, "{name} without colour {input:?}");
        }
    }
    assert_eq!(gutter(), "│ ");
    assert_eq!(wrapped(), "│ ↳ ");
    let line = text(&golden["glyphs"]["table"]["line"]);
    assert_eq!(rule(5), line.repeat(5));
    set_color(true);
}
