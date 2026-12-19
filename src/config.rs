pub use crate::nodecompat::node_read_error;
use crate::nodecompat::normalize_path;
use serde_json::{Map, Value};
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const DEFAULT_MODEL: &str = "anthropic/claude-opus-5.5";
const PROVIDER_IDS: [&str; 1] = ["chat-completions"];

#[derive(Debug)]
pub enum ConfigError {
    CannotRead(String),
    InvalidJson(String),
    UnknownProvider(String),
    CacheControlNotBool,
    NoApiKey { env_name: Option<String> },
}

impl fmt::Display for ConfigError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            ConfigError::CannotRead(path) => write!(out, "cannot read {path}"),
            ConfigError::InvalidJson(path) => write!(out, "invalid JSON in {path}"),
            ConfigError::UnknownProvider(id) => write!(out, "unknown provider: {id}"),
            ConfigError::CacheControlNotBool => write!(out, "cacheControl must be true or false"),
            ConfigError::NoApiKey {
                env_name: Some(name),
            } => write!(
                out,
                "no API key: set ${name}, apiKey in ~/.mizero/config.json or MIZERO_API_KEY"
            ),
            ConfigError::NoApiKey { env_name: None } => write!(
                out,
                "no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY"
            ),
        }
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug)]
pub struct Config {
    #[allow(dead_code)]
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub model_value: Value,
    pub context_window: Value,
    pub max_output_tokens: Value,
    pub bash_timeout_s: Value,
    pub tool_output_max_chars: Value,
    pub cache_control: bool,
}

#[derive(Default)]
pub struct Flags {
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub model: Option<String>,
}

pub struct Loaded {
    pub config: Config,
    pub key_var: Option<String>,
    pub auth: Arc<dyn Fn() -> Result<String, ConfigError> + Send + Sync>,
}

pub fn env_text(name: &str) -> Option<String> {
    std::env::var_os(name).map(|value| value.to_string_lossy().into_owned())
}

pub fn home_dir(env: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    match env("HOME") {
        Some(home) => PathBuf::from(home),
        None => std::env::home_dir().unwrap_or_default(),
    }
}

fn read_file_config(path: &Path) -> Result<Map<String, Value>, ConfigError> {
    let shown = path.display().to_string();
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Map::new()),
        Err(_) => return Err(ConfigError::CannotRead(shown)),
    };
    match serde_json::from_str(&String::from_utf8_lossy(&bytes)) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(ConfigError::InvalidJson(shown)),
    }
}

fn non_empty(env: &dyn Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    env(name).filter(|value| !value.is_empty())
}

fn text(file: &Map<String, Value>, key: &str, default: &str) -> String {
    match file.get(key) {
        Some(Value::String(value)) => value.clone(),
        Some(other) => other.to_string(),
        None => default.to_string(),
    }
}

fn number_setting(file: &Map<String, Value>, key: &str, default: u64) -> Value {
    match file.get(key) {
        Some(value @ Value::Number(_)) => value.clone(),
        _ => default.into(),
    }
}

pub fn load_config(
    flags: Flags,
    env: &dyn Fn(&str) -> Option<String>,
    home: &Path,
) -> Result<Loaded, ConfigError> {
    let file = read_file_config(&normalize_path(&home.join(".mizero").join("config.json")))?;
    let pick = |flag: Option<String>, name: &str, key: &str, default: &str| {
        flag.or_else(|| non_empty(env, name))
            .unwrap_or_else(|| text(&file, key, default))
    };
    let provider = pick(
        flags.provider,
        "MIZERO_PROVIDER",
        "provider",
        PROVIDER_IDS[0],
    );
    let base_url = pick(
        flags.base_url,
        "MIZERO_BASE_URL",
        "baseURL",
        "https://openrouter.ai/api/v1",
    );
    let model_override = flags.model.or_else(|| non_empty(env, "MIZERO_MODEL"));
    let model_value = match (model_override, file.get("model")) {
        (Some(model), _) => Value::String(model),
        (None, Some(value)) => value.clone(),
        (None, None) => Value::String(DEFAULT_MODEL.to_string()),
    };
    let model = match &model_value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number
            .as_f64()
            .map_or_else(|| "null".to_string(), |value| value.to_string()),
        other => other.to_string(),
    };
    if !PROVIDER_IDS.contains(&provider.as_str()) {
        return Err(ConfigError::UnknownProvider(provider));
    }
    let cache_control = match file.get("cacheControl") {
        None => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(ConfigError::CacheControlNotBool),
    };
    let config = Config {
        provider,
        base_url,
        model,
        model_value,
        context_window: number_setting(&file, "contextWindow", 400000),
        max_output_tokens: number_setting(&file, "maxOutputTokens", 32000),
        bash_timeout_s: number_setting(&file, "bashTimeoutS", 120),
        tool_output_max_chars: number_setting(&file, "toolOutputMaxChars", 30000),
        cache_control,
    };
    let api_key = file.get("apiKey").and_then(Value::as_str);
    let is_reference = api_key.is_some_and(|value| value.starts_with('$'));
    let key_var = api_key
        .filter(|_| is_reference)
        .map(|value| value[1..].to_string())
        .filter(|name| !name.is_empty());
    let from_source = if is_reference {
        key_var.as_deref().and_then(|name| non_empty(env, name))
    } else {
        api_key.map(str::to_string)
    };
    let key = non_empty(env, "MIZERO_API_KEY")
        .or(from_source)
        .filter(|value| !value.is_empty());
    let missing_name = key_var.clone();
    let auth = Arc::new(move || match &key {
        Some(key) => Ok(format!("Bearer {key}")),
        None => Err(ConfigError::NoApiKey {
            env_name: missing_name.clone(),
        }),
    });
    Ok(Loaded {
        config,
        key_var,
        auth,
    })
}

#[cfg(test)]
mod tests;
