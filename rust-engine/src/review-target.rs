//! AI Review target check.
//!
//! Review may only run for the exact head that already passed the
//! deterministic gate. The caller's claim is never trusted: the pull request
//! head and the gate status are read again. A pull request merged while the
//! review waited is still reviewed; one closed without merging is not.

use serde_json::Value;

use crate::ci_evidence::trusted_ci_status;
use crate::status::{StatusAuthority, Subject};

pub const GOVERNANCE_CONTEXT: &str = "PR Governance";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewTarget {
    pub current: bool,
    pub reason: String,
}

fn pull_allows_facts(pull: &Value, is_merged_allowed: bool) -> bool {
    pull.is_object()
        && (pull.get("state").and_then(Value::as_str) == Some("open")
            || (is_merged_allowed && pull.get("merged").and_then(Value::as_bool) == Some(true)))
}

pub fn evaluate_review_target(
    pull: &Value,
    status: &Value,
    requested_head_sha: &str,
    control_repository: &str,
    repository: &str,
    authority: &StatusAuthority,
) -> ReviewTarget {
    if !pull_allows_facts(pull, true) {
        return ReviewTarget {
            current: false,
            reason: "the pull request was closed without merging".to_string(),
        };
    }
    let head = pull.get("head").unwrap_or(&Value::Null);
    if head.get("sha").and_then(Value::as_str).unwrap_or("") != requested_head_sha {
        return ReviewTarget {
            current: false,
            reason: "the pull request head changed after the gate passed".to_string(),
        };
    }
    let governance = trusted_ci_status(status, GOVERNANCE_CONTEXT, control_repository)
        .unwrap_or(Value::Null);
    let state = governance.get("state").and_then(Value::as_str).unwrap_or("");
    if state != "success"
        || !authority.validate(
            &governance,
            &Subject {
                repository: repository.to_string(),
                sha: requested_head_sha.to_string(),
                context: GOVERNANCE_CONTEXT.to_string(),
            },
            None,
        )
    {
        return ReviewTarget {
            current: false,
            reason: format!("{GOVERNANCE_CONTEXT} is not a trusted success for this head"),
        };
    }
    ReviewTarget {
        current: true,
        reason: "the gate passed for the current pull request head".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
    use base64::Engine;
    use serde_json::json;

    const CONTROL: &str = "fongap-labs/action-worker";
    const REPOSITORY: &str = "fongap-labs/example";
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn authority() -> StatusAuthority {
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        let migration = Migration::from_policy(&json!({
            "schema_version": 1,
            "recorded_before": "2020-01-01T00:00:00Z",
            "fingerprints": []
        }))
        .unwrap();
        StatusAuthority::new(migration, keyring)
    }

    fn governance(authority: &StatusAuthority) -> Value {
        let target_url = format!("https://github.com/{CONTROL}/actions/runs/42");
        let description = authority
            .sign(
                &CommitStatus {
                    repository: REPOSITORY.to_string(),
                    sha: SHA.to_string(),
                    state: "success".to_string(),
                    context: GOVERNANCE_CONTEXT.to_string(),
                    description: "gate passed".to_string(),
                    target_url: target_url.clone(),
                },
                "1",
            )
            .unwrap();
        json!({
            "context": GOVERNANCE_CONTEXT,
            "state": "success",
            "description": description,
            "target_url": target_url,
            "created_at": "2026-01-01T00:00:00Z"
        })
    }

    #[test]
    fn review_target_requires_the_current_head_and_a_trusted_gate() {
        let authority = authority();
        let pull = json!({"state": "open", "head": {"sha": SHA}});
        let status = json!({"statuses": [governance(&authority)]});
        assert_eq!(
            evaluate_review_target(&pull, &status, SHA, CONTROL, REPOSITORY, &authority),
            ReviewTarget {
                current: true,
                reason: "the gate passed for the current pull request head".to_string()
            }
        );
        assert!(!evaluate_review_target(
            &pull,
            &status,
            &"b".repeat(40),
            CONTROL,
            REPOSITORY,
            &authority
        )
        .current);
        assert!(!evaluate_review_target(
            &json!({"state": "closed", "merged": false, "head": {"sha": SHA}}),
            &status,
            SHA,
            CONTROL,
            REPOSITORY,
            &authority
        )
        .current);
        assert!(!evaluate_review_target(
            &pull,
            &json!({"statuses": [{"context": GOVERNANCE_CONTEXT, "state": "success", "target_url": format!("https://github.com/{CONTROL}/actions/runs/42")}]}),
            SHA,
            CONTROL,
            REPOSITORY,
            &authority
        )
        .current);
    }

    #[test]
    fn a_merged_pull_request_may_still_be_reviewed() {
        let authority = authority();
        let pull = json!({"state": "closed", "merged": true, "head": {"sha": SHA}});
        let status = json!({"statuses": [governance(&authority)]});
        assert!(evaluate_review_target(&pull, &status, SHA, CONTROL, REPOSITORY, &authority).current);
    }
}
