use crate::headless;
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
}

impl fmt::Display for CliError {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            CliError::Usage(text) => write!(out, "{text}"),
        }
    }
}

impl std::error::Error for CliError {}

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

fn start(args: &[String]) -> Result<i32, CliError> {
    let model = flag_value(args, "--model");
    check_usage(args, model)?;
    let Some(at) = args.iter().position(|arg| arg == "-p") else {
        return Err(CliError::Usage(
            "the interactive terminal arrives in a later plan".to_string(),
        ));
    };
    let json = args.iter().any(|arg| arg == "--json");
    let resume = flag_value(args, "--resume")
        .map(|value| if value.starts_with('-') { "" } else { value }.to_string());
    Ok(headless::run(
        &args[at + 1],
        json,
        model.map(str::to_string),
        resume,
    ))
}

pub fn run(args: Vec<String>) -> i32 {
    if args.iter().any(|arg| arg == "--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return 0;
    }
    match start(&args) {
        Ok(code) => code,
        Err(error) => {
            eprintln!("error: {error}");
            1
        }
    }
}
