use super::*;
use serde_json::{Value, json};

const INLINE: &str = include_str!("../../../test/golden/inline.json");

fn golden() -> Value {
    serde_json::from_str(INLINE).unwrap()
}

fn reduce(tokens: &[Token]) -> Value {
    Value::Array(tokens.iter().map(reduce_one).collect())
}

fn reduce_one(token: &Token) -> Value {
    let (name, leaf) = match token.kind {
        Kind::Text => ("text", true),
        Kind::Escape => ("escape", true),
        Kind::Codespan => ("codespan", true),
        Kind::Html => ("html", true),
        Kind::Br => ("br", false),
        Kind::Em => ("em", false),
        Kind::Strong => ("strong", false),
        Kind::Del => ("del", false),
        Kind::Link => ("link", false),
        Kind::Image => ("image", false),
    };
    let container = matches!(
        token.kind,
        Kind::Em | Kind::Strong | Kind::Del | Kind::Link | Kind::Image
    );
    let mut out = serde_json::Map::new();
    out.insert("kind".to_string(), json!(name));
    if leaf {
        out.insert("text".to_string(), json!(token.text));
    }
    if let Some(href) = &token.href {
        out.insert("href".to_string(), json!(href));
    }
    if container {
        out.insert("tokens".to_string(), reduce(&token.tokens));
    }
    Value::Object(out)
}

fn check(name: &str) {
    let golden = golden();
    let case = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["name"] == name)
        .unwrap_or_else(|| panic!("no golden case {name}"));
    let source = case["source"].as_str().unwrap();
    let got = reduce(&lex_inline(source));
    assert_eq!(
        got, case["tokens"],
        "{name}: {source:?}\n got {got}\nwant {}",
        case["tokens"]
    );
}

macro_rules! corpus {
    ($($test:ident => $name:expr,)*) => {
        $(
            #[test]
            fn $test() {
                check($name);
            }
        )*

        const CASES: &[&str] = &[$($name),*];
    };
}

corpus! {
    plain_text => "plain-text",
    empty => "empty",
    spaces_only => "spaces-only",
    bare_url => "bare-url",
    bare_url_trailing_period => "bare-url-trailing-period",
    bare_url_trailing_comma => "bare-url-trailing-comma",
    bare_url_in_parens => "bare-url-in-parens",
    bare_url_with_underscore => "bare-url-with-underscore",
    bare_url_http => "bare-url-http",
    bare_url_alone => "bare-url-alone",
    www_address => "www-address",
    bare_email => "bare-email",
    angle_autolink => "angle-autolink",
    angle_autolink_in_sentence => "angle-autolink-in-sentence",
    angle_autolink_mailto => "angle-autolink-mailto",
    angle_email => "angle-email",
    angle_not_a_url => "angle-not-a-url",
    link => "link",
    link_with_title => "link-with-title",
    link_with_angle_destination => "link-with-angle-destination",
    link_text_equals_address => "link-text-equals-address",
    link_emphasis_text => "link-emphasis-text",
    link_code_text => "link-code-text",
    link_empty_destination => "link-empty-destination",
    link_unclosed => "link-unclosed",
    link_bracket_only => "link-bracket-only",
    link_undefined_reference => "link-undefined-reference",
    link_adjacent => "link-adjacent",
    link_then_parens => "link-then-parens",
    link_nested_brackets => "link-nested-brackets",
    link_balanced_parens_destination => "link-balanced-parens-destination",
    link_in_emphasis => "link-in-emphasis",
    image => "image",
    image_with_title => "image-with-title",
    image_empty_alt => "image-empty-alt",
    image_in_link => "image-in-link",
    image_in_sentence => "image-in-sentence",
    escape_star => "escape-star",
    escape_backslash => "escape-backslash",
    escape_underscore => "escape-underscore",
    escape_bracket => "escape-bracket",
    escape_backtick => "escape-backtick",
    escape_non_punctuation => "escape-non-punctuation",
    escape_trailing_backslash => "escape-trailing-backslash",
    escape_hash_and_gt => "escape-hash-and-gt",
    strike => "strike",
    strike_with_emphasis => "strike-with-emphasis",
    strike_in_sentence => "strike-in-sentence",
    strike_single_tilde => "strike-single-tilde",
    strike_single_tilde_pair => "strike-single-tilde-pair",
    strike_triple_tilde => "strike-triple-tilde",
    strike_unclosed => "strike-unclosed",
    hard_break_spaces => "hard-break-spaces",
    hard_break_three_spaces => "hard-break-three-spaces",
    hard_break_backslash => "hard-break-backslash",
    soft_break_newline => "soft-break-newline",
    soft_break_one_space => "soft-break-one-space",
    html_inline_tag => "html-inline-tag",
    html_inline_attributes => "html-inline-attributes",
    html_inline_void => "html-inline-void",
    html_inline_self_closing => "html-inline-self-closing",
    html_comment => "html-comment",
    html_inside_emphasis => "html-inside-emphasis",
    html_less_than_space => "html-less-than-space",
    entity_named => "entity-named",
    entity_numeric => "entity-numeric",
    entity_unknown => "entity-unknown",
    entity_bare_ampersand => "entity-bare-ampersand",
    entity_in_code => "entity-in-code",
    intraword_underscore => "intraword-underscore",
    intraword_underscore_pair => "intraword-underscore-pair",
    dunder_name => "dunder-name",
    underscore_emphasis => "underscore-emphasis",
    underscore_strong => "underscore-strong",
    underscore_leading_only => "underscore-leading-only",
    underscore_trailing_intraword => "underscore-trailing-intraword",
    underscore_surrounded_by_spaces => "underscore-surrounded-by-spaces",
    underscore_after_punctuation => "underscore-after-punctuation",
    star_emphasis => "star-emphasis",
    star_strong => "star-strong",
    star_emphasis_in_sentence => "star-emphasis-in-sentence",
    star_strong_in_sentence => "star-strong-in-sentence",
    star_intraword => "star-intraword",
    star_intraword_strong => "star-intraword-strong",
    star_spaced_arithmetic => "star-spaced-arithmetic",
    star_spaced_pair => "star-spaced-pair",
    star_alone => "star-alone",
    star_double_alone => "star-double-alone",
    star_quad_alone => "star-quad-alone",
    star_inner_spaces => "star-inner-spaces",
    star_leading_space_inside => "star-leading-space-inside",
    star_trailing_space_inside => "star-trailing-space-inside",
    star_before_punctuation => "star-before-punctuation",
    star_after_punctuation => "star-after-punctuation",
    star_quoted_strong => "star-quoted-strong",
    star_unicode_quotes => "star-unicode-quotes",
    star_cjk => "star-cjk",
    star_emoji => "star-emoji",
    run_triple_mixed_close => "run-triple-mixed-close",
    run_strong_then_em => "run-strong-then-em",
    run_em_then_strong => "run-em-then-strong",
    run_em_strong_inner => "run-em-strong-inner",
    run_strong_em_inner => "run-strong-em-inner",
    run_triple => "run-triple",
    run_quintuple => "run-quintuple",
    run_quad => "run-quad",
    run_triple_underscore => "run-triple-underscore",
    run_mixed_delimiters => "run-mixed-delimiters",
    run_mixed_delimiters_reverse => "run-mixed-delimiters-reverse",
    run_mixed_star_underscore => "run-mixed-star-underscore",
    run_rule_of_three => "run-rule-of-three",
    run_rule_of_three_b => "run-rule-of-three-b",
    run_rule_of_three_c => "run-rule-of-three-c",
    run_rule_of_three_d => "run-rule-of-three-d",
    run_rule_of_three_e => "run-rule-of-three-e",
    run_adjacent_strong => "run-adjacent-strong",
    run_adjacent_em => "run-adjacent-em",
    run_adjacent_pair => "run-adjacent-pair",
    run_two_separate => "run-two-separate",
    run_strong_after_em => "run-strong-after-em",
    run_star_in_strong => "run-star-in-strong",
    run_strong_in_em_tight => "run-strong-in-em-tight",
    run_nested_em_three_deep => "run-nested-em-three-deep",
    run_nested_strong_two_deep => "run-nested-strong-two-deep",
    run_star_then_underscore => "run-star-then-underscore",
    run_underscore_then_star => "run-underscore-then-star",
    nested_emphasis_link => "nested-emphasis-link",
    nested_emphasis_code => "nested-emphasis-code",
    nested_emphasis_strike => "nested-emphasis-strike",
    unclosed_strong => "unclosed-strong",
    unclosed_strong_mid => "unclosed-strong-mid",
    unclosed_em => "unclosed-em",
    unclosed_em_mid => "unclosed-em-mid",
    unclosed_underscore => "unclosed-underscore",
    unclosed_underscore_strong => "unclosed-underscore-strong",
    unclosed_backtick => "unclosed-backtick",
    unclosed_backtick_mid => "unclosed-backtick-mid",
    unclosed_strong_before_em => "unclosed-strong-before-em",
    unclosed_em_after_strong => "unclosed-em-after-strong",
    backtick_plain => "backtick-plain",
    backtick_in_sentence => "backtick-in-sentence",
    backtick_double => "backtick-double",
    backtick_double_tight => "backtick-double-tight",
    backtick_triple_inline => "backtick-triple-inline",
    backtick_strip_one_space => "backtick-strip-one-space",
    backtick_strip_one_pair_only => "backtick-strip-one-pair-only",
    backtick_only_spaces => "backtick-only-spaces",
    backtick_space_one_side => "backtick-space-one-side",
    backtick_with_star => "backtick-with-star",
    backtick_with_underscore => "backtick-with-underscore",
    backtick_with_link => "backtick-with-link",
    backtick_with_html => "backtick-with-html",
    backtick_with_escape => "backtick-with-escape",
    backtick_run_mismatch => "backtick-run-mismatch",
    backtick_run_mismatch_close => "backtick-run-mismatch-close",
    backtick_two_spans => "backtick-two-spans",
    backtick_adjacent_spans => "backtick-adjacent-spans",
    backtick_newline_inside => "backtick-newline-inside",
    backtick_alone => "backtick-alone",
    backtick_pair_alone => "backtick-pair-alone",
    backtick_before_emphasis => "backtick-before-emphasis",
    backtick_inside_emphasis_delimiter => "backtick-inside-emphasis-delimiter",
    mixed_sentence => "mixed-sentence",
    mixed_escapes_and_emphasis => "mixed-escapes-and-emphasis",
    mixed_cjk => "mixed-cjk",
    mixed_zwj_emoji => "mixed-zwj-emoji",
    mixed_combining => "mixed-combining",
    mixed_flags_and_vs16 => "mixed-flags-and-vs16",
    mixed_control_caret => "mixed-control-caret",
    mixed_url_and_emphasis => "mixed-url-and-emphasis",
    mixed_underscore_url_emphasis => "mixed-underscore-url-emphasis",
    mixed_pipes => "mixed-pipes",
    mixed_heading_hash => "mixed-heading-hash",
    mixed_list_marker => "mixed-list-marker",
    mixed_numbers => "mixed-numbers",
    mark_underscore_after_combining => "mark-underscore-after-combining",
    mark_underscore_before_combining => "mark-underscore-before-combining",
    mark_underscore_leading_combining => "mark-underscore-leading-combining",
    mark_underscore_combining_inside => "mark-underscore-combining-inside",
    mark_underscore_combining_then_space => "mark-underscore-combining-then-space",
    mark_star_after_combining => "mark-star-after-combining",
    mark_star_before_combining => "mark-star-before-combining",
    mark_strong_underscore_after_combining => "mark-strong-underscore-after-combining",
    mark_strong_underscore_before_combining => "mark-strong-underscore-before-combining",
    indic_underscore_after_letter => "indic-underscore-after-letter",
    indic_underscore_before_vowel_sign => "indic-underscore-before-vowel-sign",
    indic_underscore_after_vowel_sign => "indic-underscore-after-vowel-sign",
    indic_underscore_after_virama => "indic-underscore-after-virama",
    indic_underscore_bengali_sign => "indic-underscore-bengali-sign",
    indic_underscore_tamil_sign => "indic-underscore-tamil-sign",
    indic_underscore_digit => "indic-underscore-digit",
    indic_underscore_inside => "indic-underscore-inside",
    indic_star_after_vowel_sign => "indic-star-after-vowel-sign",
    indic_star_inside => "indic-star-inside",
    digit_underscore_before => "digit-underscore-before",
    digit_underscore_after => "digit-underscore-after",
    astral_emoji_star_before => "astral-emoji-star-before",
    astral_emoji_star_after => "astral-emoji-star-after",
    astral_emoji_star_both => "astral-emoji-star-both",
    astral_emoji_underscore_before => "astral-emoji-underscore-before",
    astral_emoji_underscore_after => "astral-emoji-underscore-after",
    astral_emoji_underscore_both => "astral-emoji-underscore-both",
    astral_emoji_inside_star => "astral-emoji-inside-star",
    astral_emoji_inside_underscore => "astral-emoji-inside-underscore",
    astral_emoji_inside_strong => "astral-emoji-inside-strong",
    astral_emoji_star_strong_before => "astral-emoji-star-strong-before",
    astral_emoji_inside_tilde => "astral-emoji-inside-tilde",
    astral_emoji_tilde_before => "astral-emoji-tilde-before",
    astral_emoji_tilde_after => "astral-emoji-tilde-after",
    astral_emoji_single_tilde => "astral-emoji-single-tilde",
    astral_math_underscore_before => "astral-math-underscore-before",
    astral_math_underscore_after => "astral-math-underscore-after",
    astral_math_underscore_both => "astral-math-underscore-both",
    astral_math_inside_underscore => "astral-math-inside-underscore",
    astral_math_star_both => "astral-math-star-both",
    astral_math_inside_star => "astral-math-inside-star",
    astral_math_digit_underscore => "astral-math-digit-underscore",
    astral_math_tilde => "astral-math-tilde",
    astral_cjk_underscore_before => "astral-cjk-underscore-before",
    astral_cjk_underscore_after => "astral-cjk-underscore-after",
    astral_cjk_inside_underscore => "astral-cjk-inside-underscore",
    astral_cjk_star_both => "astral-cjk-star-both",
    astral_cjk_inside_star => "astral-cjk-inside-star",
    astral_cjk_tilde => "astral-cjk-tilde",
    astral_link_text_emoji => "astral-link-text-emoji",
    astral_link_text_math => "astral-link-text-math",
    astral_link_text_cjk => "astral-link-text-cjk",
    astral_link_destination_emoji => "astral-link-destination-emoji",
    astral_link_adjacent_emoji => "astral-link-adjacent-emoji",
    astral_link_in_star => "astral-link-in-star",
    astral_link_in_underscore => "astral-link-in-underscore",
    astral_link_in_strike => "astral-link-in-strike",
    astral_image_alt_emoji => "astral-image-alt-emoji",
    astral_bare_url_emoji => "astral-bare-url-emoji",
    astral_autolink_emoji => "astral-autolink-emoji",
    astral_code_span_emoji => "astral-code-span-emoji",
    astral_star_underscore_mix => "astral-star-underscore-mix",
    link_title_single_quote => "link-title-single-quote",
    link_title_parens => "link-title-parens",
    link_title_angle_destination => "link-title-angle-destination",
    link_title_with_emphasis_text => "link-title-with-emphasis-text",
    link_title_empty => "link-title-empty",
    link_title_with_escaped_quote => "link-title-with-escaped-quote",
    link_title_unclosed => "link-title-unclosed",
    link_title_spaces_around => "link-title-spaces-around",
    link_title_image_single_quote => "link-title-image-single-quote",
    link_title_then_text => "link-title-then-text",
    mixed_long_delimiter_text => "mixed-long-delimiter-text",
}

#[test]
fn every_golden_case_is_a_named_test() {
    let golden = golden();
    let names: Vec<&str> = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| case["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, CASES);
}
