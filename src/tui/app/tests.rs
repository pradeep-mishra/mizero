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

fn caught_payload(raise: fn()) -> Box<dyn std::any::Any + Send> {
    std::panic::catch_unwind(raise).unwrap_err()
}

#[test]
fn a_panic_payload_goes_through_the_fatal_path_to_one_error_line_a_journal_and_exit_one() {
    let payloads = [
        caught_payload(|| panic!("static boom")),
        caught_payload(|| panic!("{}", String::from("formatted boom"))),
    ];
    for (payload, message) in payloads.iter().zip(["static boom", "formatted boom"]) {
        assert_eq!(panic_text(payload.as_ref()), message);
        let dir = std::env::temp_dir().join(format!(
            "mizero-app-panic-{}-{}",
            std::process::id(),
            message.len()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let mut restored = 0;
        let mut out = Vec::new();
        let mut err = Vec::new();
        let status = terminal::fatal_exit(
            &panic_text(payload.as_ref()),
            &dir,
            || restored += 1,
            &mut out,
            &mut err,
        );
        assert_eq!(status, 1);
        assert_eq!(restored, 1);
        assert!(!out.is_empty());
        assert_eq!(
            String::from_utf8(err).unwrap(),
            format!("error: {message}\n")
        );
        let lines: Vec<Value> = std::fs::read_to_string(dir.join("journal.jsonl"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["type"], "error");
        assert_eq!(lines[0]["kind"], "fatal");
        assert_eq!(lines[0]["message"], message);
        assert_eq!(lines[1]["type"], "end");
        assert_eq!(lines[1]["reason"], "error");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[test]
fn a_panic_payload_that_is_neither_text_type_reads_as_box_dyn_any() {
    let payload = caught_payload(|| std::panic::panic_any(7u8));
    assert_eq!(panic_text(payload.as_ref()), "Box<dyn Any>");
}
