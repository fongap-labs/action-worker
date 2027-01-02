//! Central CI dispatch admission and reservation.

use serde_json::{json, Value};

use crate::branch_ci::is_private_ci_completion_wake;
use crate::ci_evidence::{has_verified_ci_evidence, latest_ci_status, GateContract, VerifiedCiEvidenceOptions};
use crate::failure_budget::{
    decide_ci_failure_retry, has_active_ci_evidence_reservation, has_stale_ci_evidence_failure,
    has_unresolved_ci_evidence_failure, CiFailureRetryDecision,
};
use crate::github::{GithubClient, GithubRead};
use crate::policy::{parse_branch_policy, validate_repository_capability, PolicyError, PolicyResult};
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

fn read_current_pr_base_sha(
    reader: &dyn GithubRead,
    repository: &str,
    pr_number: u64,
    expected_head_sha: &str,
    expected_branch: &str,
) -> PolicyResult<String> {
    let pull = reader
        .get(&format!("repos/{repository}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let base = pull
        .get("base")
        .and_then(|value| value.as_object())
        .ok_or_else(|| PolicyError::new("Central CI PR base metadata is unavailable.", 75))?;
    let head = pull
        .get("head")
        .and_then(|value| value.as_object())
        .and_then(|value| value.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let branch = base.get("ref").and_then(Value::as_str).unwrap_or("");
    let sha = base.get("sha").and_then(Value::as_str).unwrap_or("");
    if pull.get("state").and_then(Value::as_str) != Some("open")
        || head != expected_head_sha
        || branch != expected_branch
        || !crate::is_full_sha(sha)
    {
        return Err(PolicyError::new(
            "Central CI PR base/head changed before dispatch.",
            75,
        ));
    }
    Ok(sha.to_string())
}

pub fn parse_dispatch_args(args: &[String], branch_policy: &Value) -> PolicyResult<DispatchInputs> {
    if args.len() != 7 {
        return Err(PolicyError::new(
            "Usage: aw-engine dispatch-central-ci <repository> <pr-number> <request-id> <head-sha> <run-url> <policy-file> <managed-branch>",
            64,
        ));
    }
    let repository = &args[0];
    let pr_number = &args[1];
    let request_id = &args[2];
    let head_sha = &args[3];
    let run_url = &args[4];
    let policy_path = &args[5];
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new(
            "::error::Invalid central CI repository.",
            64,
        ));
    }
    let branches = parse_branch_policy(branch_policy)?;
    let target_branch = args[6].clone();
    if target_branch.is_empty() {
        return Err(PolicyError::new(
            "Central CI target branch must be explicit and governed.",
            64,
        ));
    }
    if !branches.is_governed(repository, &target_branch) {
        return Err(PolicyError::new(
            "Central CI target is not a managed branch.",
            65,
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

// A failure continuation reports a signed terminal verdict; it is not a
// request to restart CI. Bind it to the current status and its producing run.
fn is_current_failure_continuation(
    inputs: &DispatchInputs,
    response: &Value,
    context: &str,
    control_repository: &str,
    authority: &StatusAuthority,
) -> bool {
    let Some(status) = latest_ci_status(response, context) else {
        return false;
    };
    let Some(run_id) = status
        .get("target_url")
        .and_then(Value::as_str)
        .and_then(|url| crate::ci_evidence::trusted_control_run_id(url, control_repository))
    else {
        return false;
    };
    inputs.request_id == format!("ci-fail-{run_id}")
        && current_status_has_failure(
            response,
            &inputs.repository,
            &inputs.head_sha,
            context,
            authority,
        )
}

#[allow(clippy::too_many_arguments)]
pub fn run_dispatch_central_ci(
    inputs: &DispatchInputs,
    reader: &dyn GithubRead,
    status_client: &GithubClient,
    dispatch_client: &GithubClient,
    contract: &GateContract,
    branch_policy: &Value,
    grants: &Value,
    authority: &StatusAuthority,
    control_repository: &str,
    control_sha: &str,
    now_ms: i64,
    attempt: &str,
) -> PolicyResult<DispatchOutcome> {
    let branches = parse_branch_policy(branch_policy)?;
    let target = branches
        .get(&inputs.repository, &inputs.target_branch)
        .ok_or_else(|| {
            PolicyError::new("Central CI target is not a managed branch.", 65)
        })?;
    validate_repository_capability(&inputs.repository, grants, "pr")?;
    // The branch record in the gate contract owns the status context for every
    // branch, default or not. There is no separate default-branch override.
    let context = contract
        .context(&inputs.repository, &inputs.target_branch, "ci_evidence")
        .map(str::to_string)
        .ok_or_else(|| PolicyError::new("Invalid gate contract.", 65))?;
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
    let expected_scope = if !target.is_default()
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
    let base_sha = read_current_pr_base_sha(
        reader,
        &inputs.repository,
        inputs.pr_number,
        &inputs.head_sha,
        &inputs.target_branch,
    )?;
    let private_wake = is_private_ci_completion_wake(&inputs.request_id);
    if !private_wake
        && has_active_ci_evidence_reservation(
            &current_status,
            reader,
            control_repository,
            &inputs.repository,
            &inputs.head_sha,
            now_ms,
            &context,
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
    if private_wake {
        println!(
            "Private CI completion wake-up; re-verifying {}#{}.",
            inputs.repository, inputs.pr_number
        );
    }
    if has_unresolved_ci_evidence_failure(
        &current_status,
        reader,
        control_repository,
        &inputs.repository,
        &inputs.head_sha,
        control_sha,
        &context,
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
    if is_current_failure_continuation(
        inputs,
        &current_status,
        &context,
        control_repository,
        authority,
    ) {
        return Ok(DispatchOutcome {
            deferred: false,
            message: format!(
                "Central CI failure continuation will collect the signed verdict without redispatch: {}@{}",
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
        &context,
        now_ms,
        contract,
        branch_policy,
        authority,
    )?;
    if stale {
        println!(
            "Previous CI failure used an older control revision; validating with current control: {}@{}",
            inputs.repository, inputs.head_sha
        );
    } else {
        let decision = decide_ci_failure_retry(
            &current_status,
            reader,
            control_repository,
            &inputs.repository,
            &inputs.head_sha,
            &context,
            now_ms,
            contract,
            branch_policy,
            authority,
        )?;
        if decision != CiFailureRetryDecision::Retry
            && current_status_has_failure(
                &current_status,
                &inputs.repository,
                &inputs.head_sha,
                &context,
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
    if !target.is_default() {
        // Non-default governed branches must keep their exact PR snapshot until
        // the dispatch reservation is recorded.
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
                "Managed branch CI dispatch scope changed before reservation.",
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
    client_payload.insert("base_sha".to_string(), json!(base_sha));
    client_payload.insert("head_sha".to_string(), json!(inputs.head_sha));
    client_payload.insert("target_branch".to_string(), json!(inputs.target_branch));
    let source = std::env::var("AW_CI_SOURCE").unwrap_or_else(|_| "event".to_string());
    if !matches!(source.as_str(), "event" | "poller" | "manual") {
        return Err(PolicyError::new("Invalid central CI request source.", 65));
    }
    client_payload.insert("source".to_string(), json!(source));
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
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/example": {
                    "release_key": "example",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "example", "channels": ["stable"], "ruleset": {"name": "Protect main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "example-next", "channels": ["beta"], "ruleset": {"name": "Protect next", "template": "protected"}}
                    }
                }
            }
        })
    }

    #[test]
    fn failure_continuation_only_collects_the_current_signed_failure() {
        use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
        use base64::Engine;

        let control = "fongap-labs/action-worker";
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        let migration = Migration::from_policy(&json!({
            "schema_version": 1, "recorded_before": "2020-01-01T00:00:00Z", "fingerprints": []
        }))
        .unwrap();
        let authority = StatusAuthority::new(migration, keyring);
        let context = "main CI Evidence";
        let mut inputs = DispatchInputs {
            repository: "fongap-labs/example".to_string(),
            pr_number: 7,
            request_id: "ci-fail-42".to_string(),
            head_sha: "a".repeat(40),
            run_url: format!("https://github.com/{control}/actions/runs/43"),
            policy_path: "policies/execution.json".to_string(),
            target_branch: "main".to_string(),
        };
        let mut fact = CommitStatus {
            repository: inputs.repository.clone(),
            sha: inputs.head_sha.clone(),
            state: "failure".to_string(),
            context: context.to_string(),
            description: format!("N:{}", "b".repeat(62)),
            target_url: format!("https://github.com/{control}/actions/runs/42"),
        };
        let response = |fact: &CommitStatus| json!({"statuses": [{
            "context": fact.context, "state": fact.state,
            "description": authority.sign(fact, "1").unwrap(), "target_url": fact.target_url,
            "created_at": "2027-01-02T04:45:00Z"
        }]});
        let matches = |inputs: &DispatchInputs, facts: &Value| {
            is_current_failure_continuation(inputs, facts, context, control, &authority)
        };
        assert!(matches(&inputs, &response(&fact)));
        // Genuine transient failures remain eligible through the ordinary retry budget,
        // not through their notification event.
        fact.description = format!("R0:{}", "c".repeat(62));
        assert!(matches(&inputs, &response(&fact)));
        inputs.request_id = "ci-fail-41".to_string();
        assert!(!matches(&inputs, &response(&fact)));
        inputs.request_id = "intake-current-head".to_string();
        assert!(!matches(&inputs, &response(&fact)));
        inputs.request_id = "ci-fail-42".to_string();
        let mut unsigned = response(&fact);
        unsigned["statuses"][0]["description"] = json!(fact.description);
        assert!(!matches(&inputs, &unsigned));
        fact.state = "success".to_string();
        assert!(!matches(&inputs, &response(&fact)));
        fact.state = "pending".to_string();
        assert!(!matches(&inputs, &response(&fact)));
        fact.state = "failure".to_string();
        fact.sha = "d".repeat(40);
        assert!(!matches(&inputs, &response(&fact)));
        fact.sha = inputs.head_sha.clone();
        fact.target_url = "https://github.com/other/control/actions/runs/42".to_string();
        assert!(!matches(&inputs, &response(&fact)));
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
            "main".to_string(),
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
            |args: &mut Vec<String>| args.truncate(6),
            |args: &mut Vec<String>| args[6] = "feature".to_string(),
            |args: &mut Vec<String>| args.push("extra".to_string()),
        ] {
            let mut candidate = valid.clone();
            mutate(&mut candidate);
            assert!(parse_dispatch_args(&candidate, &policy()).is_err());
        }
    }
}
