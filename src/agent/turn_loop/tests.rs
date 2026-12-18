use super::*;
use serde_json::Value;

const GOLDEN: &str = include_str!("../../../test/golden/error-message.json");
const RETRY: &str = include_str!("../../../test/golden/retry.json");

fn kind_of(name: &str) -> Option<ErrorKind> {
    match name {
        "retryable" => Some(ErrorKind::Retryable),
        "empty" => Some(ErrorKind::Empty),
        "overflow" => Some(ErrorKind::Overflow),
        "rejected_input" => Some(ErrorKind::RejectedInput),
        "auth" => Some(ErrorKind::Auth),
        "fatal" => Some(ErrorKind::Fatal),
        _ => None,
    }
}

#[test]
fn error_message_for_each_kind_equals_the_golden() {
    let golden: Value = serde_json::from_str(GOLDEN).unwrap();
    let cases = golden["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 31);
    let mut checked = 0;
    for case in cases {
        let Some(kind) = kind_of(case["kind"].as_str().unwrap()) else {
            continue;
        };
        let error = ProviderError {
            kind,
            status: None,
            retry_after_ms: None,
            body: None,
            message: case["message"].as_str().unwrap().to_string(),
        };
        assert_eq!(
            error_message(&error),
            case["text"].as_str().unwrap(),
            "{} / {}",
            case["kind"],
            case["message"]
        );
        checked += 1;
    }
    assert_eq!(checked, 30);
}

#[test]
fn the_retry_and_empty_limits_are_the_golden_numbers() {
    let retry: Value = serde_json::from_str(RETRY).unwrap();
    assert_eq!(MAX_TRIES as u64, retry["maxTries"].as_u64().unwrap());
    assert_eq!(EMPTY_TRIES as u64, retry["emptyTries"].as_u64().unwrap());
}

#[test]
fn a_plain_error_shows_its_own_text_as_the_golden_does() {
    let golden: Value = serde_json::from_str(GOLDEN).unwrap();
    let case = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["kind"] == "plain")
        .unwrap();
    let text = case["message"].as_str().unwrap();
    assert_eq!(text, case["text"].as_str().unwrap());
    assert_eq!(AgentError::Io(text.to_string()).to_string(), text);
}
