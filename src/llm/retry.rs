use crate::entropy;
use crate::llm::types::{ErrorKind, ProviderError};

pub const MAX_TRIES: u32 = 5;
pub const EMPTY_TRIES: u32 = 4;
const MAX_RETRY_AFTER_MS: f64 = 30000.0;

#[derive(Clone, Debug)]
pub struct RetryInfo {
    pub kind: ErrorKind,
    pub attempt: u32,
    pub wait_ms: f64,
    pub status: Option<u16>,
}

#[derive(Debug)]
pub enum RetryError {
    Failed(ProviderError),
    Aborted,
}

pub fn random_jitter() -> f64 {
    entropy::jitter()
}

pub fn backoff_ms(attempt: u32, jitter: f64) -> f64 {
    500.0 * 2f64.powi(attempt as i32 - 1) * (0.75 + jitter * 0.5)
}

pub fn with_retry<T>(
    mut run: impl FnMut() -> Result<T, ProviderError>,
    aborted: &dyn Fn() -> bool,
    jitter: &mut dyn FnMut() -> f64,
    sleep: &mut dyn FnMut(f64) -> bool,
    on_retry: &mut dyn FnMut(&RetryInfo),
) -> Result<T, RetryError> {
    let mut empty_used = 0;
    let mut retryable_used = 0;
    loop {
        if aborted() {
            return Err(RetryError::Aborted);
        }
        let error = match run() {
            Ok(value) => return Ok(value),
            Err(error) => error,
        };
        let empty = error.kind == ErrorKind::Empty;
        if error.kind != ErrorKind::Retryable && !empty {
            return Err(RetryError::Failed(error));
        }
        let (used, limit) = if empty {
            (&mut empty_used, EMPTY_TRIES)
        } else {
            (&mut retryable_used, MAX_TRIES)
        };
        *used += 1;
        let attempt = *used;
        if attempt >= limit {
            return Err(RetryError::Failed(error));
        }
        if aborted() {
            return Err(RetryError::Aborted);
        }
        let wait_ms = match error.retry_after_ms {
            _ if empty => 0.0,
            Some(honoured) if honoured as f64 <= MAX_RETRY_AFTER_MS => honoured as f64,
            _ => backoff_ms(attempt, jitter()),
        };
        on_retry(&RetryInfo {
            kind: error.kind,
            attempt,
            wait_ms,
            status: if empty { None } else { error.status },
        });
        if !sleep(wait_ms) {
            return Err(RetryError::Aborted);
        }
    }
}

#[cfg(test)]
mod tests;
