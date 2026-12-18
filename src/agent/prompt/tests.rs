use super::*;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

const PROMPT: &str = include_str!("../../../test/golden/prompt.json");

fn golden() -> Value {
    serde_json::from_str(PROMPT).unwrap()
}

struct Root(PathBuf);

impl Root {
    fn new(tag: &str) -> Root {
        let path = std::env::temp_dir().join(format!("mizero-prompt-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Root(path.canonicalize().unwrap())
    }

    fn local(&self, text: &str) -> String {
        text.replace("<ROOT>", self.0.to_str().unwrap())
    }
}

impl Drop for Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn inputs(root: &Root, case: &Value) -> PromptInputs {
    let given = &case["inputs"];
    let text = |key: &str| root.local(given[key].as_str().unwrap());
    PromptInputs {
        cwd: PathBuf::from(text("cwd")),
        model: given["model"].as_str().unwrap().to_string(),
        transcript_path: PathBuf::from(text("transcriptPath")),
        platform: given["platform"].as_str().unwrap().to_string(),
        release: given["release"].as_str().unwrap().to_string(),
        date: given["date"].as_str().unwrap().to_string(),
        home_env: given["HOME"].as_str().map(|home| root.local(home)),
        passwd_home: PathBuf::from(text("passwdHome")),
    }
}

fn place_files(root: &Root, case: &Value) {
    for (path, body) in case["inputs"]["files"].as_object().unwrap() {
        let path = PathBuf::from(root.local(path));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, body.as_str().unwrap()).unwrap();
    }
    let cwd = root.local(case["inputs"]["cwd"].as_str().unwrap());
    fs::create_dir_all(cwd).unwrap();
}

#[test]
fn every_golden_case_gives_its_prompt() {
    let golden = golden();
    let cases = golden["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 13);
    for (i, case) in cases.iter().enumerate() {
        if case["name"] == "home-empty-uses-passwd" {
            continue;
        }
        let root = Root::new(&format!("case{i}"));
        place_files(&root, case);
        let text = system_prompt(&inputs(&root, case));
        assert_eq!(
            text,
            root.local(case["output"].as_str().unwrap()),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn agents_sections_are_appended_as_hash_path() {
    let golden = golden();
    let case = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "agents-both")
        .unwrap();
    let root = Root::new("both");
    place_files(&root, case);
    let text = system_prompt(&inputs(&root, case));
    let project = root.0.join("work/project/AGENTS.md");
    let global = root.0.join("home/.mizero/AGENTS.md");
    let tail = format!(
        "\n\n# {}\n\nProject rule.\n\n# {}\n\nGlobal rule.",
        project.display(),
        global.display()
    );
    assert!(text.ends_with(&tail), "{text}");
}

#[test]
fn macos_is_named_darwin_and_other_platforms_pass_through() {
    assert_eq!(platform_name("macos"), "darwin");
    assert_eq!(platform_name("linux"), "linux");
}

#[test]
fn the_os_line_joins_the_platform_and_the_release() {
    let golden = golden();
    let darwin = golden["cases"][0]["output"].as_str().unwrap();
    assert!(darwin.contains("\n- OS: darwin 27.2.0\n"));
    let linux = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "linux-os-line")
        .unwrap();
    assert!(
        linux["output"]
            .as_str()
            .unwrap()
            .contains("\n- OS: linux 6.8.0-45-generic\n")
    );
}

#[test]
fn home_comes_from_home_first_and_an_empty_home_stays_empty_like_node() {
    let passwd = Path::new("/passwd/home");
    assert_eq!(resolve_home(Some("/x"), passwd), PathBuf::from("/x"));
    assert_eq!(resolve_home(Some(""), passwd), PathBuf::new());
    assert_eq!(resolve_home(None, passwd), PathBuf::from("/passwd/home"));
}

#[test]
fn an_empty_home_reads_agents_from_the_relative_dot_mizero_folder() {
    let golden = golden();
    let cases = golden["cases"].as_array().unwrap();
    let find = |name: &str| cases.iter().find(|c| c["name"] == name).unwrap();
    let case = find("home-empty-uses-passwd");
    assert!(!Path::new(".mizero/AGENTS.md").exists());
    let root = Root::new("empty-home");
    place_files(&root, case);
    let text = system_prompt(&inputs(&root, case));
    assert_eq!(text, root.local(find("plain")["output"].as_str().unwrap()));
    assert!(!text.contains("From the passwd home."));
}
