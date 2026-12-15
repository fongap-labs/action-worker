//! Development branch write guard.

use serde_json::Value;

use crate::ci_evidence::{GateContract, VerifiedCiEvidenceOptions};
use crate::github::GithubRead;
use crate::policy::{branch_names, PolicyError, PolicyResult};
use crate::status::{StatusAuthority, Subject};

pub const DEV_MERGE_RECEIPT_CONTEXT: &str = "Dev Merge Receipt";
pub const AUDIT_WORKFLOWS: [&str; 2] = [
    ".github/workflows/intake.yml",
    ".github/workflows/recover-dev-write.yml",
];
pub const RECOVERY_WORKFLOW: &str = ".github/workflows/recover-dev-write.yml";

#[allow(clippy::too_many_arguments)]
pub fn has_verified_dev_write_guard(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    statuses: &Value,
    control_repository: &str,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<bool> {
    let names = branch_names(branch_policy)?;
    let context = crate::provenance::managed_branch_write_context(&names.development, branch_policy)?;
    let status = authority.latest_attested(
        statuses,
        &Subject {
            repository: repository.to_string(),
            sha: sha.to_string(),
            context: context.clone(),
        },
        None,
    );
    let description = StatusAuthority::original_status_description(
        status.as_ref().unwrap_or(&Value::Null),
    );
    let is_scope_receipt = description.len() == "scope-v1=".len() + 43
        && description.starts_with("scope-v1=")
        && description["scope-v1=".len()..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    let is_initialization = description == format!("init-v1={sha}");
    let is_baseline = description == format!("baseline-v1={sha}");
    if !is_scope_receipt && !is_initialization && !is_baseline {
        return Ok(false);
    }
    let workflow_paths: Vec<String> = if is_baseline {
        vec![RECOVERY_WORKFLOW.to_string()]
    } else {
        AUDIT_WORKFLOWS.iter().map(|path| path.to_string()).collect()
    };
    let options = VerifiedCiEvidenceOptions {
        control_repository,
        target_repository: repository,
        target_sha: sha,
        workflow_paths: &workflow_paths,
        run_attempts: 1,
        ..Default::default()
    };
    crate::ci_evidence::has_verified_control_status(
        reader,
        statuses,
        &context,
        &options,
        contract,
        branch_policy,
        authority,
        &mut |_| {},
    )
}

#[allow(clippy::too_many_arguments)]
pub fn assert_trusted_dev_write(
    reader: &dyn GithubRead,
    issue_client: Option<&crate::github::GithubClient>,
    repository: &str,
    sha: &str,
    control_repository: &str,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    crate::incidents::assert_no_open_managed_write_incidents(
        reader,
        issue_client,
        repository,
        &names.development,
        branch_policy,
    )?;
    let statuses = reader
        .get(&format!("repos/{repository}/commits/{sha}/status"))
        .map_err(|error| crate::policy::PolicyError::new(error.message, 65))?;
    if !has_verified_dev_write_guard(
        reader,
        repository,
        sha,
        &statuses,
        control_repository,
        contract,
        branch_policy,
        authority,
    )? {
        return Err(crate::policy::PolicyError::new(
            "Development base lacks trusted Dev Write Guard.",
            75,
        ));
    }
    Ok(())
}

pub const DEV_ADMISSION_GATES: [&str; 1] = ["Dev PR Governance"];
pub const DEV_WRITE_GATES: [&str; 2] = ["Dev PR Governance", "validate-merge-dev"];
pub const DEV_GATE_STATUS_RETRY_DELAYS_MS: [u64; 4] = [250, 500, 1000, 1500];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateCheckError {
    Pending(String),
    Fatal(PolicyError),
}

impl From<PolicyError> for GateCheckError {
    fn from(error: PolicyError) -> Self {
        GateCheckError::Fatal(error)
    }
}

fn pending(context: &str) -> GateCheckError {
    GateCheckError::Pending(format!(
        "Dev merge gate status is not yet available as a valid signed receipt: {context}."
    ))
}

pub fn assert_dev_gates(
    response: &Value,
    scope: &crate::ci_scope::PrCiScope,
    fingerprint: &str,
    run_url: &str,
    contexts: &[&str],
    merged_at: Option<i64>,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> Result<(), GateCheckError> {
    let expected = crate::ci_scope::dev_governance_receipt(scope, fingerprint, branch_policy)?;
    for context in contexts {
        let status = authority.latest_attested(
            response,
            &Subject {
                repository: scope.repository.clone(),
                sha: scope.head_sha.clone(),
                context: (*context).to_string(),
            },
            None,
        );
        let Some(status) = status else {
            return Err(pending(context));
        };
        let created = status
            .get("created_at")
            .and_then(Value::as_str)
            .and_then(crate::status::parse_timestamp);
        let state = status.get("state").and_then(Value::as_str).unwrap_or("");
        if state == "pending"
            || status.get("target_url").and_then(Value::as_str) != Some(run_url)
            || created.is_none()
        {
            return Err(pending(context));
        }
        if state != "success"
            || StatusAuthority::original_status_description(&status) != expected
            || merged_at.is_some_and(|merged| created.unwrap_or(0) > merged)
        {
            return Err(GateCheckError::Fatal(PolicyError::new(
                format!("Dev merge lacks current signed governance scope: {context}."),
                75,
            )));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn read_dev_gate_statuses(
    reader: &dyn GithubRead,
    scope: &crate::ci_scope::PrCiScope,
    fingerprint: &str,
    run_url: &str,
    contexts: &[&str],
    merged_at: Option<i64>,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> Result<Value, GateCheckError> {
    for attempt in 0..=DEV_GATE_STATUS_RETRY_DELAYS_MS.len() {
        let response = reader
            .get(&format!(
                "repos/{}/commits/{}/status",
                scope.repository, scope.head_sha
            ))
            .map_err(|error| GateCheckError::Fatal(PolicyError::new(error.message, 65)))?;
        match assert_dev_gates(
            &response, scope, fingerprint, run_url, contexts, merged_at, branch_policy, authority,
        ) {
            Ok(()) => return Ok(response),
            Err(GateCheckError::Pending(_))
                if attempt < DEV_GATE_STATUS_RETRY_DELAYS_MS.len() =>
            {
                println!(
                    "Dev merge gate status is not visible yet; retrying read ({}/{}).",
                    attempt + 1,
                    DEV_GATE_STATUS_RETRY_DELAYS_MS.len()
                );
                wait(DEV_GATE_STATUS_RETRY_DELAYS_MS[attempt]);
            }
            Err(error) => return Err(error),
        }
    }
    Err(GateCheckError::Fatal(PolicyError::new(
        "Dev merge gate status could not be verified.",
        75,
    )))
}

pub fn require_dev_ci(
    reader: &dyn GithubRead,
    response: &Value,
    scope: &crate::ci_scope::PrCiScope,
    control_repository: &str,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<()> {
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = VerifiedCiEvidenceOptions {
        control_repository,
        target_repository: &scope.repository,
        target_sha: &scope.head_sha,
        expected_pr_scope: Some(scope),
        workflow_paths: &workflow_paths,
        run_attempts: 1,
        ..Default::default()
    };
    if !crate::ci_evidence::has_verified_ci_evidence(
        reader, response, &options, contract, branch_policy, authority, wait,
    )? {
        return Err(PolicyError::new("Dev merge lacks verified CI snapshot.", 75));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::Migration;
    use serde_json::json;

    #[test]
    fn without_a_status_the_guard_is_not_trusted() {
        struct Reader;
        impl GithubRead for Reader {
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
        let branch_policy =
            json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        assert!(!has_verified_dev_write_guard(
            &Reader,
            "fongap-labs/action-worker",
            &"a".repeat(40),
            &json!({"statuses": []}),
            "fongap-labs/action-worker",
            &GateContract::default(),
            &branch_policy,
            &authority
        )
        .unwrap());
    }
}
