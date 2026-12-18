use super::*;
use crate::tui::look;
use crate::tui::markdown::escape_controls;
use serde_json::{Value, json};

const INPUT: &str = include_str!("../../../test/golden/input.json");

fn golden() -> Value {
    serde_json::from_str(INPUT).unwrap()
}

fn size(value: &Value) -> usize {
    value.as_u64().unwrap() as usize
}

fn apply(input: &mut Input, op: &Value) -> Option<Value> {
    let name = op[0].as_str().unwrap();
    match name {
        "insert" => input.insert(op[1].as_str().unwrap()),
        "backspace" => input.backspace(),
        "delete" => input.remove(),
        "left" => input.left(),
        "right" => input.right(),
        "up" => return Some(json!(input.up(size(&op[1]), op[2].as_bool().unwrap()))),
        "down" => return Some(json!(input.down(size(&op[1]), op[2].as_bool().unwrap()))),
        "selectLeft" => input.select_left(),
        "selectRight" => input.select_right(),
        "clear" => input.clear(),
        "take" => return Some(json!(input.take())),
        "previous" => input.previous(),
        "next" => input.next(),
        other => panic!("unknown op {other}"),
    }
    None
}

fn replay(sequence: &Value) {
    look::set_color(true);
    let name = sequence["name"].as_str().unwrap();
    let width = size(&sequence["width"]);
    let max = size(&sequence["max"]);
    let mut input = Input::new();
    for (index, step) in sequence["steps"].as_array().unwrap().iter().enumerate() {
        let returned = apply(&mut input, &step["op"]);
        let at = format!("{name} step {index} {}", step["op"]);
        assert_eq!(returned.as_ref(), step.get("returned"), "{at} returned");
        assert_eq!(input.text(), step["text"].as_str().unwrap(), "{at} text");
        let view = input.view(width, max);
        let rows: Vec<&str> = step["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row.as_str().unwrap())
            .collect();
        assert_eq!(view.rows, rows, "{at} rows");
        assert_eq!(
            (view.row, view.col),
            (size(&step["row"]), size(&step["col"])),
            "{at} cursor"
        );
    }
}

fn replay_named(name: &str) {
    let golden = golden();
    let sequence = golden["sequences"]
        .as_array()
        .unwrap()
        .iter()
        .find(|sequence| sequence["name"] == name)
        .unwrap_or_else(|| panic!("no sequence {name}"));
    replay(sequence);
}

#[test]
fn every_captured_edit_sequence_gives_the_ts_text_rows_cursor_and_return_values() {
    let golden = golden();
    let sequences = golden["sequences"].as_array().unwrap();
    assert!(sequences.len() >= 17);
    for sequence in sequences {
        replay(sequence);
    }
}

#[test]
fn left_and_right_move_one_grapheme_over_wide_characters_combining_marks_and_a_skin_tone_emoji() {
    replay_named("left-right-over-wide-combining-and-skin-tone");
    replay_named("left-right-over-flag-zwj-and-vs16");
}

#[test]
fn up_and_down_keep_the_wanted_column_through_consecutive_presses_and_reset_it_on_an_edit() {
    replay_named("up-down-keep-the-wanted-column");
    replay_named("up-down-over-wrapped-rows-with-wide-characters");
}

#[test]
fn a_cursor_on_a_wrap_boundary_belongs_to_the_later_row() {
    replay_named("cursor-on-a-wrap-boundary-belongs-to-the-later-row");
}

#[test]
fn a_row_exactly_window_wide_at_the_end_adds_one_empty_row_holding_the_cursor() {
    replay_named("row-exactly-window-wide-adds-an-empty-row");
}

#[test]
fn a_wide_character_that_does_not_fit_moves_whole_to_the_next_row() {
    replay_named("wide-character-that-does-not-fit-moves-whole");
    replay_named("narrow-window");
}

#[test]
fn a_selection_is_cut_per_row_in_reverse_video_after_the_prefix_and_a_selected_newline_adds_one_reversed_space()
 {
    replay_named("selection-across-rows-and-a-selected-newline");
    replay_named("selection-across-a-wrap");
    replay_named("controls-and-tabs-show-as-carets-and-spaces");
}

#[test]
fn any_edit_with_a_selection_removes_the_selection_first() {
    replay_named("an-edit-with-a-selection-removes-it-first");
    replay_named("selection-of-several-characters-across-two-rows-goes-with-one-backspace");
}

#[test]
fn up_and_down_return_false_on_the_first_and_last_row() {
    replay_named("up-and-down-return-false-on-the-first-and-last-row");
}

#[test]
fn a_recalled_history_entry_has_the_cursor_at_its_end() {
    replay_named("history-recall-puts-the-cursor-at-the-end");
}

#[test]
fn the_eight_row_window_follows_the_cursor() {
    replay_named("the-eight-row-window-follows-the-cursor");
}

#[test]
fn the_skin_tone_text_at_80_columns_takes_two_rows_as_in_ts() {
    replay_named("skin-tone-text-at-80-columns");
}

#[test]
fn gen_cursor_left_to_the_start_and_right_back_gives_the_ts_row_and_column_at_every_press() {
    look::set_color(true);
    let golden = golden();
    let cases = golden["genCursor"].as_array().unwrap();
    assert_eq!(cases.len(), 100);
    for (number, case) in cases.iter().enumerate() {
        let text = case["text"].as_str().unwrap();
        let mut input = Input::new();
        input.insert(text);
        let view = input.view(40, 8);
        let rows: Vec<&str> = case["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row.as_str().unwrap())
            .collect();
        assert_eq!(view.rows, rows, "case {number} rows");
        assert_eq!(
            (view.row, view.col),
            (size(&case["row"]), size(&case["col"])),
            "case {number} typed"
        );
        for (direction, presses) in [("lefts", &case["lefts"]), ("rights", &case["rights"])] {
            for (press, expected) in presses.as_array().unwrap().iter().enumerate() {
                if direction == "lefts" {
                    input.left();
                } else {
                    input.right();
                }
                let view = input.view(40, 8);
                assert_eq!(
                    (view.row, view.col),
                    (size(&expected[0]), size(&expected[1])),
                    "case {number} {direction} press {press}"
                );
            }
        }
    }
}

#[test]
fn escape_controls_equals_the_ts_text() {
    let golden = golden();
    for case in golden["escapeControls"].as_array().unwrap() {
        let text = case["text"].as_str().unwrap();
        assert_eq!(
            escape_controls(text),
            case["out"].as_str().unwrap(),
            "{text:?}"
        );
    }
}
