use crate::jsnum::js_number;
use crate::nodecompat::js_trim;
use crate::sys;
use serde_json::Value;
use std::cell::RefCell;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const SIGKILL: i32 = 9;
const SIGSTOP: i32 = if cfg!(target_os = "macos") { 17 } else { 19 };
const MAX_TIMEOUT_S: f64 = 2147483.0;

#[derive(Debug)]
pub struct BashArgs {
    pub command: String,
    pub description: String,
    pub timeout_s: Option<u64>,
}

pub struct BashCtx {
    pub session_dir: PathBuf,
    pub cwd: RefCell<PathBuf>,
    pub turn: u32,
    pub call: u32,
    pub timeout_s: u64,
    pub max_chars: usize,
    pub key_var: String,
    pub parent_env: Vec<(String, String)>,
    pub clock: Box<dyn Fn() -> u64>,
}

pub struct BashOutcome {
    pub content: String,
    pub fatal: Option<String>,
    pub exit: Option<String>,
    pub seconds: f64,
    pub killed: bool,
    pub path: PathBuf,
}

fn infinite_numbers_as_null(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut in_string = false;
    while let Some(character) = chars.next() {
        if in_string {
            out.push(character);
            match character {
                '\\' => out.extend(chars.next()),
                '"' => in_string = false,
                _ => {}
            }
        } else if character == '"' {
            in_string = true;
            out.push(character);
        } else if character == '-' || character.is_ascii_digit() {
            let mut token = String::from(character);
            while let Some(next) =
                chars.next_if(|next| "+-.eE".contains(*next) || next.is_ascii_digit())
            {
                token.push(next);
            }
            match token.parse::<f64>() {
                Ok(number) if number.is_infinite() => out.push_str("null"),
                _ => out.push_str(&token),
            }
        } else {
            out.push(character);
        }
    }
    out
}

fn parse_arguments_json(text: &str) -> Option<Value> {
    match serde_json::from_str(text) {
        Ok(parsed) => Some(parsed),
        Err(error) if error.to_string().starts_with("number out of range") => {
            serde_json::from_str(&infinite_numbers_as_null(text)).ok()
        }
        Err(_) => None,
    }
}

pub fn parse_bash_args(text: &str) -> Result<BashArgs, String> {
    let Some(parsed) = parse_arguments_json(text) else {
        return Err("error: arguments are not valid JSON".to_string());
    };
    let command = match parsed.get("command").and_then(Value::as_str) {
        Some(command) if !js_trim(command).is_empty() => command.to_string(),
        _ => return Err("error: command must be a non-empty string".to_string()),
    };
    let timeout_s = match parsed.get("timeout_s") {
        None => None,
        Some(Value::Number(number)) => match number.as_f64() {
            Some(seconds) if seconds.fract() == 0.0 && seconds > 0.0 => Some(seconds as u64),
            _ => return Err("error: timeout_s must be a positive integer".to_string()),
        },
        Some(_) => return Err("error: timeout_s must be a positive integer".to_string()),
    };
    let description = parsed
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Ok(BashArgs {
        command,
        description,
        timeout_s,
    })
}

fn nearest_existing_directory(start: &Path) -> PathBuf {
    let mut dir = start.to_path_buf();
    while !dir.is_dir() {
        match dir.parent() {
            Some(parent) => dir = parent.to_path_buf(),
            None => break,
        }
    }
    dir
}

fn read_ends(path: &Path, max: usize) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len() as usize;
    let half = if size > max { max / 2 } else { size };
    let mut read_at = |position: usize| -> std::io::Result<String> {
        let mut buffer = vec![0u8; half];
        file.seek(SeekFrom::Start(position as u64))?;
        let mut filled = 0;
        while filled < half {
            let count = file.read(&mut buffer[filled..])?;
            if count == 0 {
                break;
            }
            filled += count;
        }
        Ok(String::from_utf8_lossy(&buffer[..filled]).into_owned())
    };
    if size <= max {
        return read_at(0);
    }
    let head = read_at(0)?;
    let tail = read_at(size - half)?;
    Ok(format!(
        "{head}\n[{} bytes truncated; full output: {}]\n{tail}",
        size - 2 * half,
        path.display()
    ))
}

fn exit_label(status: std::process::ExitStatus) -> String {
    match (status.code(), status.signal()) {
        (Some(code), _) => code.to_string(),
        (None, Some(signal)) => {
            sys::signal_name(signal).map_or_else(|| signal.to_string(), str::to_string)
        }
        (None, None) => String::new(),
    }
}

fn node_open_error(error: &std::io::Error, path: &Path) -> String {
    let named = match error.raw_os_error() {
        Some(2) => Some(("ENOENT", "no such file or directory")),
        Some(13) => Some(("EACCES", "permission denied")),
        Some(17) => Some(("EEXIST", "file already exists")),
        Some(20) => Some(("ENOTDIR", "not a directory")),
        Some(21) => Some(("EISDIR", "illegal operation on a directory")),
        Some(24) => Some(("EMFILE", "too many open files")),
        Some(28) => Some(("ENOSPC", "no space left on device")),
        Some(30) => Some(("EROFS", "read-only file system")),
        _ => None,
    };
    match named {
        Some((code, meaning)) => format!("{code}: {meaning}, open '{}'", path.display()),
        None => error.to_string(),
    }
}

fn spawn_error_text(error: &std::io::Error) -> String {
    match error.kind() {
        ErrorKind::NotFound => "error: spawn bash ENOENT".to_string(),
        _ => format!("error: {error}"),
    }
}

#[allow(dead_code)]
pub fn run_bash_detailed(args: BashArgs, ctx: &BashCtx) -> BashOutcome {
    let timeout_s = args.timeout_s.unwrap_or(ctx.timeout_s) as f64;
    run_bash_for(args, ctx, timeout_s)
}

pub fn run_bash_for(args: BashArgs, ctx: &BashCtx, timeout_s: f64) -> BashOutcome {
    let dir = nearest_existing_directory(&ctx.cwd.borrow());
    let output_path = ctx
        .session_dir
        .join("outputs")
        .join(format!("t{:03}_c{}.txt", ctx.turn, ctx.call));
    let cwd_file = ctx.session_dir.join("cwd");
    let failed = |content: String, seconds: f64, path: &Path| BashOutcome {
        content,
        fatal: None,
        exit: None,
        seconds,
        killed: false,
        path: path.to_path_buf(),
    };
    let output = match File::create(&output_path)
        .and_then(|file| file.try_clone().map(|copy| (file, copy)))
    {
        Ok(files) => files,
        Err(error) => {
            return BashOutcome {
                fatal: Some(node_open_error(&error, &output_path)),
                ..failed(String::new(), 0.0, &output_path)
            };
        }
    };
    let mut command = Command::new("bash");
    command
        .arg("-lc")
        .arg(format!(
            "trap 'pwd > \"$MIZERO_CWD_FILE\"' EXIT; {}",
            args.command
        ))
        .current_dir(&dir)
        .env_clear();
    for (name, value) in &ctx.parent_env {
        if name != "MIZERO_API_KEY" && (ctx.key_var.is_empty() || *name != ctx.key_var) {
            command.env(name, value);
        }
    }
    command
        .env("PAGER", "cat")
        .env("GIT_PAGER", "cat")
        .env("CI", "1")
        .env("TERM", "dumb")
        .env("NO_COLOR", "1")
        .env("MIZERO_SESSION", &ctx.session_dir)
        .env("MIZERO_CWD_FILE", &cwd_file)
        .stdin(Stdio::null())
        .stdout(Stdio::from(output.0))
        .stderr(Stdio::from(output.1));
    sys::spawn_in_new_session(&mut command);
    let started = (ctx.clock)();
    let spawned = command.spawn();
    let seconds_since =
        |from: u64| ((ctx.clock)().saturating_sub(from) as f64 / 100.0).round() / 10.0;
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            *ctx.cwd.borrow_mut() = dir;
            return failed(
                spawn_error_text(&error),
                seconds_since(started),
                &output_path,
            );
        }
    };
    let deadline = Instant::now() + Duration::from_secs_f64(timeout_s.clamp(0.0, MAX_TIMEOUT_S));
    let mut killed = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if !killed && Instant::now() >= deadline => {
                killed = true;
                sys::kill_process_group(child.id(), SIGSTOP);
                sys::kill_process_group(child.id(), SIGKILL);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(error) => {
                sys::kill_process_group(child.id(), SIGKILL);
                let _ = child.kill();
                let _ = child.wait();
                return failed(
                    spawn_error_text(&error),
                    seconds_since(started),
                    &output_path,
                );
            }
        }
    };
    let seconds = seconds_since(started);
    let tracked = if killed {
        None
    } else {
        fs::read_to_string(&cwd_file)
            .ok()
            .map(|text| js_trim(&text).to_string())
            .filter(|text| !text.is_empty())
    };
    *ctx.cwd.borrow_mut() = tracked.map_or(dir, PathBuf::from);
    let mut output_text = read_ends(&output_path, ctx.max_chars).unwrap_or_default();
    if !output_text.is_empty() && !output_text.ends_with('\n') {
        output_text.push('\n');
    }
    let exit = exit_label(status);
    let tail = if killed {
        format!("[killed after {}s timeout]", js_number(timeout_s))
    } else {
        format!("[exit {exit}, {}s]", js_number(seconds))
    };
    BashOutcome {
        content: output_text + &tail,
        fatal: None,
        exit: Some(exit),
        seconds,
        killed,
        path: output_path,
    }
}

#[allow(dead_code)]
pub fn run_bash(args: BashArgs, ctx: &BashCtx) -> String {
    run_bash_detailed(args, ctx).content
}

#[cfg(test)]
mod tests;
