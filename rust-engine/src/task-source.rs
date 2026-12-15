//! Task source admission.
//!
//! Stable tasks require current CI and trusted stable writes. Development
//! tasks require protected development provenance and enter the isolated
//! execution path.

use serde_json::Value;

use crate::ci_evidence::{GateContract, VerifiedCiEvidenceOptions};
use crate::github::{GithubClient, GithubRead};
use crate::main_write::MainWriteProvenance;
use crate::policy::{branch_names, PolicyError, PolicyResult};
use crate::status::StatusAuthority;

pub const CENTRAL_CI_STATUS_ATTEMPTS: u32 = 120;
pub const CENTRAL_CI_RETRY_DELAY_MS: u64 = 10_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TaskSourceCheck {
    Stable {
        default_branch: String,
        target_branch: String,
        main_write: MainWriteProvenance,
    },
    Development {
        default_branch: String,
        target_branch: String,
    },
}

#[allow(clippy::too_many_arguments)]
pub fn validate_task_source(
    reader: &dyn GithubRead,
    issue_client: Option<&GithubClient>,
    repository: &str,
    bootstrap_ref: &str,
    target_branch: &str,
    is_ordinary_development: bool,
    contract: &GateContract,
    branch_policy: &Value,
    grants: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<TaskSourceCheck> {
    let reference = bootstrap_ref.to_lowercase();
    if !crate::is_repository_name(repository) || !crate::is_full_sha(&reference) {
        return Err(PolicyError::new(
            "::error::Task source request is invalid.",
            64,
        ));
    }
    let names = branch_names(branch_policy)?;
    let role = names.role_of(target_branch);
    if role != Some("stable") && (role != Some("development") || !is_ordinary_development) {
        return Err(PolicyError::new(
            "::error::Task target branch is not admitted by the current control.",
            77,
        ));
    }
    let metadata = reader
        .get(&format!("repos/{repository}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let default_branch = metadata
        .get("default_branch")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if default_branch != names.stable {
        return Err(PolicyError::new(
            "::error::Task source default branch does not match the locked target.",
            65,
        ));
    }
    if role == Some("development")
        && metadata.get("private").and_then(Value::as_bool) != Some(false)
    {
        return Err(PolicyError::new(
            "Development task requires public isolated execution.",
            77,
        ));
    }
    if is_ordinary_development {
        crate::branch_ci::assert_ordinary_development_target(
            reader,
            repository,
            target_branch,
            branch_policy,
            grants,
        )?;
    }
    let head = reader
        .get(&format!("repos/{repository}/commits/{target_branch}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let head_sha = head.get("sha").and_then(Value::as_str).unwrap_or("");
    if !crate::is_full_sha(head_sha) {
        return Err(PolicyError::new(
            "::error::Task source default HEAD is invalid.",
            65,
        ));
    }
    if head_sha != reference {
        return Err(PolicyError::new(
            format!(
                "::error::Task source is stale; default HEAD moved: expected={head_sha} actual={reference}. Waiting for the next dispatch."
            ),
            75,
        ));
    }
    let control_repository = crate::ci_evidence::control_repository_of();
    if role == Some("development") {
        crate::dev_write::assert_trusted_dev_write(
            reader,
            issue_client,
            repository,
            &reference,
            &control_repository,
            contract,
            branch_policy,
            authority,
        )?;
        return Ok(TaskSourceCheck::Development {
            default_branch,
            target_branch: target_branch.to_string(),
        });
    }
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = VerifiedCiEvidenceOptions {
        control_repository: &control_repository,
        target_repository: repository,
        target_sha: &reference,
        workflow_paths: &workflow_paths,
        status_attempts: CENTRAL_CI_STATUS_ATTEMPTS,
        retry_delay_ms: CENTRAL_CI_RETRY_DELAY_MS,
        ..Default::default()
    };
    crate::ci_evidence::require_verified_ci_evidence(
        reader,
        repository,
        &reference,
        &options,
        contract,
        branch_policy,
        authority,
        wait,
    )?;
    let main_write = crate::main_write::assert_trusted_main_write(
        reader,
        issue_client,
        repository,
        &reference,
        true,
        contract,
        branch_policy,
        authority,
        wait,
    )?;
    Ok(TaskSourceCheck::Stable {
        default_branch,
        target_branch: target_branch.to_string(),
        main_write,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{Migration, StatusAuthority};
    use serde_json::json;

    struct Reader;
    impl GithubRead for Reader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            Err(crate::github::GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn authority() -> StatusAuthority {
        StatusAuthority::new(
            Migration::from_policy(&json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        )
    }

    #[test]
    fn identity_and_unadmitted_branches_fail_before_reads() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let grants = json!({"fongap-labs/action-worker": ["pr"]});
        for (repository, reference, branch, ordinary) in [
            ("invalid", "a".repeat(40), "main", false),
            ("fongap-labs/action-worker", "main".to_string(), "main", false),
            ("fongap-labs/action-worker", "a".repeat(40), "next", false),
            ("fongap-labs/action-worker", "a".repeat(40), "dev", false),
        ] {
            assert!(validate_task_source(
                &Reader,
                None,
                &repository,
                &reference,
                &branch,
                ordinary,
                &GateContract::default(),
                &policy,
                &grants,
                &authority(),
                &mut |_| {}
            )
            .is_err());
        }
    }
}
