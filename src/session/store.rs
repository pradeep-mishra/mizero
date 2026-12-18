use crate::entropy;
use crate::jsnum::{js_number, normalize_numbers};
use crate::llm::types::Message;
use crate::nodecompat::{create_dir_all, current_dir, node_error, normalize_path};
use crate::session::journal::{iso_time, now_ms};
use crate::session::transcript::read_message_list;
use crate::sys::{self, LocalTime};
use serde_json::{Map, Value};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub struct Meta {
    pub id: String,
    pub cwd: String,
    pub model: Value,
    pub created_at: String,
    pub turns: u64,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub transcript_hash: String,
    pub tracked_cwd: String,
}

impl Meta {
    pub fn to_text(&self) -> String {
        self.text_over(&Map::new())
    }

    pub fn text_over(&self, as_read: &Map<String, Value>) -> String {
        let mut map = as_read.clone();
        map.insert("id".into(), self.id.clone().into());
        map.insert("cwd".into(), self.cwd.clone().into());
        map.insert("model".into(), normalize_numbers(&self.model));
        map.insert("createdAt".into(), self.created_at.clone().into());
        map.insert("turns".into(), self.turns.into());
        map.insert("inputTokens".into(), js_number(self.input_tokens));
        map.insert("outputTokens".into(), js_number(self.output_tokens));
        map.insert("transcriptHash".into(), self.transcript_hash.clone().into());
        map.insert("trackedCwd".into(), self.tracked_cwd.clone().into());
        serde_json::to_string_pretty(&normalize_numbers(&Value::Object(map))).unwrap_or_default()
    }

    pub fn from_json(value: &Value) -> Option<Meta> {
        let text = |key: &str| value.get(key)?.as_str().map(str::to_string);
        let number = |key: &str| value.get(key)?.as_f64();
        Some(Meta {
            id: text("id")?,
            cwd: text("cwd")?,
            model: value.get("model")?.clone(),
            created_at: text("createdAt")?,
            turns: value.get("turns")?.as_u64()?,
            input_tokens: number("inputTokens")?,
            output_tokens: number("outputTokens")?,
            transcript_hash: text("transcriptHash")?,
            tracked_cwd: text("trackedCwd")?,
        })
    }
}

#[derive(Debug)]
pub enum SessionError {
    NothingToResume(PathBuf),
    UnknownName { id: String, root: PathBuf },
    UnreadableMeta(String),
    InvalidTranscripts(String),
}

impl fmt::Display for SessionError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            SessionError::NothingToResume(root) => {
                write!(out, "no session to resume in {}", root.display())
            }
            SessionError::UnknownName { id, root } => {
                write!(out, "no session named {id} in {}", root.display())
            }
            SessionError::UnreadableMeta(id) => {
                write!(out, "session {id} has no readable meta.json")
            }
            SessionError::InvalidTranscripts(id) => write!(
                out,
                "session {id} has no valid transcript.json or transcript.last_good.json"
            ),
        }
    }
}

impl std::error::Error for SessionError {}

pub struct LoadedSession {
    pub dir: PathBuf,
    pub meta: Meta,
    pub meta_as_read: Map<String, Value>,
    pub messages: Vec<Message>,
    pub notice: String,
}

pub fn session_id_from(time: &LocalTime, random: &[u8]) -> String {
    let hex: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}{:02}{:02}-{:02}{:02}{:02}-{hex}",
        time.year, time.month, time.day, time.hour, time.minute, time.second
    )
}

pub fn new_session_id() -> String {
    session_id_from(
        &sys::local_time((now_ms() / 1000) as i64),
        &entropy::random_bytes(2),
    )
}

pub fn sessions_root(home: &Path) -> PathBuf {
    normalize_path(&home.join(".mizero").join("sessions"))
}

pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        create_dir_all(parent)?;
    }
    let mut staging = path.as_os_str().to_owned();
    staging.push(format!(".{}.tmp", std::process::id()));
    let staging = PathBuf::from(staging);
    fs::write(&staging, data).map_err(|error| node_error(error, "open", &[&staging]))?;
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|error| node_error(error, "rm", &[path]))?;
    }
    fs::rename(&staging, path).map_err(|error| node_error(error, "rename", &[&staging, path]))
}

pub fn save_meta(dir: &Path, meta: &Meta) -> io::Result<()> {
    write_atomic(&dir.join("meta.json"), meta.to_text().as_bytes())
}

pub fn save_meta_over(dir: &Path, meta: &Meta, as_read: &Map<String, Value>) -> io::Result<()> {
    write_atomic(&dir.join("meta.json"), meta.text_over(as_read).as_bytes())
}

pub fn create_session(home: &Path, model: &Value) -> io::Result<(PathBuf, Meta)> {
    let cwd = current_dir()?.display().to_string();
    let id = new_session_id();
    let dir = sessions_root(home).join(&id);
    create_dir_all(&dir.join("outputs"))?;
    let meta = Meta {
        id,
        cwd: cwd.clone(),
        model: model.clone(),
        created_at: iso_time(now_ms()),
        turns: 0,
        input_tokens: 0.0,
        output_tokens: 0.0,
        transcript_hash: String::new(),
        tracked_cwd: cwd,
    };
    save_meta(&dir, &meta)?;
    Ok((dir, meta))
}

pub fn load_session(home: &Path, id: Option<&str>) -> Result<LoadedSession, SessionError> {
    let root = sessions_root(home);
    let mut ids: Vec<String> = fs::read_dir(&root)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .filter_map(|entry| entry.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    let Some(name) = id.map(str::to_string).or_else(|| ids.last().cloned()) else {
        return Err(SessionError::NothingToResume(root));
    };
    if !ids.contains(&name) {
        return Err(SessionError::UnknownName { id: name, root });
    }
    let dir = root.join(&name);
    let (meta, meta_as_read) = fs::read(dir.join("meta.json"))
        .ok()
        .and_then(|bytes| serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok())
        .and_then(|value: Value| Some((Meta::from_json(&value)?, value.as_object()?.clone())))
        .ok_or_else(|| SessionError::UnreadableMeta(name.clone()))?;
    let (messages, notice) = match read_message_list(&dir.join("transcript.json")) {
        Some(messages) => (messages, String::new()),
        None => (
            read_message_list(&dir.join("transcript.last_good.json"))
                .ok_or(SessionError::InvalidTranscripts(name))?,
            "transcript.json is invalid; resuming from transcript.last_good.json".to_string(),
        ),
    };
    Ok(LoadedSession {
        dir,
        meta,
        meta_as_read,
        messages,
        notice,
    })
}

#[cfg(test)]
mod tests;
