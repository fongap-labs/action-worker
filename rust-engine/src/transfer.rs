//! Branch transfer status contexts.

use serde_json::Value;

use crate::ci_evidence::GateContract;
use crate::policy::{branch_names, PolicyError, PolicyResult};

pub const TRANSFER_WORKFLOW_PATH: &str = ".github/workflows/authorize-branch-transfer.yml";

fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub fn transfer_gate_context(
    branch: &str,
    contract: &GateContract,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let names = branch_names(branch_policy)?;
    match names.role_of(branch) {
        Some("stable" | "development") => contract
            .contexts
            .get(names.role_of(branch).unwrap_or(""))
            .and_then(|contexts| contexts.get("merge_validation"))
            .cloned()
            .ok_or_else(|| PolicyError::new("Invalid transfer target branch.", 65)),
        _ => Err(PolicyError::new("Invalid transfer target branch.", 65)),
    }
}

pub fn transfer_receipt_context(branch: &str, branch_policy: &Value) -> PolicyResult<String> {
    match branch_names(branch_policy)?.role_of(branch) {
        Some("stable") => Ok("Main Transfer Receipt".to_string()),
        Some("development") => Ok("Dev Transfer Receipt".to_string()),
        _ => Err(PolicyError::new("Invalid transfer target branch.", 65)),
    }
}

pub fn verify_transfer_commit(
    scope: &crate::ci_scope::PrCiScope,
    write_sha: &str,
    pull: &Value,
    commit: &Value,
    snapshot: &Value,
    branch_policy: &Value,
) -> PolicyResult<()> {
    crate::ci_scope::pr_ci_scope_description(scope, branch_policy)?;
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    let commit_parents = commit.get("parents").and_then(Value::as_array);
    let snapshot_parents = snapshot.get("parents").and_then(Value::as_array);
    let valid = {
        let is_sha = |value: &str| {
            value.len() == 40
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        };
        is_sha(write_sha)
            && pull.is_object()
            && pull.get("number").and_then(Value::as_f64) == Some(scope.pr_number as f64)
            && field(pull, "state") == "closed"
            && pull.get("merged").and_then(Value::as_bool) == Some(true)
            && (crate::pr_preflight::is_managed_transfer_direction(
                pull,
                &scope.repository,
                branch_policy,
            ) || crate::pr_preflight::is_staged_transfer_direction(
                pull,
                &scope.repository,
                branch_policy,
            ))
            && field(base, "ref") == scope.target_branch
            && field(head, "sha") == scope.head_sha
            && field(pull, "merge_commit_sha") == write_sha
            && crate::status::parse_timestamp(field(pull, "merged_at")).is_some()
            && commit.is_object()
            && field(commit, "sha") == write_sha
            && commit_parents.map(Vec::len) == Some(1)
            && commit_parents
                .and_then(|parents| parents.first())
                .map(|parent| field(parent, "sha"))
                == Some(scope.base_sha.as_str())
            && snapshot.is_object()
            && field(snapshot, "sha") == scope.merge_sha
            && snapshot_parents.map(Vec::len) == Some(2)
            && snapshot_parents
                .and_then(|parents| parents.first())
                .map(|parent| field(parent, "sha"))
                == Some(scope.base_sha.as_str())
            && snapshot_parents
                .and_then(|parents| parents.get(1))
                .map(|parent| field(parent, "sha"))
                == Some(scope.head_sha.as_str())
            && is_sha(
                snapshot
                    .get("tree")
                    .map(|tree| field(tree, "sha"))
                    .unwrap_or(""),
            )
            && commit
                .get("tree")
                .map(|tree| field(tree, "sha"))
                .unwrap_or("")
                == snapshot
                    .get("tree")
                    .map(|tree| field(tree, "sha"))
                    .unwrap_or("")
    };
    if !valid {
        return Err(PolicyError::new(
            "Transfer write does not match the authorized squash snapshot.",
            65,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn policy() -> Value {
        json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}})
    }

    fn contract() -> GateContract {
        let mut contexts = std::collections::BTreeMap::new();
        for role in ["stable", "development", "beta"] {
            contexts.insert(
                role.to_string(),
                [
                    (
                        "ci_evidence".to_string(),
                        match role {
                            "stable" => "CI Evidence",
                            "development" => "Dev CI Evidence",
                            _ => "Next CI Evidence",
                        }
                        .to_string(),
                    ),
                    (
                        "pr_governance".to_string(),
                        match role {
                            "stable" => "PR Governance",
                            "development" => "Dev PR Governance",
                            _ => "Next PR Governance",
                        }
                        .to_string(),
                    ),
                    (
                        "merge_validation".to_string(),
                        match role {
                            "stable" => "validate-merge",
                            "development" => "validate-merge-dev",
                            _ => "validate-merge-next",
                        }
                        .to_string(),
                    ),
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

    #[test]
    fn transfer_writes_must_match_the_authorized_squash_snapshot() {
        let scope = crate::ci_scope::PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        };
        let write = "d".repeat(40);
        let tree = "e".repeat(40);
        let pull = json!({
            "number": 7,
            "state": "closed",
            "merged": true,
            "merge_commit_sha": write,
            "merged_at": "2026-01-01T00:00:00Z",
            "base": {"ref": "main", "repo": {"full_name": scope.repository}},
            "head": {"sha": scope.head_sha, "ref": "aw-transfer/dev/8/1", "repo": {"full_name": scope.repository}}
        });
        let commit = json!({"sha": write, "tree": {"sha": tree}, "parents": [{"sha": scope.base_sha}]});
        let snapshot = json!({
            "sha": scope.merge_sha,
            "tree": {"sha": tree},
            "parents": [{"sha": scope.base_sha}, {"sha": scope.head_sha}]
        });
        let policy = policy();
        assert!(verify_transfer_commit(&scope, &write, &pull, &commit, &snapshot, &policy).is_ok());
        let wrong_parent = json!({
            "sha": scope.merge_sha,
            "tree": {"sha": tree},
            "parents": [{"sha": scope.head_sha}, {"sha": scope.base_sha}]
        });
        assert!(verify_transfer_commit(&scope, &write, &pull, &commit, &wrong_parent, &policy).is_err());
        let mut stale = pull.clone();
        stale["head"]["sha"] = json!("f".repeat(40));
        assert!(verify_transfer_commit(&scope, &write, &stale, &commit, &snapshot, &policy).is_err());
    }

    #[test]
    fn transfer_contexts_are_role_scoped() {
        assert_eq!(
            transfer_gate_context("main", &contract(), &policy()).unwrap(),
            "validate-merge"
        );
        assert_eq!(
            transfer_gate_context("dev", &contract(), &policy()).unwrap(),
            "validate-merge-dev"
        );
        assert_eq!(
            transfer_receipt_context("main", &policy()).unwrap(),
            "Main Transfer Receipt"
        );
        assert_eq!(
            transfer_receipt_context("dev", &policy()).unwrap(),
            "Dev Transfer Receipt"
        );
        for branch in ["next", "feature"] {
            assert!(transfer_gate_context(branch, &contract(), &policy()).is_err());
            assert!(transfer_receipt_context(branch, &policy()).is_err());
        }
    }
}
