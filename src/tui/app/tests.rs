use super::*;
use serde_json::Value;

const CLASSIFY: &str = include_str!("../../../test/golden/classify.json");

fn cases() -> Vec<(String, String)> {
    let golden: Value = serde_json::from_str(CLASSIFY).unwrap();
    golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| {
            (
                case["command"].as_str().unwrap().to_string(),
                case["class"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

fn name(class: Class) -> &'static str {
    match class {
        Class::Read => "read",
        Class::Search => "search",
        Class::Shell => "shell",
    }
}

fn check(select: impl Fn(&str) -> bool) {
    let chosen: Vec<(String, String)> = cases()
        .into_iter()
        .filter(|(command, _)| select(command))
        .collect();
    assert!(!chosen.is_empty());
    for (command, want) in chosen {
        assert_eq!(name(classify(&command)), want, "{command:?}");
    }
}

#[test]
fn every_golden_command_gets_the_class_ts_gave_it() {
    check(|_| true);
}

#[test]
fn the_golden_list_covers_all_three_classes() {
    let classes: Vec<String> = cases().into_iter().map(|(_, class)| class).collect();
    for class in ["read", "search", "shell"] {
        assert!(classes.iter().any(|seen| seen == class), "{class}");
    }
    assert!(classes.len() >= 120);
}

#[test]
fn sed_n_is_a_read_and_other_sed_is_a_shell_command() {
    check(|command| command.trim_start().starts_with("sed"));
}

#[test]
fn only_the_first_pipeline_stage_decides_the_class() {
    check(|command| command.contains('|'));
}

#[test]
fn leading_spaces_do_not_change_the_class() {
    check(|command| command.starts_with(' '));
}

#[test]
fn any_control_character_makes_a_command_a_shell_command() {
    check(|command| {
        command
            .chars()
            .any(|c| c.is_control() && (c as u32) < 0x20 || c == '\x7f')
    });
}

#[test]
fn unicode_whitespace_splits_and_trims_as_javascript_does() {
    check(|command| {
        command
            .chars()
            .any(|c| !c.is_ascii() && (c.is_whitespace() || c == '\u{feff}'))
    });
}

#[test]
fn empty_and_blank_commands_are_shell_commands() {
    check(|command| command.trim().is_empty());
}
