//! Branch transfer status contexts.

use serde_json::Value;

use crate::ci_evidence::GateContract;
use crate::policy::{branch_names, PolicyError, PolicyResult};

pub const TRANSFER_WORKFLOW_PATH: &str = ".github/workflows/authorize-branch-transfer.yml";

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
