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

pub fn has_verified_main_write_guard(
    reader: &dyn crate::github::GithubRead,
    value: &Value,
    repository: &str,
    sha: &str,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
    trace: &dyn crate::ci_evidence::Trace,
) -> PolicyResult<bool> {
    let control_repository = crate::ci_evidence::control_repository_of();
    let self_run_id = std::env::var("GITHUB_RUN_ID")
        .ok()
        .filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|value| value.parse::<u64>().ok());
    let stable = crate::policy::branch_names(branch_policy)?.stable;
    let context = crate::provenance::managed_branch_write_context(&stable, branch_policy)?;
    let statuses = value
        .get("statuses")
        .and_then(Value::as_array)
        .ok_or_else(|| PolicyError::new("GitHub API returned an invalid response.", 65))?;
    let mut matching: Vec<&Value> = statuses
        .iter()
        .filter(|item| item.is_object() && text(item, "context") == context)
        .filter(|item| {
            self_run_id.is_none()
                || crate::ci_evidence::trusted_control_run_id(
                    text(item, "target_url"),
                    &control_repository,
                ) != self_run_id
        })
        .collect();
    matching.sort_by(|left, right| {
        crate::status::parse_timestamp(text(right, "created_at"))
            .unwrap_or(0)
            .cmp(&crate::status::parse_timestamp(text(left, "created_at")).unwrap_or(0))
    });
    let workflow_paths = contract
        .trusted_workflows
        .get("main_write_guard")
        .cloned()
        .unwrap_or_default();
    for status in matching {
        let description = crate::status::StatusAuthority::original_status_description(status);
        if description.starts_with(crate::ci_evidence::POST_MERGE_REMEDIATION_STATUS_PREFIX) {
            trace.trace(
                "post-merge-remediation-not-source-proof",
                &serde_json::json!({"repository": repository, "sha": sha}),
            );
            continue;
        }
        let options = crate::ci_evidence::VerifiedCiEvidenceOptions {
            control_repository: &control_repository,
            target_repository: repository,
            target_sha: sha,
            workflow_paths: &workflow_paths,
            // The outer caller (assertTrustedMainWrite) owns the waiting window.
            run_attempts: 1,
            trace,
            ..Default::default()
        };
        if crate::ci_evidence::has_verified_control_status(
            reader,
            &serde_json::json!({"statuses": [status]}),
            &context,
            &options,
            contract,
            branch_policy,
            authority,
            &mut |_| {},
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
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
    fn an_empty_status_list_never_establishes_main_write_trust() {
        use crate::ci_evidence::{GateContract, NoTrace};
        use crate::status::{Migration, StatusAuthority};
        struct Reader;
        impl crate::github::GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
                Err(crate::github::GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }
        let authority = StatusAuthority::new(
            Migration::from_policy(&json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        );
        let contract = GateContract::default();
        let branch_policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        assert!(!has_verified_main_write_guard(
            &Reader,
            &json!({"statuses": []}),
            "fongap-labs/action-worker",
            &"a".repeat(40),
            &contract,
            &branch_policy,
            &authority,
            &NoTrace
        )
        .unwrap());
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
