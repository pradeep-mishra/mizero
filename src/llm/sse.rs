pub struct SseParser {
    buffer: Vec<u8>,
    finished: bool,
    started: bool,
}

impl SseParser {
    pub fn new() -> Self {
        SseParser {
            buffer: Vec::new(),
            finished: false,
            started: false,
        }
    }

    pub fn finished(&self) -> bool {
        self.finished
    }

    pub fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut payloads = Vec::new();
        if self.finished {
            return payloads;
        }
        self.buffer.extend_from_slice(bytes);
        while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let rest = self.buffer.split_off(end + 1);
            let mut line = std::mem::replace(&mut self.buffer, rest);
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let mut text = String::from_utf8_lossy(&line).into_owned();
            if !self.started {
                self.started = true;
                if let Some(rest) = text.strip_prefix('\u{feff}') {
                    text = rest.to_string();
                }
            }
            let Some(data) = text.strip_prefix("data:") else {
                continue;
            };
            let data = data.strip_prefix(' ').unwrap_or(data);
            if data == "[DONE]" {
                self.finished = true;
                self.buffer.clear();
                break;
            }
            payloads.push(data.to_string());
        }
        payloads
    }
}

#[cfg(test)]
mod tests;
