use super::*;
use crate::llm::types::{ErrorKind, ProviderError};
use serde_json::Value;

const GOLDEN: &str = include_str!("../../../test/golden/retry.json");

fn golden() -> Value {
    serde_json::from_str(GOLDEN).unwrap()
}

fn kind_of(name: &str) -> ErrorKind {
    match name {
        "retryable" => ErrorKind::Retryable,
        "empty" => ErrorKind::Empty,
        "overflow" => ErrorKind::Overflow,
        "rejected_input" => ErrorKind::RejectedInput,
        "auth" => ErrorKind::Auth,
        "fatal" => ErrorKind::Fatal,
        other => panic!("unknown kind {other}"),
    }
}

fn failure(step: &Value) -> ProviderError {
    ProviderError {
        kind: kind_of(step["kind"].as_str().unwrap()),
        status: step["status"].as_u64().map(|s| s as u16),
        retry_after_ms: step["retryAfterMs"]
            .as_i64()
            .and_then(|v| u64::try_from(v).ok()),
        body: None,
        message: format!("{} failure", step["kind"].as_str().unwrap()),
    }
}

#[test]
fn the_try_limits_are_the_golden_numbers() {
    let golden = golden();
    assert_eq!(MAX_TRIES as u64, golden["maxTries"].as_u64().unwrap());
    assert_eq!(EMPTY_TRIES as u64, golden["emptyTries"].as_u64().unwrap());
    assert_eq!(MAX_TRIES, 5);
    assert_eq!(EMPTY_TRIES, 4);
}

#[test]
fn backoff_numbers_equal_the_golden_at_each_jitter() {
    let golden = golden();
    let table = golden["backoff"].as_array().unwrap();
    assert_eq!(table.len(), 24);
    assert!(
        table
            .iter()
            .any(|e| e["waitMs"].as_f64().unwrap().fract() != 0.0)
    );
    for entry in table {
        let attempt = entry["attempt"].as_u64().unwrap() as u32;
        let jitter = entry["random"].as_f64().unwrap();
        assert_eq!(
            backoff_ms(attempt, jitter),
            entry["waitMs"].as_u64().unwrap(),
            "attempt {attempt} jitter {jitter}"
        );
    }
    assert_eq!(backoff_ms(1, 0.0), 375.0);
    assert_eq!(backoff_ms(4, 1.0), 5000.0);
    assert_eq!(backoff_ms(1, 0.123456789), 405.86419725);
}

#[test]
fn the_jitter_helper_stays_between_zero_and_one() {
    for _ in 0..500 {
        let value = crate::entropy::jitter();
        assert!((0.0..=1.0).contains(&value), "{value}");
    }
}

#[test]
fn every_golden_run_behaves_like_typescript() {
    let golden = golden();
    let runs = golden["runs"].as_array().unwrap();
    assert!(runs.len() >= 20);
    for run in runs {
        let name = run["name"].as_str().unwrap();
        let steps = run["steps"].as_array().unwrap();
        if steps.iter().any(|s| s.get("plain").is_some()) {
            continue;
        }
        let jitter = run["random"].as_f64().unwrap();
        let abort = run["abort"].as_str();
        let mut calls = 0usize;
        let mut infos: Vec<RetryInfo> = Vec::new();
        let mut waits: Vec<f64> = Vec::new();
        let outcome = with_retry(
            || {
                let step = &steps[calls];
                calls += 1;
                if step == "ok" {
                    Ok("ok")
                } else {
                    Err(failure(step))
                }
            },
            &|| abort == Some("before"),
            &mut || jitter,
            &mut |ms| {
                waits.push(ms as f64);
                abort != Some("during")
            },
            &mut |info| infos.push(info.clone()),
        );
        assert_eq!(calls as u64, run["calls"].as_u64().unwrap(), "{name} calls");
        let expected_infos = run["infos"].as_array().unwrap();
        assert_eq!(infos.len(), expected_infos.len(), "{name} infos");
        for (got, want) in infos.iter().zip(expected_infos) {
            assert_eq!(got.kind.as_str(), want["kind"].as_str().unwrap(), "{name}");
            assert_eq!(
                got.attempt as u64,
                want["attempt"].as_u64().unwrap(),
                "{name}"
            );
            assert_eq!(got.wait_ms, want["waitMs"].as_f64().unwrap(), "{name}");
            assert_eq!(got.status.map(u64::from), want["status"].as_u64(), "{name}");
        }
        let expected_waits: Vec<u64> = expected_infos
            .iter()
            .map(|i| i["waitMs"].as_u64().unwrap())
            .collect();
        assert_eq!(waits, expected_waits, "{name} waits");
        match run["outcome"].as_str().unwrap() {
            "ok" => assert!(matches!(outcome, Ok("ok")), "{name}"),
            "error:AbortError" => assert!(matches!(outcome, Err(RetryError::Aborted)), "{name}"),
            other => match outcome {
                Err(RetryError::Failed(error)) => {
                    assert_eq!(format!("error:{}", error.kind.as_str()), other, "{name}")
                }
                _ => panic!("{name}: expected {other}"),
            },
        }
    }
}

#[test]
fn only_retryable_and_empty_are_retried() {
    for kind in [
        ErrorKind::Auth,
        ErrorKind::Fatal,
        ErrorKind::Overflow,
        ErrorKind::RejectedInput,
    ] {
        let mut calls = 0;
        let result: Result<(), RetryError> = with_retry(
            || {
                calls += 1;
                Err(ProviderError {
                    kind,
                    status: None,
                    retry_after_ms: None,
                    body: None,
                    message: String::new(),
                })
            },
            &|| false,
            &mut || 0.5,
            &mut |_| true,
            &mut |_| {},
        );
        assert_eq!(calls, 1);
        assert!(matches!(result, Err(RetryError::Failed(_))));
    }
}

#[test]
fn a_retry_after_up_to_thirty_seconds_is_honoured_and_more_falls_back() {
    let golden = golden();
    let wait = |name: &str| {
        golden["runs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["name"] == name)
            .unwrap()["infos"][0]["waitMs"]
            .as_u64()
            .unwrap()
    };
    assert_eq!(wait("retry-after-0"), 0.0);
    assert_eq!(wait("retry-after-5000"), 5000.0);
    assert_eq!(wait("retry-after-30000"), 30000.0);
    assert_eq!(wait("retry-after-30001-falls-back"), 500.0);
    assert_eq!(wait("retry-after-negative-falls-back"), 500.0);
    assert_eq!(wait("retry-after-ignored-for-empty"), 0.0);
}
