use crate::jsnum::{js_number, to_fixed_1};

pub trait Tokens: Copy {
    fn to_f64(self) -> f64;
}

impl Tokens for u64 {
    fn to_f64(self) -> f64 {
        self as f64
    }
}

impl Tokens for f64 {
    fn to_f64(self) -> f64 {
        self
    }
}

pub struct StatusInput<N = u64> {
    pub turn: u64,
    pub context: N,
    pub window: N,
    pub input: N,
    pub output: N,
    pub ms: u64,
}

pub fn format_tokens<N: Tokens>(count: N) -> String {
    let count = count.to_f64();
    if count < 1000.0 {
        return js_number(count).to_string();
    }
    let fixed = to_fixed_1(count / 1000.0);
    format!("{}k", fixed.strip_suffix(".0").unwrap_or(&fixed))
}

pub fn status_line<N: Tokens>(input: &StatusInput<N>) -> String {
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
