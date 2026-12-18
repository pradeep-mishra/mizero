use crate::jsnum::to_fixed_1;

pub struct StatusInput {
    pub turn: u64,
    pub context: u64,
    pub window: u64,
    pub input: u64,
    pub output: u64,
    pub ms: u64,
}

pub fn format_tokens(count: u64) -> String {
    if count < 1000 {
        return count.to_string();
    }
    let fixed = to_fixed_1(count as f64 / 1000.0);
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
