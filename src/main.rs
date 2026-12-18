mod agent;
mod cli;
mod config;
mod entropy;
mod headless;
mod jsnum;
mod llm;
mod nodecompat;
mod session;
mod sys;
mod tools;
mod tui;

fn main() {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    std::process::exit(cli::run(args));
}
