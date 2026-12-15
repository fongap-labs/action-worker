//! Central CI dispatch admission and reservation.

use serde_json::{json, Value};

use crate::branch_ci::{assert_dev_ci_dispatch_source, is_private_ci_completion_wake};
use crate::ci_evidence::{has_verified_ci_evidence, latest_ci_status, GateContract, VerifiedCiEvidenceOptions};
use crate::failure_budget::{
    decide_ci_failure_retry, has_active_ci_evidence_reservation, has_stale_ci_evidence_failure,
    has_unresolved_ci_evidence_failure, CiFailureRetryDecision,
};
use crate::github::{GithubClient, GithubRead};
use crate::policy::{branch_names, validate_repository_capability, PolicyError, PolicyResult};
use crate::status::StatusAuthority;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchInputs {
    pub repository: String,
    pub pr_number: u64,
    pub request_id: String,
    pub head_sha: String,
    pub run_url: String,
    pub policy_path: String,
    pub target_branch: String,
}

pub fn parse_dispatch_args(args: &[String], branch_policy: &Value) -> PolicyResult<DispatchInputs> {
    if args.len() != 6 && args.len() != 7 {
        return Err(PolicyError::new(
            "Usage: aw-engine dispatch-central-ci <repository> <pr-number> <request-id> <head-sha> <run-url> <policy-file> [managed-branch]",
            64,
        ));
    }
    let repository = &args[0];
    let pr_number = &args[1];
    let request_id = &args[2];
    let head_sha = &args[3];
    let run_url = &args[4];
    let policy_path = &args[5];
    let target_branch = match args.get(6) {
        Some(branch) => branch.clone(),
        None => branch_names(branch_policy)?.stable,
    };
    if branch_names(branch_policy)?.role_of(&target_branch).is_none() {
        return Err(PolicyError::new(
            "Central CI target is not a managed branch.",
            65,
        ));
    }
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new(
            "::error::Invalid central CI repository.",
            64,
        ));
    }
    let valid_pr = !pr_number.starts_with('0') && pr_number.bytes().all(|b| b.is_ascii_digit());
    let number: u64 = pr_number.parse().unwrap_or(0);
    if !valid_pr || number < 1 {
        return Err(PolicyError::new(
            "::error::Invalid central CI PR number.",
            64,
        ));
    }
    if request_id.is_empty() || request_id.len() > 128 {
        return Err(PolicyError::new(
            "::error::Invalid central CI request id.",
            64,
        ));
    }
    if !crate::is_full_sha(head_sha) {
        return Err(PolicyError::new("::error::Invalid central CI head SHA.", 64));
    }
    Ok(DispatchInputs {
        repository: repository.clone(),
        pr_number: number,
        request_id: request_id.clone(),
        head_sha: head_sha.clone(),
        run_url: run_url.clone(),
        policy_path: policy_path.clone(),
        target_branch,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchOutcome {
    pub deferred: bool,
    pub message: String,
}

fn current_status_has_failure(
    value: &Value,
    repository: &str,
    sha: &str,
    context: &str,
    authority: &StatusAuthority,
) -> bool {
    let Some(latest) = latest_ci_status(value, context) else {
        return false;
    };
    let state = latest.get("state").and_then(Value::as_str).unwrap_or("");
    (state == "failure" || state == "error")
        && authority.validate(
            &latest,
            &crate::status::Subject {
                repository: repository.to_string(),
                sha: sha.to_string(),
                context: context.to_string(),
            },
            None,
        )
}

#[allow(clippy::too_many_arguments)]
pub fn run_dispatch_central_ci(
    inputs: &DispatchInputs,
    reader: &dyn GithubRead,
    status_client: &GithubClient,
    dispatch_client: &GithubClient,
    policy: &Value,
    contract: &GateContract,
    branch_policy: &Value,
    grants: &Value,
    authority: &StatusAuthority,
    control_repository: &str,
    control_sha: &str,
    now_ms: i64,
    attempt: &str,
) -> PolicyResult<DispatchOutcome> {
    let names = branch_names(branch_policy)?;
    let target_role = names.role_of(&inputs.target_branch).ok_or_else(|| {
        PolicyError::new("Central CI target is not a managed branch.", 65)
    })?;
    validate_repository_capability(&inputs.repository, grants, "pr")?;
    let branch_context = contract
        .contexts
        .get(target_role)
        .and_then(|contexts| contexts.get("ci_evidence"))
        .cloned()
        .ok_or_else(|| PolicyError::new("Invalid gate contract.", 65))?;
    let ci = policy.get("ci").filter(|value| value.is_object());
    let context = if target_role != "stable" {
        branch_context.clone()
    } else {
        ci.and_then(|ci| ci.get("status_context"))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or(branch_context.clone())
    };
    if !crate::is_repository_name(control_repository) {
        return Err(PolicyError::new(
            "::error::Central CI control credentials are unavailable.",
            65,
        ));
    }
    let current_status = reader
        .get(&format!(
            "repos/{}/commits/{}/status",
            inputs.repository, inputs.head_sha
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let expected_scope = if target_role != "stable"
        || latest_ci_status(&current_status, &context)
            .and_then(|status| status.get("state").and_then(Value::as_str).map(str::to_string))
            == Some("success".to_string())
    {
        crate::ci_scope::read_current_pr_ci_scope(
            reader,
            &inputs.repository,
            inputs.pr_number,
            &inputs.head_sha,
            &inputs.target_branch,
            branch_policy,
        )?
    } else {
        None
    };
    if target_role == "development" {
        let scope = expected_scope.as_ref().ok_or_else(|| {
            PolicyError::new("Dev CI dispatch requires a current PR merge snapshot.", 75)
        })?;
        let security: Value = std::fs::read_to_string("policies/security.json")
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or(Value::Null);
        let template = std::fs::read_to_string("templates/bridge/private-source-ci.yml")
            .map_err(|_| PolicyError::new("Private CI bridge template is unavailable.", 65))?;
        assert_dev_ci_dispatch_source(reader, scope, branch_policy, &security, &template)?;
    }
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    if let Some(scope) = &expected_scope {
        let options = VerifiedCiEvidenceOptions {
            control_repository,
            target_repository: &inputs.repository,
            target_sha: &inputs.head_sha,
            expected_pr_scope: Some(scope),
            workflow_paths: &workflow_paths,
            ..Default::default()
        };
        if has_verified_ci_evidence(
            reader,
            &current_status,
            &options,
            contract,
            branch_policy,
            authority,
            &mut |_| {},
        )? {
            return Ok(DispatchOutcome {
                deferred: false,
                message: format!("Central CI already satisfied: {}@{}", inputs.repository, inputs.head_sha),
            });
        }
    }
    let private_wake = is_private_ci_completion_wake(&inputs.request_id);
    if !private_wake
        && has_active_ci_evidence_reservation(
            &current_status,
            reader,
            control_repository,
            &inputs.repository,
            &inputs.head_sha,
            now_ms,
            &branch_context,
            branch_policy,
            authority,
        )?
    {
        return Ok(DispatchOutcome {
            deferred: true,
            message: format!(
                "Central CI already active or reserved: {}@{}",
                inputs.repository, inputs.head_sha
            ),
        });
    }
    let mut message = if private_wake {
        format!(
            "Private CI completion wake-up; re-verifying {}#{}.",
            inputs.repository, inputs.pr_number
        )
    } else {
        String::new()
    };
    if has_unresolved_ci_evidence_failure(
        &current_status,
        reader,
        control_repository,
        &inputs.repository,
        &inputs.head_sha,
        control_sha,
        &branch_context,
        branch_policy,
        authority,
    )? {
        return Ok(DispatchOutcome {
            deferred: false,
            message: format!(
                "Central CI has an unresolved failure for this control revision: {}@{}",
                inputs.repository, inputs.head_sha
            ),
        });
    }
    let stale = has_stale_ci_evidence_failure(
        &current_status,
        reader,
        control_repository,
        &inputs.repository,
        &inputs.head_sha,
        control_sha,
        &branch_context,
        branch_policy,
        authority,
    )?;
    if stale {
        message = format!(
            "Previous CI failure used an older control revision; validating with current control: {}@{}",
            inputs.repository, inputs.head_sha
        );
    } else {
        let decision = if target_role == "development" {
            CiFailureRetryDecision::Stop
        } else {
            decide_ci_failure_retry(
                &current_status,
                reader,
                control_repository,
                &inputs.repository,
                &inputs.head_sha,
                now_ms,
                contract,
                branch_policy,
                authority,
            )?
        };
        if decision != CiFailureRetryDecision::Retry
            && current_status_has_failure(
                &current_status,
                &inputs.repository,
                &inputs.head_sha,
                &branch_context,
                authority,
            )
        {
            return Ok(DispatchOutcome {
                deferred: false,
                message: format!(
                    "Central CI failure is not eligible for another run: {}@{}",
                    inputs.repository, inputs.head_sha
                ),
            });
        }
    }
    if target_role != "stable" {
        let fresh = crate::ci_scope::read_current_pr_ci_scope(
            reader,
            &inputs.repository,
            inputs.pr_number,
            &inputs.head_sha,
            &inputs.target_branch,
            branch_policy,
        )?;
        let same = match (&fresh, &expected_scope) {
            (Some(fresh), Some(expected)) => {
                crate::ci_scope::pr_ci_scope_description(fresh, branch_policy)?
                    == crate::ci_scope::pr_ci_scope_description(expected, branch_policy)?
            }
            _ => false,
        };
        if !same {
            return Err(PolicyError::new(
                "Dev CI dispatch scope changed before reservation.",
                75,
            ));
        }
    }
    crate::status::publish_signed_status(
        authority,
        status_client,
        &inputs.repository,
        &inputs.head_sha,
        &context,
        "pending",
        "Central CI in progress",
        &inputs.run_url,
        attempt,
    )?;
    let mut client_payload = serde_json::Map::new();
    client_payload.insert("schema_version".to_string(), json!("1"));
    client_payload.insert("request_id".to_string(), json!(inputs.request_id));
    client_payload.insert("repository".to_string(), json!(inputs.repository));
    client_payload.insert("pr_number".to_string(), json!(inputs.pr_number));
    client_payload.insert("head_sha".to_string(), json!(inputs.head_sha));
    if target_role != "stable" {
        client_payload.insert("target_branch".to_string(), json!(inputs.target_branch));
    }
    dispatch_client
        .request(
            "POST",
            &format!("repos/{control_repository}/dispatches"),
            Some(&json!({"event_type": "run-central-ci", "client_payload": client_payload})),
        )
        .map_err(|error| PolicyError::new(error.message, 65))?;
    Ok(DispatchOutcome {
        deferred: true,
        message: format!(
            "Central CI dispatched: {}#{}",
            inputs.repository, inputs.pr_number
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> Value {
        json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}})
    }

    #[test]
    fn dispatch_arguments_are_strict() {
        let valid = vec![
            "fongap-labs/example".to_string(),
            "7".to_string(),
            "request".to_string(),
            "a".repeat(40),
            "https://github.com/fongap-labs/action-worker/actions/runs/1".to_string(),
            "policies/execution.json".to_string(),
        ];
        assert_eq!(
            parse_dispatch_args(&valid, &policy()).unwrap().target_branch,
            "main"
        );
        for mutate in [
            |args: &mut Vec<String>| args[0] = "invalid".to_string(),
            |args: &mut Vec<String>| args[1] = "0".to_string(),
            |args: &mut Vec<String>| args[2] = String::new(),
            |args: &mut Vec<String>| args[3] = "main".to_string(),
            |args: &mut Vec<String>| args.truncate(5),
            |args: &mut Vec<String>| args.push("feature".to_string()),
        ] {
            let mut candidate = valid.clone();
            mutate(&mut candidate);
            assert!(parse_dispatch_args(&candidate, &policy()).is_err());
        }
    }
}
