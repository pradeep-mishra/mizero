use crate::entropy;
use crate::jsnum::js_number;
use crate::nodecompat::normalize_path;
use crate::session::journal::{iso_time, now_ms};
use crate::sys::{self, LocalTime};
use serde_json::{Map, Value};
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
        let mut map = Map::new();
        map.insert("id".into(), self.id.clone().into());
        map.insert("cwd".into(), self.cwd.clone().into());
        map.insert("model".into(), self.model.clone());
        map.insert("createdAt".into(), self.created_at.clone().into());
        map.insert("turns".into(), self.turns.into());
        map.insert("inputTokens".into(), js_number(self.input_tokens));
        map.insert("outputTokens".into(), js_number(self.output_tokens));
        map.insert("transcriptHash".into(), self.transcript_hash.clone().into());
        map.insert("trackedCwd".into(), self.tracked_cwd.clone().into());
        serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_default()
    }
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

pub fn sessions_root() -> PathBuf {
    let home = std::env::var("HOME")
        .ok()
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
        .unwrap_or_default();
    normalize_path(&home.join(".mizero").join("sessions"))
}

pub fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut staging = path.as_os_str().to_owned();
    staging.push(format!(".{}.tmp", std::process::id()));
    let staging = PathBuf::from(staging);
    fs::write(&staging, data)?;
    if path.is_dir() {
        fs::remove_dir_all(path)?;
    }
    fs::rename(&staging, path)
}

pub fn save_meta(dir: &Path, meta: &Meta) -> io::Result<()> {
    write_atomic(&dir.join("meta.json"), meta.to_text().as_bytes())
}

pub fn create_session(cwd: &str, model: &Value) -> io::Result<(PathBuf, Meta)> {
    let id = new_session_id();
    let dir = sessions_root().join(&id);
    fs::create_dir_all(dir.join("outputs"))?;
    let meta = Meta {
        id,
        cwd: cwd.to_string(),
        model: model.clone(),
        created_at: iso_time(now_ms()),
        turns: 0,
        input_tokens: 0.0,
        output_tokens: 0.0,
        transcript_hash: String::new(),
        tracked_cwd: cwd.to_string(),
    };
    save_meta(&dir, &meta)?;
    Ok((dir, meta))
}

#[cfg(test)]
mod tests;
