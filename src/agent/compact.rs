use crate::agent::turn_loop::AgentError;
use crate::llm::types::Message;
use crate::nodecompat::js_trim;

pub const RESERVE: u32 = 16000;
pub const SUMMARY_PROMPT: &str = "Summarize the conversation above for a continuation. Use these headings: Goal, Constraints, Done, In progress, Decisions, Next steps, Critical context. Keep file paths, error messages and names verbatim.";

pub struct Compacted {
    pub messages: Vec<Message>,
    pub before: usize,
    pub after: usize,
}

fn units(text: &str) -> f64 {
    text.encode_utf16().count() as f64
}

fn token_estimate(message: &Message) -> f64 {
    let length = match message {
        Message::User { content } | Message::Tool { content, .. } => units(content),
        Message::Loaded { parsed, .. } => return token_estimate(parsed),
        Message::Assistant {
            content,
            tool_calls,
            ..
        } => {
            units(content)
                + tool_calls
                    .iter()
                    .flatten()
                    .map(|call| units(&call.arguments))
                    .sum::<f64>()
        }
    };
    length / 4.0
}

#[allow(dead_code)]
pub fn estimate(system: &str, messages: &[Message]) -> f64 {
    units(system) / 4.0 + messages.iter().map(token_estimate).sum::<f64>()
}

pub fn tail_start(messages: &[Message], budget: f64) -> usize {
    let mut index = messages.len();
    let mut kept = 0.0;
    while index > 0 && kept + token_estimate(&messages[index - 1]) <= budget {
        kept += token_estimate(&messages[index - 1]);
        index -= 1;
    }
    while index > 0
        && matches!(
            messages.get(index).map(Message::plain),
            Some(Message::Tool { .. })
        )
    {
        index -= 1;
    }
    index
}

pub fn compact(
    messages: &[Message],
    context_window: f64,
    summarize: &mut dyn FnMut(Vec<Message>) -> Result<String, AgentError>,
) -> Result<Option<Compacted>, AgentError> {
    let tail_index = tail_start(
        messages,
        20000f64.min((context_window - RESERVE as f64) / 2.0),
    );
    if tail_index == 0 {
        return Ok(None);
    }
    let mut older = messages[..tail_index].to_vec();
    older.push(Message::User {
        content: SUMMARY_PROMPT.to_string(),
    });
    let reply = summarize(older)?;
    let summary = js_trim(&reply);
    if summary.is_empty() {
        return Err(AgentError::Compaction(
            "the model returned an empty summary; nothing was compacted".to_string(),
        ));
    }
    let mut kept = vec![Message::User {
        content: format!("<summary>\n{summary}\n</summary>"),
    }];
    kept.extend_from_slice(&messages[tail_index..]);
    Ok(Some(Compacted {
        after: kept.len(),
        messages: kept,
        before: messages.len(),
    }))
}

#[cfg(test)]
mod tests;
