use crate::nodecompat::{js_trim, normalize_path};
use crate::sys;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct PromptInputs {
    pub cwd: PathBuf,
    pub model: String,
    pub transcript_path: PathBuf,
    pub platform: String,
    pub release: String,
    pub date: String,
    pub home_env: Option<String>,
    pub passwd_home: PathBuf,
}

pub fn platform_name(platform: &str) -> &str {
    if platform == "macos" {
        "darwin"
    } else {
        platform
    }
}

pub fn local_date(time: &sys::LocalTime) -> String {
    format!("{:04}-{:02}-{:02}", time.year, time.month, time.day)
}

pub fn resolve_home(home_env: Option<&str>, passwd_home: &Path) -> PathBuf {
    match home_env {
        Some(home) => PathBuf::from(home),
        None => passwd_home.to_path_buf(),
    }
}

pub fn current_inputs(cwd: &Path, model: &str, transcript_path: &Path) -> PromptInputs {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64);
    PromptInputs {
        cwd: cwd.to_path_buf(),
        model: model.to_string(),
        transcript_path: transcript_path.to_path_buf(),
        platform: platform_name(std::env::consts::OS).to_string(),
        release: sys::os_release(),
        date: local_date(&sys::local_time(now)),
        home_env: crate::config::env_text("HOME"),
        passwd_home: std::env::home_dir().unwrap_or_default(),
    }
}

pub fn system_prompt(inputs: &PromptInputs) -> String {
    let base = format!(
        "You are mizero, a coding agent with one tool: bash. The approach is yours.

Environment:
- OS: {} {}
- Shell: bash
- cwd: {}
- Date: {}
- Model: {}

Commands:
- Each call runs in a fresh non-interactive `bash -lc` with stdin closed. The cwd carries over between calls; env vars do not.
- Env: PAGER=cat, GIT_PAGER=cat, CI=1, TERM=dumb, NO_COLOR=1, MIZERO_SESSION=<session folder>.
- Each call has a timeout, `timeout_s` (default 120). On timeout the whole process group is killed.
- Run long jobs in the background: `nohup CMD > LOG 2>&1 &`. They outlive the call; poll LOG later.
- stdout and stderr go to one file under the session `outputs/` folder. Long output is truncated in the middle; the full output file path is given.
- Each result ends with `[exit N, Ts]` or `[killed after Ns timeout]`.

Context:
- Your context is in {}: a JSON array of messages (user, assistant with toolCalls, tool with toolCallId). Each tool call keeps its result. It does not hold this system prompt.
- You may edit it to remove noise; it is reloaded before your next call. If it no longer parses as an array of messages, your edit is ignored and a [harness] note says why.
- A status line follows each turn: `[mizero] turn N · context used/window · in X out Y · elapsed`. Context is the prompt tokens of the last call; in and out are the session's total tokens.

Check your work before the final reply. A reply without a tool call ends the task: say what was done and where.",
        inputs.platform,
        inputs.release,
        inputs.cwd.display(),
        inputs.date,
        inputs.model,
        inputs.transcript_path.display()
    );
    let home = resolve_home(inputs.home_env.as_deref(), &inputs.passwd_home);
    let mut files = vec![inputs.cwd.join("AGENTS.md")];
    let global = normalize_path(&home.join(".mizero").join("AGENTS.md"));
    if !files.contains(&global) {
        files.push(global);
    }
    let extra: String = files
        .iter()
        .filter_map(|file| {
            let text = js_trim(&String::from_utf8_lossy(&fs::read(file).ok()?)).to_string();
            (!text.is_empty()).then(|| format!("\n\n# {}\n\n{text}", file.display()))
        })
        .collect();
    base + &extra
}

#[cfg(test)]
mod tests;
