use crate::jsnum::js_number;
use crate::nodecompat::{
    decode_lone_surrogates, js_trim, node_error, node_spawn_error, replace_lone_surrogates,
};
use crate::sys;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const MAX_TIMEOUT_S: f64 = 2147483.0;
const KILL_ATTEMPTS: u32 = 100;

#[derive(Debug)]
pub struct BashArgs {
    pub command: String,
    pub description: String,
    pub timeout_s: Option<u64>,
}

pub struct BashCtx {
    pub session_dir: PathBuf,
    pub cwd: PathBuf,
    pub turn: u32,
    pub call: u32,
    pub timeout_s: f64,
    pub max_chars: f64,
    pub key_var: String,
    pub abort: Arc<AtomicBool>,
    pub parent_env: Vec<(String, String)>,
    pub clock: Box<dyn Fn() -> u64>,
}

pub struct BashOutcome {
    pub cwd: PathBuf,
    pub content: String,
    pub fatal: Option<String>,
    pub exit: Option<String>,
    pub seconds: f64,
    pub killed: bool,
    pub path: PathBuf,
}

pub fn parse_bash_args(text: &str) -> Result<BashArgs, String> {
    let Ok(parsed) = serde_json::from_str::<Value>(&decode_lone_surrogates(text)) else {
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

fn read_ends(path: &Path, max: f64) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len() as usize;
    let half = if size as f64 > max {
        (max / 2.0).floor()
    } else {
        size as f64
    };
    if half < 0.0 {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    let half = half as usize;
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
    if size as f64 <= max {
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

fn spawn_error_text(error: &std::io::Error) -> String {
    format!("error: {}", node_spawn_error(error))
}

static RUNNING_GROUP: AtomicU32 = AtomicU32::new(0);
static SPAWN: Mutex<()> = Mutex::new(());
static EXITING: AtomicBool = AtomicBool::new(false);

fn lock() -> MutexGuard<'static, ()> {
    SPAWN.lock().unwrap_or_else(PoisonError::into_inner)
}

fn kill_until_gone(group: u32) {
    for _ in 0..KILL_ATTEMPTS {
        if !sys::kill_process_group(group, sys::SIGKILL) {
            return;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

pub fn begin_exit() {
    if EXITING.swap(true, Ordering::SeqCst) {
        return;
    }
    let guard = lock();
    let group = RUNNING_GROUP.swap(0, Ordering::SeqCst);
    if group != 0 {
        sys::kill_process_group(group, sys::SIGSTOP);
        kill_until_gone(group);
    }
    std::mem::forget(guard);
}

pub fn unless_exiting(act: impl FnOnce()) {
    let _guard = lock();
    if !EXITING.load(Ordering::SeqCst) {
        act();
    }
}

pub fn run_bash(args: BashArgs, ctx: &BashCtx) -> BashOutcome {
    let aborted = || BashOutcome {
        cwd: ctx.cwd.clone(),
        content: "[killed: aborted]".to_string(),
        fatal: None,
        exit: None,
        seconds: 0.0,
        killed: true,
        path: PathBuf::new(),
    };
    let guard = lock();
    if ctx.abort.load(Ordering::SeqCst) || EXITING.load(Ordering::SeqCst) {
        return aborted();
    }
    let timeout_s = args
        .timeout_s
        .map_or(ctx.timeout_s, |seconds| seconds as f64);
    let dir = nearest_existing_directory(&ctx.cwd);
    let output_path = ctx
        .session_dir
        .join("outputs")
        .join(format!("t{:03}_c{}.txt", ctx.turn, ctx.call));
    let cwd_file = ctx.session_dir.join("cwd");
    let failed = |content: String, seconds: f64, path: &Path| BashOutcome {
        cwd: dir.clone(),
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
                fatal: Some(node_error(error, "open", &[&output_path]).to_string()),
                ..failed(String::new(), 0.0, &output_path)
            };
        }
    };
    let mut command = Command::new("bash");
    command
        .arg("-lc")
        .arg(format!(
            "trap 'pwd > \"$MIZERO_CWD_FILE\"' EXIT; {}",
            replace_lone_surrogates(&args.command)
        ))
        .current_dir(&dir)
        .env_clear();
    for (name, value) in &ctx.parent_env {
        if name != "MIZERO_API_KEY" {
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
    if !ctx.key_var.is_empty() {
        command.env_remove(&ctx.key_var);
    }
    sys::spawn_in_new_session(&mut command);
    let started = (ctx.clock)();
    let spawned = command.spawn();
    if let Ok(child) = &spawned {
        RUNNING_GROUP.store(child.id(), Ordering::SeqCst);
    }
    drop(guard);
    let seconds_since =
        |from: u64| ((ctx.clock)().saturating_sub(from) as f64 / 100.0).round() / 10.0;
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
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
            Ok(None)
                if !killed && (Instant::now() >= deadline || ctx.abort.load(Ordering::SeqCst)) =>
            {
                killed = true;
                sys::kill_process_group(child.id(), sys::SIGSTOP);
                sys::kill_process_group(child.id(), sys::SIGKILL);
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(error) => {
                RUNNING_GROUP.store(0, Ordering::SeqCst);
                sys::kill_process_group(child.id(), sys::SIGKILL);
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
    RUNNING_GROUP.store(0, Ordering::SeqCst);
    if killed {
        kill_until_gone(child.id());
    }
    let seconds = seconds_since(started);
    let tracked = if killed {
        None
    } else {
        fs::read_to_string(&cwd_file)
            .ok()
            .map(|text| js_trim(&text).to_string())
            .filter(|text| !text.is_empty())
    };
    let cwd = tracked.map_or(dir, PathBuf::from);
    let mut output_text = read_ends(&output_path, ctx.max_chars).unwrap_or_default();
    if !output_text.is_empty() && !output_text.ends_with('\n') {
        output_text.push('\n');
    }
    let exit = exit_label(status);
    let tail = if killed && ctx.abort.load(Ordering::SeqCst) {
        "[killed: aborted]".to_string()
    } else if killed {
        format!("[killed after {}s timeout]", js_number(timeout_s))
    } else {
        format!("[exit {exit}, {}s]", js_number(seconds))
    };
    BashOutcome {
        cwd,
        content: output_text + &tail,
        fatal: None,
        exit: Some(exit),
        seconds,
        killed,
        path: output_path,
    }
}

#[cfg(test)]
mod tests;
