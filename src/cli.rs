use crate::config::{ConfigError, Flags, home_dir, load_config};
use std::fmt;
use std::io::IsTerminal;

const ONE_SHOT_FLAGS: [&str; 6] = [
    "-p",
    "--resume",
    "--model",
    "--confirm",
    "--json",
    "--version",
];

#[derive(Debug)]
pub enum CliError {
    Usage(String),
    Config(ConfigError),
}

impl fmt::Display for CliError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            CliError::Usage(text) => write!(out, "{text}"),
            CliError::Config(error) => write!(out, "{error}"),
        }
    }
}

impl std::error::Error for CliError {}

impl From<ConfigError> for CliError {
    fn from(error: ConfigError) -> Self {
        CliError::Config(error)
    }
}

fn flag_value<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    let index = args.iter().position(|arg| arg == name)?;
    Some(args.get(index + 1).map_or("", String::as_str))
}

fn check_usage(args: &[String], model: Option<&str>) -> Result<(), CliError> {
    let one_shot = args.iter().any(|arg| arg == "-p");
    let prompt = args
        .iter()
        .position(|arg| arg == "-p")
        .and_then(|index| args.get(index + 1))
        .map_or("-", String::as_str);
    let unknown = args
        .iter()
        .find(|arg| arg.starts_with('-') && !ONE_SHOT_FLAGS.contains(&arg.as_str()));
    let confirm = args.iter().any(|arg| arg == "--confirm");
    let usage = |text: &str| Err(CliError::Usage(text.to_string()));
    if model.is_some_and(|name| name.is_empty() || name.starts_with('-')) {
        usage("--model needs a model name")
    } else if one_shot && confirm {
        usage("--confirm needs the interactive terminal")
    } else if one_shot && prompt.starts_with('-') {
        usage("-p needs a prompt, for example: mizero -p \"count files here\"")
    } else if let (true, Some(flag)) = (one_shot, unknown) {
        Err(CliError::Usage(format!("unknown flag: {flag}")))
    } else if !one_shot && !(std::io::stdin().is_terminal() && std::io::stdout().is_terminal()) {
        usage(
            "mizero needs an interactive terminal; for a one-shot run use mizero -p \"your prompt\"",
        )
    } else {
        Ok(())
    }
}

fn start(args: &[String]) -> Result<(), CliError> {
    let model = flag_value(args, "--model");
    check_usage(args, model)?;
    let env = |name: &str| std::env::var(name).ok();
    let flags = Flags {
        model: model.map(str::to_string),
        ..Flags::default()
    };
    let loaded = load_config(flags, &env, &home_dir(&env))?;
    (loaded.auth)()?;
    Err(CliError::Usage("not implemented yet".to_string()))
}

pub fn run(args: Vec<String>) -> i32 {
    if args.iter().any(|arg| arg == "--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return 0;
    }
    match start(&args) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("error: {error}");
            1
        }
    }
}
