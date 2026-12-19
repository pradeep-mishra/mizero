use super::*;
use crate::sys;
use serde_json::Value;
use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const BASH: &str = include_str!("../../../test/golden/bash.json");

fn golden() -> Value {
    serde_json::from_str(BASH).unwrap()
}

struct Scratch {
    root: PathBuf,
    dir: PathBuf,
    work: PathBuf,
}

impl Scratch {
    fn new(tag: &str) -> Scratch {
        let root = std::env::temp_dir().join(format!("mizero-bash-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = root.join("session");
        let work = root.join("work");
        fs::create_dir_all(dir.join("outputs")).unwrap();
        fs::create_dir_all(&work).unwrap();
        let root = root.canonicalize().unwrap();
        Scratch {
            dir: root.join("session"),
            work: root.join("work"),
            root,
        }
    }

    fn expand(&self, text: &str) -> String {
        text.replace("<DIR>", self.dir.to_str().unwrap())
            .replace("<CWD>", self.work.to_str().unwrap())
    }

    fn ctx(&self, max_chars: f64, ms: u64, path_env: Option<&str>) -> BashCtx {
        let mut parent_env: Vec<(String, String)> = std::env::vars().collect();
        parent_env.push(("MIZERO_API_KEY".into(), "canary-api-key".into()));
        parent_env.push(("MY_KEY_VAR".into(), "canary-named-key".into()));
        if let Some(path) = path_env {
            parent_env.retain(|(k, _)| k != "PATH");
            parent_env.push(("PATH".into(), path.into()));
        }
        let calls = Cell::new(0u32);
        BashCtx {
            session_dir: self.dir.clone(),
            cwd: self.work.clone(),
            turn: 1,
            call: 1,
            timeout_s: 120.0,
            max_chars,
            key_var: "MY_KEY_VAR".to_string(),
            abort: Arc::new(AtomicBool::new(false)),
            parent_env,
            clock: Box::new(move || {
                let n = calls.get();
                calls.set(n + 1);
                if n == 0 { 0 } else { ms }
            }),
        }
    }

    fn run(&self, command: &str, max_chars: f64, ms: u64) -> (String, PathBuf) {
        let ctx = self.ctx(max_chars, ms, None);
        let args = BashArgs {
            command: command.to_string(),
            description: String::new(),
            timeout_s: None,
        };
        let outcome = run_bash(args, &ctx);
        (outcome.content, outcome.cwd)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn output_file(scratch: &Scratch) -> PathBuf {
    scratch.dir.join("outputs").join("t001_c1.txt")
}

fn check_run(case: &Value, tag: &str) {
    let scratch = Scratch::new(tag);
    let command = case["command"].as_str().unwrap();
    let (content, cwd) = scratch.run(command, 30000.0, 0);
    assert_eq!(
        content,
        scratch.expand(case["content"].as_str().unwrap()),
        "{}",
        case["name"]
    );
    assert_eq!(
        cwd,
        PathBuf::from(scratch.expand(case["cwd"].as_str().unwrap())),
        "cwd of {}",
        case["name"]
    );
}

#[test]
fn parse_bash_args_gives_every_golden_result() {
    let golden = golden();
    let cases = golden["args"].as_array().unwrap();
    assert!(cases.len() >= 36);
    for case in cases {
        let input = case["input"].as_str().unwrap();
        let parsed = parse_bash_args(input);
        match &case["result"] {
            Value::String(error) => assert_eq!(parsed.unwrap_err(), *error, "input {input:?}"),
            ok => {
                let args = parsed.unwrap_or_else(|e| panic!("input {input:?}: {e}"));
                assert_eq!(args.command, ok["command"].as_str().unwrap(), "{input:?}");
                assert_eq!(
                    args.description,
                    ok["description"].as_str().unwrap(),
                    "{input:?}"
                );
                assert_eq!(
                    args.timeout_s,
                    ok.get("timeout_s").map(|v| v.as_u64().unwrap())
                );
            }
        }
    }
}

#[test]
fn echo_prints_output_then_the_exit_line() {
    let scratch = Scratch::new("echo");
    let (content, _) = scratch.run("echo hi", 30000.0, 0);
    assert_eq!(content, "hi\n[exit 0, 0s]");
    assert_eq!(fs::read(output_file(&scratch)).unwrap(), b"hi\n");
}

#[test]
fn exit_status_shows_in_the_exit_line() {
    let scratch = Scratch::new("exit3");
    let (content, _) = scratch.run("exit 3", 30000.0, 0);
    assert_eq!(content, "[exit 3, 0s]");
}

#[test]
fn stdout_and_stderr_come_back_interleaved() {
    let scratch = Scratch::new("interleave");
    let (content, _) = scratch.run(
        "echo out1; echo err1 >&2; echo out2; echo err2 >&2",
        30000.0,
        0,
    );
    assert_eq!(content, "out1\nerr1\nout2\nerr2\n[exit 0, 0s]");
}

#[test]
fn cd_is_tracked_and_exports_are_not() {
    let scratch = Scratch::new("cd");
    let mut ctx = scratch.ctx(30000.0, 0, None);
    let mut call = |command: &str| {
        let outcome = run_bash(
            BashArgs {
                command: command.to_string(),
                description: String::new(),
                timeout_s: None,
            },
            &ctx,
        );
        ctx.cwd = outcome.cwd.clone();
        outcome
    };
    let first = call("export MIZERO_TEST_VAR=1; cd /tmp");
    assert_eq!(first.cwd, Path::new("/tmp"));
    let next = call("echo \"${MIZERO_TEST_VAR-unset}\"; pwd");
    assert!(next.content.starts_with("unset\n"), "{}", next.content);
}

#[test]
fn every_golden_run_matches() {
    let golden = golden();
    let runs = golden["runs"].as_array().unwrap();
    assert!(runs.len() >= 30);
    let mut checked = 0;
    for (i, case) in runs.iter().enumerate() {
        let name = case["name"].as_str().unwrap();
        if case.get("rawArgs").is_some() || name == "spawn-enoent" || name.contains("timeout") {
            continue;
        }
        check_run(case, &format!("run{i}"));
        checked += 1;
    }
    assert!(checked >= 26);
}

#[test]
fn a_missing_cwd_falls_back_to_the_nearest_existing_parent() {
    let scratch = Scratch::new("gone");
    let mut ctx = scratch.ctx(30000.0, 0, None);
    ctx.cwd = scratch.work.join("gone").join("deeper");
    let content = run_bash(
        BashArgs {
            command: "pwd".to_string(),
            description: String::new(),
            timeout_s: None,
        },
        &ctx,
    )
    .content;
    assert_eq!(content, format!("{}\n[exit 0, 0s]", scratch.work.display()));
}

#[test]
fn a_missing_shell_reports_spawn_enoent() {
    let scratch = Scratch::new("enoent");
    let ctx = scratch.ctx(30000.0, 0, Some(""));
    let content = run_bash(
        BashArgs {
            command: "echo hi".to_string(),
            description: String::new(),
            timeout_s: None,
        },
        &ctx,
    )
    .content;
    assert_eq!(content, "error: spawn bash ENOENT");
}

#[test]
fn a_fractional_context_timeout_kills_after_that_many_seconds() {
    let scratch = Scratch::new("fraction-timeout");
    let mut ctx = scratch.ctx(30000.0, 0, None);
    ctx.timeout_s = 0.5;
    let content = run_bash(
        BashArgs {
            command: "sleep 3".to_string(),
            description: String::new(),
            timeout_s: None,
        },
        &ctx,
    )
    .content;
    assert_eq!(content, "[killed after 0.5s timeout]");
}

#[test]
fn a_set_timeout_does_not_disturb_a_fast_command() {
    let scratch = Scratch::new("timeout");
    let ctx = scratch.ctx(30000.0, 0, None);
    let content = run_bash(
        BashArgs {
            command: "echo quick".to_string(),
            description: "d".to_string(),
            timeout_s: Some(5),
        },
        &ctx,
    )
    .content;
    assert_eq!(content, "quick\n[exit 0, 0s]");
}

#[test]
fn the_api_key_and_the_named_variable_are_stripped_from_the_child() {
    let scratch = Scratch::new("env");
    let (content, _) = scratch.run(
        "echo \"${MIZERO_API_KEY-unset}|${MY_KEY_VAR-unset}\"",
        30000.0,
        0,
    );
    assert_eq!(content, "unset|unset\n[exit 0, 0s]");
    assert!(!content.contains("canary"));
}

#[test]
fn cat_dev_tty_fails_at_once_and_only_fds_0_1_2_are_open() {
    let golden = golden();
    for name in ["tty-fails", "fds-only-0-1-2", "stdin-is-closed"] {
        let case = golden["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == name)
            .unwrap();
        let start = std::time::Instant::now();
        check_run(case, name);
        assert!(start.elapsed().as_secs() < 20, "{name} hung");
    }
}

#[test]
fn seconds_print_as_the_golden_does() {
    let golden = golden();
    let runs = golden["secondsRuns"].as_array().unwrap();
    assert_eq!(runs.len(), 16);
    for case in runs {
        let scratch = Scratch::new("seconds");
        let ms = case["ms"].as_u64().unwrap();
        let (content, _) = scratch.run("true", 30000.0, ms);
        assert_eq!(content, case["content"].as_str().unwrap(), "ms {ms}");
    }
}

#[test]
fn output_is_cut_by_bytes_with_replacement_characters() {
    let golden = golden();
    let cuts = golden["cuts"].as_array().unwrap();
    assert_eq!(cuts.len(), 25);
    for case in cuts {
        let scratch = Scratch::new("cut");
        let command = case["command"].as_str().unwrap();
        let max = case["maxChars"].as_u64().unwrap() as usize;
        let (content, _) = scratch.run(command, max as f64, 0);
        assert_eq!(
            content,
            scratch.expand(case["content"].as_str().unwrap()),
            "{}",
            case["name"]
        );
        let size = fs::metadata(output_file(&scratch)).unwrap().len();
        let expected = case["sizeBytes"].as_u64().unwrap();
        assert!(size == expected || size == expected + 1, "{}", case["name"]);
    }
}

#[test]
fn a_31000_byte_output_cuts_15000_from_each_end() {
    let scratch = Scratch::new("big");
    let (content, _) = scratch.run("head -c 31000 /dev/zero | tr '\\0' x", 30000.0, 0);
    let marker = format!(
        "\n[1000 bytes truncated; full output: {}]\n",
        output_file(&scratch).display()
    );
    let (head, rest) = content.split_once(&marker).unwrap();
    assert_eq!(head.len(), 15000);
    assert_eq!(rest, format!("{}\n[exit 0, 0s]", "x".repeat(15000)));
}

#[test]
fn signals_end_the_exit_line_with_the_signal_name() {
    let golden = golden();
    let signals = golden["signals"].as_array().unwrap();
    assert_eq!(signals.len(), 20);
    for case in signals {
        let scratch = Scratch::new("signal");
        let command = case["command"].as_str().unwrap();
        let (content, _) = scratch.run(command, 30000.0, 0);
        assert_eq!(content, case["content"].as_str().unwrap(), "{command}");
    }
}

#[test]
fn sigterm_ends_with_sigterm() {
    let scratch = Scratch::new("term");
    let (content, _) = scratch.run("kill -TERM $$", 30000.0, 0);
    assert_eq!(content, "[exit SIGTERM, 0s]");
}

#[cfg(target_os = "macos")]
#[test]
fn signal_name_follows_the_macos_table() {
    let golden = golden();
    let table = golden["signalTable"].as_object().unwrap();
    assert!(table.len() >= 30);
    for (name, number) in table {
        let number = number.as_i64().unwrap() as i32;
        if name == "SIGIOT" {
            continue;
        }
        assert_eq!(sys::signal_name(number), Some(name.as_str()), "{number}");
    }
    assert_eq!(sys::signal_name(0), None);
    assert_eq!(sys::signal_name(200), None);
}

fn lingering(marker: &str) -> bool {
    Command::new("pgrep")
        .args(["-f", marker])
        .status()
        .unwrap()
        .success()
}

fn marker_process_count(marker: &str) -> usize {
    let output = Command::new("pgrep").args(["-f", marker]).output().unwrap();
    String::from_utf8_lossy(&output.stdout).lines().count()
}

fn unique_marker(tag: &str) -> String {
    format!("sleep 60.{}{tag}", std::process::id())
}

#[test]
fn a_timeout_of_one_second_kills_both_sleeps_of_the_group() {
    let scratch = Scratch::new("group-timeout");
    let marker = unique_marker("1");
    let ctx = scratch.ctx(30000.0, 0, None);
    let start = std::time::Instant::now();
    let content = run_bash(
        BashArgs {
            command: format!("{marker} & {marker}"),
            description: String::new(),
            timeout_s: Some(1),
        },
        &ctx,
    )
    .content;
    assert_eq!(content, "[killed after 1s timeout]");
    assert!(start.elapsed().as_secs() < 10);
    assert!(!lingering(&marker));
}

#[test]
fn an_abort_flag_set_before_the_call_ends_at_once_as_aborted() {
    let scratch = Scratch::new("abort-before");
    let ctx = scratch.ctx(30000.0, 0, None);
    ctx.abort.store(true, Ordering::SeqCst);
    let outcome = run_bash(
        BashArgs {
            command: "echo never".to_string(),
            description: String::new(),
            timeout_s: None,
        },
        &ctx,
    );
    assert_eq!(outcome.content, "[killed: aborted]");
    assert_eq!(outcome.cwd, scratch.work);
}

#[test]
fn an_abort_flag_set_mid_run_kills_the_group_and_keeps_the_output_so_far() {
    let scratch = Scratch::new("abort-mid");
    let marker = unique_marker("2");
    let ctx = scratch.ctx(30000.0, 0, None);
    let flag = ctx.abort.clone();
    let output_path = output_file(&scratch);
    let waited_marker = marker.clone();
    let setter = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let mut seen = false;
        while !seen && std::time::Instant::now() < deadline {
            seen = fs::read_to_string(&output_path).is_ok_and(|text| text.contains("hi"))
                && marker_process_count(&waited_marker) >= 2;
            if !seen {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
        flag.store(true, Ordering::SeqCst);
        seen
    });
    let start = std::time::Instant::now();
    let outcome = run_bash(
        BashArgs {
            command: format!("echo hi; {marker} & {marker}"),
            description: String::new(),
            timeout_s: None,
        },
        &ctx,
    );
    assert!(
        setter.join().unwrap(),
        "hi and the background member were never both seen"
    );
    assert_eq!(outcome.content, "hi\n[killed: aborted]");
    assert_eq!(outcome.cwd, scratch.work);
    assert!(start.elapsed().as_secs() < 10);
    assert!(!lingering(&marker));
}

#[test]
fn a_nohup_background_job_returns_at_once_and_keeps_running() {
    let scratch = Scratch::new("nohup");
    let marker = unique_marker("3");
    let start = std::time::Instant::now();
    let (content, _) = scratch.run(&format!("nohup {marker} >/dev/null 2>&1 &"), 30000.0, 0);
    let quick = start.elapsed().as_secs() < 5;
    let running = lingering(&marker);
    let _ = Command::new("pkill").args(["-f", &marker]).status();
    assert_eq!(content, "[exit 0, 0s]");
    assert!(quick);
    assert!(running);
}

#[test]
fn the_child_is_its_own_process_group_leader() {
    let scratch = Scratch::new("group-leader");
    let (content, _) = scratch.run(
        "[ \"$(ps -o pgid= -p $$ | tr -d ' ')\" = \"$$\" ] && echo own-group",
        30000.0,
        0,
    );
    assert_eq!(content, "own-group\n[exit 0, 0s]");
}

#[test]
fn the_child_env_sets_pager_to_cat() {
    let scratch = Scratch::new("pager");
    let (content, _) = scratch.run("echo \"$PAGER\"", 30000.0, 0);
    assert_eq!(content, "cat\n[exit 0, 0s]");
}
