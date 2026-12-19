use super::*;
use serde_json::Value;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

const GOLDEN: &str = include_str!("../../test/golden/config.json");

static NEXT_SCRATCH: AtomicUsize = AtomicUsize::new(0);

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn scratch() -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mizero-config-test-{}-{}",
        std::process::id(),
        NEXT_SCRATCH.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn localise(text: &str, root: &Path) -> String {
    if text == "/x" || text.starts_with("/x/") {
        return format!("{}{}", root.display(), text);
    }
    text.replace("<ROOT>", &root.display().to_string())
}

fn write_file(root: &Path, golden_path: &str, content: &Value) {
    let path = PathBuf::from(localise(golden_path, root));
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let text = match content {
        Value::String(raw) => raw.clone(),
        other => other.to_string(),
    };
    fs::write(path, text).unwrap();
}

fn flags_of(case: &Value) -> Flags {
    let text = |key: &str| case["flags"][key].as_str().map(str::to_string);
    Flags {
        provider: text("provider"),
        base_url: text("baseURL"),
        model: text("model"),
    }
}

fn str_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} missing in {value}"))
}

fn assert_config(config: &Config, expected: &Value, name: &str) {
    assert_eq!(
        config.provider,
        str_field(expected, "provider"),
        "{name} provider"
    );
    assert_eq!(
        config.base_url,
        str_field(expected, "baseURL"),
        "{name} baseURL"
    );
    assert_eq!(config.model, str_field(expected, "model"), "{name} model");
    assert_eq!(
        config.context_window,
        expected["contextWindow"].as_u64().unwrap(),
        "{name} contextWindow"
    );
    assert_eq!(
        config.max_output_tokens,
        expected["maxOutputTokens"].as_u64().unwrap(),
        "{name} maxOutputTokens"
    );
    assert_eq!(
        config.bash_timeout_s,
        expected["bashTimeoutS"].as_u64().unwrap(),
        "{name} bashTimeoutS"
    );
    assert_eq!(
        config.tool_output_max_chars,
        expected["toolOutputMaxChars"].as_u64().unwrap(),
        "{name} toolOutputMaxChars"
    );
    assert_eq!(
        config.cache_control,
        expected["cacheControl"].as_bool().unwrap(),
        "{name} cacheControl"
    );
}

fn run_case(case: &Value) {
    let name = str_field(case, "name");
    let root = scratch();
    let env_values: Vec<(String, String)> = case["env"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string()))
        .collect();
    let home_value = env_values
        .iter()
        .find(|(k, _)| k == "HOME")
        .map(|(_, v)| localise(v, &root));
    let home: PathBuf = match &home_value {
        Some(value) if !value.is_empty() => PathBuf::from(value),
        _ => PathBuf::from(localise(str_field(case, "passwdHome"), &root)),
    };
    if let Some(file) = case.get("file") {
        write_file(&root, "<ROOT>/home/.mizero/config.json", file);
    }
    if let Some(files) = case.get("files").and_then(Value::as_object) {
        for (path, content) in files {
            write_file(&root, path, content);
        }
    }
    let config_path = root.join("home/.mizero/config.json");
    if let Some(directory) = case.get("directory").and_then(Value::as_str) {
        fs::create_dir_all(localise(directory, &root)).unwrap();
    }
    if case.get("failure").is_some() {
        fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        fs::write(&config_path, "{}").unwrap();
        fs::set_permissions(&config_path, fs::Permissions::from_mode(0o000)).unwrap();
    }
    let env = |key: &str| -> Option<String> {
        env_values.iter().find(|(k, _)| k == key).map(|(k, v)| {
            if k == "HOME" {
                localise(v, &root)
            } else {
                v.clone()
            }
        })
    };
    let outcome = load_config(flags_of(case), &env, &home);
    if case.get("failure").is_some() {
        fs::set_permissions(&config_path, fs::Permissions::from_mode(0o600)).unwrap();
    }
    match case.get("error").and_then(Value::as_str) {
        Some(expected) => {
            let error = outcome
                .err()
                .unwrap_or_else(|| panic!("{name}: expected an error"));
            assert_eq!(error.to_string(), localise(expected, &root), "{name}");
        }
        None => {
            let loaded = outcome.unwrap_or_else(|error| panic!("{name}: unexpected error {error}"));
            assert_config(&loaded.config, &case["config"], name);
            assert_eq!(
                loaded.key_var.as_deref(),
                case["keyVar"].as_str(),
                "{name} keyVar"
            );
            match case.get("authError").and_then(Value::as_str) {
                Some(expected) => assert_eq!(
                    (loaded.auth)().unwrap_err().to_string(),
                    expected,
                    "{name} authError"
                ),
                None => assert_eq!(
                    (loaded.auth)().unwrap(),
                    case["auth"]["authorization"].as_str().unwrap(),
                    "{name} auth"
                ),
            }
            let debug = format!("{:?}", loaded.config);
            for secret in ["k-env", "k-file", "k-ref", "canary"] {
                assert!(
                    !debug.contains(secret),
                    "{name}: the key shows in the config's Debug text"
                );
            }
        }
    }
    let _ = fs::remove_dir_all(&root);
}

fn cases_named<'a>(golden: &'a Value, wanted: &[&str]) -> Vec<&'a Value> {
    let all = golden["cases"].as_array().unwrap();
    wanted
        .iter()
        .map(|name| {
            all.iter()
                .find(|c| c["name"] == *name)
                .unwrap_or_else(|| panic!("golden has no case {name}"))
        })
        .collect()
}

const FILE_OVERRIDES: [&str; 3] = [
    "file-overrides-everything-it-can",
    "numbers-from-file",
    "empty-object-file",
];
const NOT_AN_OBJECT: [&str; 3] = [
    "invalid-json-array",
    "invalid-json-null",
    "invalid-json-string",
];
const UNSET_REFERENCE: [&str; 2] = ["key-reference-unset", "key-reference-empty-name"];
const UNSET_FLAG: [&str; 2] = ["model-undefined-flag-ignored", "model-file-over-default"];

fn named_below(name: &str) -> bool {
    [
        &FILE_OVERRIDES[..],
        &NOT_AN_OBJECT[..],
        &UNSET_REFERENCE[..],
        &UNSET_FLAG[..],
    ]
    .iter()
    .any(|names| names.contains(&name))
}

#[test]
fn every_golden_case_not_named_in_its_own_test_matches() {
    let golden = golden();
    let cases = golden["cases"].as_array().unwrap();
    assert!(cases.len() >= 50);
    for case in cases
        .iter()
        .filter(|case| !named_below(str_field(case, "name")))
    {
        run_case(case);
    }
}

#[test]
fn defaults_equal_the_golden() {
    let golden = golden();
    let defaults = &golden["defaults"];
    assert_eq!(defaults["contextWindow"], 400000);
    assert_eq!(defaults["maxOutputTokens"], 32000);
    assert_eq!(defaults["bashTimeoutS"], 120);
    assert_eq!(defaults["toolOutputMaxChars"], 30000);
    assert_eq!(defaults["cacheControl"], true);
    let root = scratch();
    let env = |key: &str| (key == "MIZERO_API_KEY").then(|| "k".to_string());
    let loaded = load_config(Flags::default(), &env, &root).unwrap();
    assert_config(&loaded.config, defaults, "defaults");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn precedence_is_flag_over_env_over_file_over_default_for_each_field() {
    let golden = golden();
    let wanted = [
        "model-file-over-default",
        "model-env-over-file",
        "model-flag-over-env",
        "baseurl-file-over-default",
        "baseurl-env-over-file",
        "baseurl-flag-over-env",
        "provider-env-over-file",
        "provider-flag-over-env",
        "key-env-over-file",
        "key-from-file",
        "key-from-reference",
        "key-env-over-reference",
    ];
    for case in cases_named(&golden, &wanted) {
        run_case(case);
    }
    let model = |name: &str| {
        cases_named(&golden, &[name])[0]["config"]["model"]
            .as_str()
            .unwrap()
            .to_string()
    };
    assert_eq!(model("model-file-over-default"), "file-model");
    assert_eq!(model("model-env-over-file"), "env-model");
    assert_eq!(model("model-flag-over-env"), "flag-model");
    assert_eq!(model("model-empty-env-ignored"), "file-model");
}

#[test]
fn every_config_error_text_equals_the_golden() {
    let golden = golden();
    let errors: Vec<&Value> = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c.get("error").is_some())
        .collect();
    let texts: Vec<&str> = errors
        .iter()
        .map(|c| c["error"].as_str().unwrap())
        .collect();
    for expected in [
        "cannot read <ROOT>/home/.mizero/config.json",
        "invalid JSON in <ROOT>/home/.mizero/config.json",
        "unknown provider: x",
        "cacheControl must be true or false",
    ] {
        assert!(texts.contains(&expected), "golden lacks {expected}");
    }
    for case in errors {
        run_case(case);
    }
}

#[test]
fn no_key_text_with_and_without_a_variable_name() {
    let golden = golden();
    let texts: Vec<&str> = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["authError"].as_str())
        .collect();
    assert!(texts.contains(&"no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY"));
    assert!(texts.contains(
        &"no API key: set $MY_KEY_VAR, apiKey in ~/.mizero/config.json or MIZERO_API_KEY"
    ));
    assert_eq!(
        ConfigError::NoApiKey { env_name: None }.to_string(),
        "no API key: set apiKey in ~/.mizero/config.json or MIZERO_API_KEY"
    );
    assert_eq!(
        ConfigError::NoApiKey {
            env_name: Some("MY_KEY_VAR".to_string())
        }
        .to_string(),
        "no API key: set $MY_KEY_VAR, apiKey in ~/.mizero/config.json or MIZERO_API_KEY"
    );
    assert_eq!(
        ConfigError::UnknownProvider("x".to_string()).to_string(),
        "unknown provider: x"
    );
    assert_eq!(
        ConfigError::CacheControlNotBool.to_string(),
        "cacheControl must be true or false"
    );
    assert_eq!(
        ConfigError::CannotRead("/a/b".into()).to_string(),
        "cannot read /a/b"
    );
    assert_eq!(
        ConfigError::InvalidJson("/a/b".into()).to_string(),
        "invalid JSON in /a/b"
    );
}

#[test]
fn a_missing_file_is_fine() {
    let golden = golden();
    run_case(cases_named(&golden, &["missing-file"])[0]);
}

#[test]
fn the_dollar_name_is_read_from_that_variable() {
    let root = scratch();
    fs::create_dir_all(root.join(".mizero")).unwrap();
    fs::write(
        root.join(".mizero/config.json"),
        r#"{"apiKey":"$SOME_NAME"}"#,
    )
    .unwrap();
    let env = |key: &str| (key == "SOME_NAME").then(|| "from-that-var".to_string());
    let loaded = load_config(Flags::default(), &env, &root).unwrap();
    assert_eq!(loaded.key_var.as_deref(), Some("SOME_NAME"));
    assert_eq!((loaded.auth)().unwrap(), "Bearer from-that-var");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn the_home_folder_follows_home_first_then_the_passwd_entry() {
    let golden = golden();
    let passwd = std::env::home_dir().expect("the test machine has a passwd home");
    for entry in golden["homedir"].as_array().unwrap() {
        let name = entry["name"].as_str().unwrap();
        let env_home = entry["env"]
            .get("HOME")
            .and_then(Value::as_str)
            .map(str::to_string);
        let env = move |key: &str| {
            if key == "HOME" {
                env_home.clone()
            } else {
                None
            }
        };
        let resolved = home_dir(&env);
        match name {
            "home-unset" => {
                assert_eq!(entry["homedir"], "<PASSWD_HOME>");
                assert_eq!(resolved, passwd, "{name}");
            }
            "home-empty" => {
                assert_eq!(entry["homedir"], "");
                assert_eq!(
                    resolved,
                    PathBuf::new(),
                    "{name}: Node os.homedir() is empty when HOME is empty"
                );
            }
            _ => assert_eq!(
                resolved,
                PathBuf::from(entry["homedir"].as_str().unwrap()),
                "{name}"
            ),
        }
    }
    for name in ["home-set", "home-unset", "home-trailing-slash"] {
        run_case(cases_named(&golden, &[name])[0]);
    }
}

#[test]
fn an_empty_home_reads_the_relative_dot_mizero_folder_like_node() {
    let root = scratch();
    write_file(
        &root,
        "<ROOT>/passwd-home/.mizero/config.json",
        &serde_json::json!({"model": "from-passwd"}),
    );
    let env = |key: &str| match key {
        "HOME" => Some(String::new()),
        "MIZERO_API_KEY" => Some("k".to_string()),
        _ => None,
    };
    let home = home_dir(&env);
    assert_eq!(home, PathBuf::new());
    assert!(!Path::new(".mizero/config.json").exists());
    let loaded = load_config(Flags::default(), &env, &home).unwrap();
    assert_eq!(loaded.config.model, "anthropic/claude-opus-5.5");
    let _ = fs::remove_dir_all(&root);
}

fn run_named(names: &[&str]) {
    let golden = golden();
    for case in cases_named(&golden, names) {
        run_case(case);
    }
}

#[test]
fn the_file_overrides_the_defaults() {
    run_named(&FILE_OVERRIDES);
}

#[test]
fn a_config_file_that_is_json_but_not_an_object_is_one_plain_line() {
    run_named(&NOT_AN_OBJECT);
}

#[test]
fn an_unset_dollar_reference_names_the_variable_when_auth_is_called() {
    run_named(&UNSET_REFERENCE);
}

#[test]
fn a_flag_left_unset_keeps_the_file_and_default_model() {
    run_named(&UNSET_FLAG);
}
