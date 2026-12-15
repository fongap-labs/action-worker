//! Advisory PR review display gate.
//!
//! The label and comment are advisory and must follow the current PR head
//! rather than a stale workflow's claimed verdict. The authoritative merge
//! guard independently verifies each run.

use serde_json::Value;

use crate::ci_evidence::{
    has_trusted_successful_ci_evidence, latest_ci_status, trusted_control_run_id, GateContract,
};
use crate::status::StatusAuthority;

pub const GATE_ROLES: [&str; 3] = ["pr_governance", "ci_evidence", "merge_validation"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeDisplayGate {
    pub current: bool,
    pub status: &'static str,
}

pub fn requires_merge_blocked_label(status: &str) -> bool {
    status != "success"
}

fn required_gate_contexts(contract: &GateContract) -> Vec<String> {
    let contexts = contract.contexts.get("stable");
    GATE_ROLES
        .iter()
        .filter_map(|role| {
            contexts
                .and_then(|contexts| contexts.get(*role))
                .cloned()
        })
        .collect()
}

pub fn evaluate_merge_display_gate(
    pull: &Value,
    combined_status: &Value,
    expected_head_sha: &str,
    control_repository: &str,
    target_repository: &str,
    contract: &GateContract,
    authority: &StatusAuthority,
) -> MergeDisplayGate {
    let current_head = pull
        .get("head")
        .filter(|head| head.is_object())
        .and_then(|head| head.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_sha = expected_head_sha.len() == 40
        && expected_head_sha
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if !is_sha || current_head != expected_head_sha {
        return MergeDisplayGate {
            current: false,
            status: "failure",
        };
    }
    let all_passed = required_gate_contexts(contract)
        .iter()
        .all(|context| {
            has_trusted_successful_ci_evidence(
                combined_status,
                context,
                control_repository,
                target_repository,
                expected_head_sha,
                authority,
            )
        });
    MergeDisplayGate {
        current: true,
        status: if all_passed { "success" } else { "failure" },
    }
}

/// Advisory diagnosis of the current head; it cannot change the merge verdict.
pub fn blocked_gate_diagnostics(
    combined_status: &Value,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    contract: &GateContract,
    authority: &StatusAuthority,
) -> Vec<String> {
    let mut lines = Vec::new();
    for context in required_gate_contexts(contract) {
        if has_trusted_successful_ci_evidence(
            combined_status,
            &context,
            control_repository,
            target_repository,
            target_sha,
            authority,
        ) {
            continue;
        }
        let latest = latest_ci_status(combined_status, &context).unwrap_or(Value::Null);
        let reported = latest.get("state").and_then(Value::as_str).unwrap_or("");
        let state = if ["success", "failure", "error", "pending"].contains(&reported) {
            reported.to_string()
        } else {
            "not-reported".to_string()
        };
        let url = latest.get("target_url").and_then(Value::as_str).unwrap_or("");
        let link = match trusted_control_run_id(url, control_repository) {
            Some(_) => format!(" · [Inspect control run]({url})"),
            None => String::new(),
        };
        lines.push(format!(
            "- `{context}`: reported `{state}`, not a verified passing gate{link}"
        ));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
    use base64::Engine;
    use serde_json::json;

    const CONTROL: &str = "fongap-labs/action-worker";
    const TARGET: &str = "fongap-labs/example";
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn contract() -> GateContract {
        let mut contexts = std::collections::BTreeMap::new();
        for role in ["stable", "development", "beta"] {
            contexts.insert(
                role.to_string(),
                [
                    ("ci_evidence".to_string(), format!("{role} CI Evidence")),
                    ("pr_governance".to_string(), format!("{role} PR Governance")),
                    ("merge_validation".to_string(), format!("{role} validate-merge")),
                ]
                .into_iter()
                .collect(),
            );
        }
        GateContract {
            contexts,
            trusted_workflows: std::collections::BTreeMap::new(),
        }
    }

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

    fn attested(authority: &StatusAuthority, context: &str) -> Value {
        let target_url = format!("https://github.com/{CONTROL}/actions/runs/42");
        let description = authority
            .sign(
                &CommitStatus {
                    repository: TARGET.to_string(),
                    sha: SHA.to_string(),
                    state: "success".to_string(),
                    context: context.to_string(),
                    description: "passed".to_string(),
                    target_url: target_url.clone(),
                },
                "1",
            )
            .unwrap();
        json!({
            "context": context,
            "state": "success",
            "description": description,
            "target_url": target_url,
            "created_at": "2026-01-01T00:00:00Z"
        })
    }

    #[test]
    fn display_gate_follows_the_current_head() {
        let authority = authority();
        let contract = contract();
        let pull = json!({"head": {"sha": SHA}});
        let statuses = json!({"statuses": [
            attested(&authority, "stable PR Governance"),
            attested(&authority, "stable CI Evidence"),
            attested(&authority, "stable validate-merge")
        ]});
        assert_eq!(
            evaluate_merge_display_gate(&pull, &statuses, SHA, CONTROL, TARGET, &contract, &authority),
            MergeDisplayGate { current: true, status: "success" }
        );
        assert_eq!(
            evaluate_merge_display_gate(&pull, &statuses, &"b".repeat(40), CONTROL, TARGET, &contract, &authority),
            MergeDisplayGate { current: false, status: "failure" }
        );
        let empty = json!({"statuses": []});
        assert_eq!(
            evaluate_merge_display_gate(&pull, &empty, SHA, CONTROL, TARGET, &contract, &authority).status,
            "failure"
        );
        assert!(requires_merge_blocked_label("failure"));
        assert!(!requires_merge_blocked_label("success"));
    }

    #[test]
    fn diagnostics_name_each_unverified_gate_without_claiming_success() {
        let authority = authority();
        let lines = blocked_gate_diagnostics(
            &json!({"statuses": []}),
            CONTROL,
            TARGET,
            SHA,
            &contract(),
            &authority,
        );
        assert_eq!(lines.len(), 3);
        assert!(lines.iter().all(|line| line.contains("not a verified passing gate")));
        let lines = blocked_gate_diagnostics(
            &json!({"statuses": [attested(&authority, "stable CI Evidence")]}),
            CONTROL,
            TARGET,
            SHA,
            &contract(),
            &authority,
        );
        assert_eq!(lines.len(), 2);
    }
}
