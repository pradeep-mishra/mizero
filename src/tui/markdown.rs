pub fn escape_controls(text: &str) -> String {
    text.replace('\t', "  ")
        .chars()
        .map(|character| match character {
            '\n' => "\n".to_string(),
            '\x00'..='\x1f' | '\x7f' => format!("^{}", (character as u8 ^ 64) as char),
            other => other.to_string(),
        })
        .collect()
}
