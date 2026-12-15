//! Main write request parsing and provenance.

use serde::Serialize;
use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainWriteRequest {
    pub request_id: String,
    pub repository: String,
    pub before_sha: String,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MainWriteProvenance {
    pub repository: String,
    pub main_sha: String,
    pub pr_number: u64,
    pub pr_head_sha: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

fn exact_keys(value: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    let mut actual: Vec<&str> = value.keys().map(String::as_str).collect();
    actual.sort_unstable();
    let mut expected = keys.to_vec();
    expected.sort_unstable();
    actual == expected
}

pub fn parse_main_write_request(value: &Value) -> PolicyResult<MainWriteRequest> {
    let invalid = || PolicyError::new("::error::Main write request is invalid.", 64);
    let object = value.as_object().ok_or_else(invalid)?;
    let request_id = object.get("request_id").and_then(Value::as_str).unwrap_or("");
    let repository = object.get("repository").and_then(Value::as_str).unwrap_or("");
    let before_sha = object.get("before_sha").and_then(Value::as_str).unwrap_or("");
    let head_sha = object.get("head_sha").and_then(Value::as_str).unwrap_or("");
    let valid = exact_keys(
        object,
        &[
            "before_sha",
            "event",
            "head_sha",
            "repository",
            "request_id",
            "schema_version",
        ],
    ) && object.get("schema_version").and_then(Value::as_str) == Some("1")
        && !request_id.is_empty()
        && request_id.len() <= 128
        && request_id.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-')
        })
        && crate::is_repository_name(repository)
        && crate::is_full_sha(before_sha)
        && crate::is_full_sha(head_sha)
        && object.get("event").and_then(Value::as_str) == Some("push")
        && before_sha != head_sha;
    if !valid {
        return Err(invalid());
    }
    Ok(MainWriteRequest {
        request_id: request_id.to_string(),
        repository: repository.to_string(),
        before_sha: before_sha.to_string(),
        head_sha: head_sha.to_string(),
    })
}

pub fn main_write_evidence_error(context: &str, reason: &str) -> PolicyError {
    let message = format!(
        "::error::Merged PR head has no successful Action Worker {context} status ({reason})."
    );
    if reason == "run-still-running" {
        PolicyError::new(message, 75)
    } else {
        PolicyError::new(message, 65)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> Value {
        json!({
            "schema_version": "1",
            "request_id": "main:1",
            "repository": "fongap-labs/action-worker",
            "before_sha": "a".repeat(40),
            "head_sha": "b".repeat(40),
            "event": "push"
        })
    }

    #[test]
    fn requests_are_exact_and_pinned() {
        let parsed = parse_main_write_request(&request()).unwrap();
        assert_eq!(parsed.head_sha, "b".repeat(40));
        let mut extra = request();
        extra["extra"] = json!(true);
        let mut same = request();
        same["head_sha"] = same["before_sha"].clone();
        for invalid in [
            extra,
            same,
            json!({"schema_version": "2"}),
            json!({"schema_version": "1", "request_id": "bad id", "repository": "a/b", "before_sha": "a".repeat(40), "head_sha": "b".repeat(40), "event": "push"}),
            json!({"schema_version": "1", "request_id": "main:1", "repository": "a/b", "before_sha": "main", "head_sha": "b".repeat(40), "event": "push"}),
            json!({"schema_version": "1", "request_id": "main:1", "repository": "a/b", "before_sha": "a".repeat(40), "head_sha": "b".repeat(40), "event": "pull_request"}),
            Value::Null,
        ] {
            assert!(parse_main_write_request(&invalid).is_err());
        }
    }

    #[test]
    fn evidence_errors_distinguish_pending_from_failure() {
        assert_eq!(main_write_evidence_error("CI Evidence", "run-still-running").code, 75);
        assert_eq!(main_write_evidence_error("CI Evidence", "missing").code, 65);
        assert_eq!(
            main_write_evidence_error("PR Governance", "missing").message,
            "::error::Merged PR head has no successful Action Worker PR Governance status (missing)."
        );
    }
}
