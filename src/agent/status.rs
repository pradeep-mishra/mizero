use crate::jsnum::{js_number, to_fixed_1};

pub struct StatusInput {
    pub turn: u64,
    pub context: f64,
    pub window: f64,
    pub input: f64,
    pub output: f64,
    pub ms: u64,
}

pub fn format_tokens(count: f64) -> String {
    if count < 1000.0 {
        return js_number(count).to_string();
    }
    let fixed = to_fixed_1(count / 1000.0);
    format!("{}k", fixed.strip_suffix(".0").unwrap_or(&fixed))
}

pub fn status_line(input: &StatusInput) -> String {
    let seconds = input.ms / 1000;
    let time = if seconds < 60 {
        format!("{seconds}s")
    } else {
        format!("{}m{}s", seconds / 60, seconds % 60)
    };
    format!(
        "[mizero] turn {} · context {}/{} · in {} out {} · {time}",
        input.turn,
        format_tokens(input.context),
        format_tokens(input.window),
        format_tokens(input.input),
        format_tokens(input.output)
    )
}

#[cfg(test)]
mod tests;
