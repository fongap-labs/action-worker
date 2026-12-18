//! Bounded wait for verified Central CI evidence.
//!
//! A run URL in a status is only a claim. Success counts once the named control
//! run is confirmed as a successful CI Evidence run for the current snapshot.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::ci_evidence::{
    has_verified_ci_evidence, trusted_ci_status, GateContract, NoTrace,
    VerifiedCiEvidenceOptions,
};
use crate::ci_scope::{pr_ci_scope_description, read_current_pr_ci_scope};
use crate::github::GithubRead;
use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};
use crate::pr_preflight::is_governed_pull_direction;
use crate::status::StatusAuthority;

pub fn calculate_backoff(
    attempt: u32,
    initial_ms: u64,
    max_ms: u64,
    remaining_ms: i64,
    jitter_fraction: f64,
) -> u64 {
    let exponential = initial_ms.saturating_mul(2u64.saturating_pow(attempt.min(30)));
    let capped = exponential.min(max_ms);
    let jitter = capped as f64 * 0.2 * jitter_fraction.clamp(0.0, 1.0);
    let candidate = (capped as f64 + jitter).floor() as i64;
    candidate.min(max_ms as i64).min(remaining_ms).max(0) as u64
}

fn append_lines(variable: &str, lines: &[String]) -> Result<(), String> {
    let path = std::env::var(variable).unwrap_or_default();
    if path.is_empty() {
        return Ok(());
    }
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| error.to_string())?;
    writeln!(file, "{}", lines.join("\n")).map_err(|error| error.to_string())
}

pub fn assert_current_pull_head(
    reader: &dyn GithubRead,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    target_branch: &str,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let pull = reader
        .get(&format!("repos/{repository}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let current_head = pull
        .get("head")
        .and_then(|head| head.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_default = parse_branch_policy(branch_policy)?.is_default(repository, target_branch);
    let same_repository = pull
        .get("head")
        .and_then(|head| head.get("repo"))
        .and_then(|repo| repo.get("full_name"))
        .and_then(Value::as_str)
        == Some(repository);
    if !pull.is_object()
        || pull.get("head").is_none_or(|head| !head.is_object())
        || pull.get("state").and_then(Value::as_str) != Some("open")
        || current_head != head_sha
        || !is_governed_pull_direction(&pull, target_branch, branch_policy)
        || (!is_default && !same_repository)
    {
        return Err(PolicyError::new(
            format!(
                "::error::Abandoning obsolete CI wait for {repository}#{pr_number}: expected admitted {target_branch} direction and head {head_sha}, current head {}.",
                if current_head.is_empty() { "<missing>" } else { current_head }
            ),
            75,
        ));
    }
    Ok(())
}

fn publish_evidence(evidence: &Value) -> Result<(), String> {
    let output = evidence.to_string();
    if let Ok(path) = std::env::var("CI_EVIDENCE_PATH") {
        if !path.is_empty() {
            std::fs::write(path, format!("{output}\n")).map_err(|error| error.to_string())?;
        }
    }
    let jobs = evidence
        .get("jobs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut lines = vec![
        "### CI Evidence".to_string(),
        String::new(),
        format!("- workflow: {}", evidence.get("workflow").and_then(Value::as_str).unwrap_or("")),
        format!("- run/status id: {}", evidence.get("run_id").map(ToString::to_string).unwrap_or_default()),
        format!("- conclusion: {}", evidence.get("conclusion").and_then(Value::as_str).unwrap_or("")),
        format!("- gate: {}", evidence.get("gate_job").and_then(Value::as_str).unwrap_or("")),
        format!("- gate conclusion: {}", evidence.get("gate_conclusion").and_then(Value::as_str).unwrap_or("")),
        String::new(),
        "Jobs:".to_string(),
    ];
    for job in jobs {
        lines.push(format!(
            "- {}: {}",
            job.get("name").and_then(Value::as_str).unwrap_or(""),
            job.get("conclusion").and_then(Value::as_str).unwrap_or("")
        ));
    }
    append_lines("GITHUB_STEP_SUMMARY", &lines)?;
    println!("{output}");
    Ok(())
}

fn jitter() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as f64
        / 1_000_000_000.0
}

#[allow(clippy::too_many_arguments)]
pub fn wait_for_central_status(
    reader: &dyn GithubRead,
    authority: &StatusAuthority,
    contract: &GateContract,
    branch_policy: &Value,
    ci: &Value,
    repository: &str,
    head_sha: &str,
    control_repository: &str,
    poll_seconds: u64,
    timeout_minutes: u64,
    pr_number: Option<u64>,
    target_branch: &str,
    is_snapshot_only: bool,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<()> {
    let branches = parse_branch_policy(branch_policy)?;
    let record = branches
        .get(repository, target_branch)
        .ok_or_else(|| PolicyError::new("Invalid gate target branch.", 65))?;
    let branch_context = contract
        .context(repository, target_branch, "ci_evidence")
        .ok_or_else(|| PolicyError::new("Invalid gate target branch.", 65))?
        .to_string();
    if !record.is_default() && pr_number.unwrap_or(0) < 1 {
        return Err(PolicyError::new(
            "Branch CI wait requires an explicit PR number.",
            65,
        ));
    }
    let declared_context = ci.get("status_context").and_then(Value::as_str).unwrap_or("");
    let context = if record.is_default() {
        if declared_context.is_empty() {
            branch_context
        } else {
            declared_context.to_string()
        }
    } else {
        branch_context
    };
    let deadline = Instant::now() + Duration::from_secs(timeout_minutes * 60);
    let initial = poll_seconds * 1000;
    let max_poll = 60_000u64;
    let mut attempt = 0u32;
    while Instant::now() < deadline {
        if let Some(pr_number) = pr_number {
            assert_current_pull_head(
                reader,
                repository,
                pr_number,
                head_sha,
                target_branch,
                branch_policy,
            )?;
        }
        let response = reader
            .get(&format!("repos/{repository}/commits/{head_sha}/status"))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let status = trusted_ci_status(&response, &context, control_repository);
        attempt += 1;
        let state = status
            .as_ref()
            .map(|status| status.get("state").and_then(Value::as_str).unwrap_or(""))
            .unwrap_or("");
        let attested = status.as_ref().is_none_or(|status| {
            record.is_default()
                || authority.validate(
                    status,
                    &crate::status::Subject {
                        repository: repository.to_string(),
                        sha: head_sha.to_string(),
                        context: context.clone(),
                    },
                    None,
                )
        });
        if status.is_none() || !attested || state == "pending" {
            if is_snapshot_only {
                println!(
                    "::notice::No terminal trusted CI evidence is available for advisory review."
                );
                return Ok(());
            }
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .map(|left| left.as_millis() as i64)
                .unwrap_or(0);
            eprintln!(
                "Central CI pending: waiting for trusted {repository}@{head_sha} context={context} (poll {attempt}, remaining {}m)",
                (remaining.max(0) as f64 / 60_000.0).ceil()
            );
            if Instant::now() < deadline {
                wait(calculate_backoff(
                    attempt,
                    initial,
                    max_poll,
                    remaining,
                    jitter(),
                ));
            }
            continue;
        }
        let status = status.unwrap_or(Value::Null);
        let state = status.get("state").and_then(Value::as_str).unwrap_or("unknown");
        if state == "success" {
            let poll_ms = poll_seconds * 1000;
            let expected_pr_scope = match pr_number {
                None => None,
                Some(number) => read_current_pr_ci_scope(
                    reader,
                    repository,
                    number,
                    head_sha,
                    target_branch,
                    branch_policy,
                )?,
            };
            if pr_number.is_some() && expected_pr_scope.is_none() {
                return Err(PolicyError::new(
                    "::error::CI merge snapshot is not current; revalidate first.",
                    75,
                ));
            }
            let workflow_paths = contract
                .trusted_workflows
                .get("ci_evidence")
                .cloned()
                .unwrap_or_default();
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .map(|left| left.as_millis() as i64)
                .unwrap_or(0);
            let run_attempts = if is_snapshot_only {
                1
            } else {
                ((remaining.max(1) as f64 / poll_ms as f64).ceil() as u32).max(1)
            };
            let options = VerifiedCiEvidenceOptions {
                control_repository: control_repository,
                target_repository: repository,
                target_sha: head_sha,
                expected_pr_scope: expected_pr_scope.as_ref(),
                expected_merge_group_scope: None,
                approved_status_fingerprint: None,
                workflow_paths: &workflow_paths,
                run_attempts,
                status_attempts: 1,
                retry_delay_ms: poll_ms,
                trace: &NoTrace,
            };
            let verified = has_verified_ci_evidence(
                reader,
                &response,
                &options,
                contract,
                branch_policy,
                authority,
                wait,
            )?;
            if !verified {
                return Err(PolicyError::new(
                    format!(
                        "::error::CI Evidence for {repository}@{head_sha} was not produced by a successful Action Worker CI run."
                    ),
                    65,
                ));
            }
            if let (Some(expected), Some(number)) = (&expected_pr_scope, pr_number) {
                let current = read_current_pr_ci_scope(
                    reader,
                    repository,
                    number,
                    head_sha,
                    target_branch,
                    branch_policy,
                )?;
                let current = current.ok_or_else(|| {
                    PolicyError::new("::error::CI merge snapshot changed during verification.", 75)
                })?;
                if pr_ci_scope_description(&current, branch_policy)?
                    != pr_ci_scope_description(expected, branch_policy)?
                {
                    return Err(PolicyError::new(
                        "::error::CI merge snapshot changed during verification.",
                        75,
                    ));
                }
            }
        }
        if let Some(pr_number) = pr_number {
            assert_current_pull_head(
                reader,
                repository,
                pr_number,
                head_sha,
                target_branch,
                branch_policy,
            )?;
        }
        let conclusion = if state == "success" { "success" } else { "failure" };
        let run_id = status.get("id").cloned().unwrap_or(Value::Null);
        let evidence = json!({
            "repository": repository,
            "head_sha": head_sha,
            "workflow": "central-ci",
            "gate_job": context,
            "run_id": run_id,
            "status": "completed",
            "conclusion": conclusion,
            "gate_conclusion": conclusion,
            "jobs": [{"name": context, "status": "completed", "conclusion": conclusion}]
        });
        publish_evidence(&evidence).map_err(|error| PolicyError::new(error, 65))?;
        return Ok(());
    }
    Err(PolicyError::new(
        format!(
            "::error::Timed out waiting for central CI: repository={repository} head={head_sha} timeout={timeout_minutes}m attempts={attempt}"
        ),
        1,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;

    #[test]
    fn backoff_is_capped_by_policy_and_remaining_time() {
        assert_eq!(calculate_backoff(0, 15_000, 60_000, 3_600_000, 0.0), 15_000);
        assert_eq!(calculate_backoff(2, 15_000, 60_000, 3_600_000, 0.0), 60_000);
        assert_eq!(calculate_backoff(10, 15_000, 60_000, 5_000, 1.0), 5_000);
        assert_eq!(calculate_backoff(10, 15_000, 60_000, -1, 1.0), 0);
    }

    struct FakeReader(std::collections::BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    #[test]
    fn current_pull_head_rejects_stale_or_unmanaged_directions() {
        let repository = "fongap-labs/action-worker";
        let head = "a".repeat(40);
        let policy = json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/action-worker": {
                    "release_key": "action-worker",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect Stable Branch", "template": "protected-branch"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect Beta Branch", "template": "protected-branch"}}
                    }
                }
            }
        });
        let pull = json!({"state": "open", "base": {"ref": "main", "repo": {"full_name": repository}}, "head": {"sha": head, "ref": "feat/x", "repo": {"full_name": repository}}});
        let reader = FakeReader(std::collections::BTreeMap::from([(
            format!("repos/{repository}/pulls/7"),
            pull.clone(),
        )]));
        assert!(assert_current_pull_head(&reader, repository, 7, &head, "main", &policy).is_ok());
        assert!(assert_current_pull_head(&reader, repository, 7, &"b".repeat(40), "main", &policy).is_err());
        let mut closed = pull.clone();
        closed["state"] = json!("closed");
        let reader = FakeReader(std::collections::BTreeMap::from([(
            format!("repos/{repository}/pulls/7"),
            closed,
        )]));
        assert!(assert_current_pull_head(&reader, repository, 7, &head, "main", &policy).is_err());
    }
}
