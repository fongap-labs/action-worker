//! Bounded retry decisions for Central CI failures and reservations.

use serde_json::Value;

use crate::ci_evidence::{
    is_verified_ci_failure_run, latest_ci_status, run_inside_window, trusted_control_run_id, GateContract,
    VerifiedCiEvidenceOptions,
};
use crate::failure::{
    ci_failure_retry_delay_ms, parse_ci_failure_marker, MAX_CI_FAILURE_ATTEMPTS,
};
use crate::github::GithubRead;
use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};
use crate::status::{parse_timestamp, StatusAuthority, Subject};

pub const PENDING_LEASE_MS: i64 = 120_000;
pub const ACTIVE_RUN_STATES: [&str; 5] =
    ["queued", "in_progress", "pending", "waiting", "requested"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CiFailureRetryDecision {
    Retry,
    Wait,
    Stop,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn read(reader: &dyn GithubRead, path: &str) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| PolicyError::new(error.message, 65))
}

pub fn decide_ci_failure_retry(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    ci_context: &str,
    now_ms: i64,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<CiFailureRetryDecision> {
    decide_ci_failure_retry_with_mode(
        response, reader, control_repository, target_repository, target_sha, ci_context,
        now_ms, contract, branch_policy, authority, false,
    )
}

// A verified newer control revision may justify revalidation, but it must
// consume the same signed failure budget rather than resetting it.
#[allow(clippy::too_many_arguments)]
fn decide_ci_failure_retry_with_mode(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    ci_context: &str,
    now_ms: i64,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    stale_control: bool,
) -> PolicyResult<CiFailureRetryDecision> {
    let latest = match latest_ci_status(response, ci_context) {
        Some(latest)
            if text(&latest, "state") == "failure"
                && authority.validate(
                    &latest,
                    &Subject {
                        repository: target_repository.to_string(),
                        sha: target_sha.to_string(),
                        context: ci_context.to_string(),
                    },
                    None,
                ) =>
        {
            latest
        }
        _ => return Ok(CiFailureRetryDecision::Stop),
    };
    let marker = match parse_ci_failure_marker(&StatusAuthority::original_status_description(&latest))
    {
        Some(marker) if marker.retryable || stale_control => marker,
        _ => return Ok(CiFailureRetryDecision::Stop),
    };
    let history = read(
        reader,
        &format!("repos/{target_repository}/commits/{target_sha}/statuses?per_page=100&page=1"),
    )?;
    let history = match history.as_array() {
        Some(history) if history.len() < 100 => history,
        _ => return Ok(CiFailureRetryDecision::Stop),
    };
    let latest_historical = latest_ci_status(&serde_json::json!({"statuses": history}), ci_context)
        .unwrap_or(Value::Null);
    if latest_historical.is_null()
        || ["description", "target_url", "created_at", "state"].iter().any(|key| {
            latest_historical.get(*key).and_then(Value::as_str)
                != latest.get(*key).and_then(Value::as_str)
        })
    {
        return Ok(CiFailureRetryDecision::Wait);
    }
    let mut statuses: Vec<&Value> = history
        .iter()
        .filter(|status| {
            text(status, "context") == ci_context
                && text(status, "state") == "failure"
                && authority.validate(
                    status,
                    &Subject {
                        repository: target_repository.to_string(),
                        sha: target_sha.to_string(),
                        context: ci_context.to_string(),
                    },
                    None,
                )
        })
        .collect();
    statuses.sort_by(|left, right| text(right, "created_at").cmp(text(left, "created_at")));
    let mut seen = std::collections::BTreeSet::new();
    let mut failure_count = 0u32;
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    for status in statuses {
        // Preserve the existing transient budget across fingerprints and also
        // count permanent markers for the same cause across control revisions.
        match parse_ci_failure_marker(&StatusAuthority::original_status_description(status)) {
            Some(historical) if historical.fingerprint == marker.fingerprint
                || (marker.retryable && historical.retryable) => {}
            _ => continue,
        }
        let run_id = trusted_control_run_id(text(status, "target_url"), control_repository);
        let attempt = StatusAuthority::run_attempt(status);
        let (Some(run_id), Some(attempt)) = (run_id, attempt) else {
            return Ok(CiFailureRetryDecision::Stop);
        };
        if !seen.insert(format!("{run_id}:{attempt}")) {
            continue;
        }
        let run_path = format!("repos/{control_repository}/actions/runs/{run_id}");
        let run = read(reader, &run_path)?;
        if ACTIVE_RUN_STATES.contains(&text(&run, "status")) {
            return Ok(CiFailureRetryDecision::Wait);
        }
        let current_attempt = run.get("run_attempt").and_then(Value::as_u64);
        let failed_run = if current_attempt.is_some_and(|current| current > attempt) {
            read(reader, &format!("{run_path}/attempts/{attempt}"))?
        } else {
            run.clone()
        };
        if failed_run.get("run_attempt").and_then(Value::as_u64) != Some(attempt)
            || !crate::is_full_sha(text(&run, "head_sha"))
            || text(&failed_run, "head_sha") != text(&run, "head_sha")
        {
            return Ok(CiFailureRetryDecision::Stop);
        }
        let options = VerifiedCiEvidenceOptions {
            control_repository,
            target_repository,
            target_sha,
            workflow_paths: &workflow_paths,
            ..Default::default()
        };
        if !is_verified_ci_failure_run(
            &failed_run,
            status,
            ci_context,
            &options,
            contract,
            branch_policy,
            authority,
        ) {
            return Ok(CiFailureRetryDecision::Stop);
        }
        failure_count += 1;
        if failure_count >= MAX_CI_FAILURE_ATTEMPTS {
            return Ok(CiFailureRetryDecision::Stop);
        }
    }
    if failure_count < 1 {
        return Ok(CiFailureRetryDecision::Stop);
    }
    if !marker.retryable {
        // Only the caller which verified an actual forward control revision
        // may reach this branch. Permanent failures otherwise remain blocked.
        return Ok(CiFailureRetryDecision::Retry);
    }
    let failed_at = match parse_timestamp(text(&latest, "created_at")) {
        Some(value) => value,
        None => return Ok(CiFailureRetryDecision::Stop),
    };
    let delay = ci_failure_retry_delay_ms(
        failure_count as i64,
        &marker.fingerprint,
        marker.retry_after_seconds,
    ) as i64;
    Ok(if now_ms < failed_at + delay {
        CiFailureRetryDecision::Wait
    } else {
        CiFailureRetryDecision::Retry
    })
}

#[allow(clippy::too_many_arguments)]
pub fn has_active_ci_evidence_reservation(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    now_ms: i64,
    context: &str,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<bool> {
    let latest = match latest_ci_status(response, context) {
        Some(latest)
            if text(&latest, "state") == "pending"
                && authority.validate(
                    &latest,
                    &Subject {
                        repository: target_repository.to_string(),
                        sha: target_sha.to_string(),
                        context: context.to_string(),
                    },
                    None,
                ) =>
        {
            latest
        }
        _ => return Ok(false),
    };
    if let Some(run_id) = trusted_control_run_id(text(&latest, "target_url"), control_repository) {
        let run = read(
            reader,
            &format!("repos/{control_repository}/actions/runs/{run_id}"),
        )?;
        let stable = parse_branch_policy(branch_policy)?
            .default_branch(control_repository)
            .unwrap_or("")
            .to_string();
        if run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            == Some(control_repository)
            && text(&run, "head_branch") == stable
            && [
                ".github/workflows/central-ci-dispatch.yml",
                ".github/workflows/handle-pr-dispatch.yml",
            ]
            .contains(&text(&run, "path"))
            && ACTIVE_RUN_STATES.contains(&text(&run, "status"))
        {
            return Ok(true);
        }
    }
    Ok(match parse_timestamp(text(&latest, "updated_at")) {
        Some(updated) => now_ms >= updated && now_ms - updated < PENDING_LEASE_MS,
        None => false,
    })
}

/// A historic signed but unclassified verdict may be reconsidered only if the
/// immutable comparison proves both the marker protocol repair and an actual
/// change to this repository's own test recipe. Other generic failures remain
/// closed. An incomplete compare or a renamed/missing identity is not proof.
fn legacy_marker_recipe_changed(comparison: &Value, target_repository: &str) -> bool {
    if text(comparison, "status") != "ahead" || !crate::is_repository_name(target_repository) {
        return false;
    }
    let Some((_, name)) = target_repository.split_once('/') else {
        return false;
    };
    let Some(files) = comparison.get("files").and_then(Value::as_array) else {
        return false;
    };
    if files.is_empty() || files.len() >= 300 {
        return false;
    }
    let prefix = format!("tests/packs/{name}/");
    let mut recipe_changed = false;
    let mut marker_repaired = false;
    for file in files {
        let path = text(file, "filename");
        let status = text(file, "status");
        if !crate::is_safe_relative_path(path)
            || !["added", "removed", "modified", "renamed", "copied", "changed"].contains(&status)
        {
            return false;
        }
        if status == "renamed" && !crate::is_safe_relative_path(text(file, "previous_filename")) {
            return false;
        }
        // A purely descriptive pack edit is not evidence that tests changed.
        let test_recipe_path = |value: &str| {
            value.strip_prefix(&prefix).is_some_and(|relative| {
                relative.ends_with(".py") || relative == "pack.json"
            })
        };
        recipe_changed |= test_recipe_path(path)
            || (status == "renamed" && test_recipe_path(text(file, "previous_filename")));
        if path == "rust-engine/src/main.rs" && status == "modified" {
            let patch = text(file, "patch");
            marker_repaired |= patch.lines().any(|line| {
                line.starts_with('-') && line[1..].trim() == "let marker = ci_failure_fingerprint("
            }) && patch.lines().any(|line| {
                line.starts_with('+') && line[1..].trim() == "let marker = ci_failure_marker("
            });
        }
    }
    recipe_changed && marker_repaired
}

fn legacy_marker_publish_attempt(jobs: &Value, run_id: u64, attempt: u64) -> bool {
    let Some(items) = jobs.get("jobs").and_then(Value::as_array) else {
        return false;
    };
    if items.is_empty() || jobs.get("total_count").and_then(Value::as_u64) != Some(items.len() as u64) {
        return false;
    }
    let publishes: Vec<_> = items.iter().filter(|job| text(job, "name") == "Publish Central CI").collect();
    if publishes.len() != 1 {
        return false;
    }
    let job = publishes[0];
    job.get("run_id").and_then(Value::as_u64) == Some(run_id)
        && job.get("id").and_then(Value::as_u64).is_some_and(|id| id > 0)
        // The authenticated list endpoint is already scoped to this exact attempt;
        // if GitHub supplies its optional duplicate field, it must agree.
        && job.get("run_attempt").is_none_or(|value| value.as_u64() == Some(attempt))
        && text(job, "status") == "completed"
        && text(job, "conclusion") == "failure"
        && job.get("steps").and_then(Value::as_array).is_some_and(|steps| {
            steps.iter().any(|step| text(step, "name") == "Classify failed CI evidence"
                && text(step, "status") == "completed"
                && text(step, "conclusion") == "success")
                && steps.iter().any(|step| text(step, "name") == "Publish target status"
                    && text(step, "status") == "completed"
                    && text(step, "conclusion") == "failure")
        })
}

#[allow(clippy::too_many_arguments)]
pub fn has_stale_ci_evidence_failure(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    current_control_head_sha: &str,
    context: &str,
    now_ms: i64,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<bool> {
    let Some(latest) = latest_ci_status(response, context) else {
        return Ok(false);
    };
    let attempt = StatusAuthority::run_attempt(&latest);
    let is_sha = |value: &str| {
        value.len() == 40
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    if text(&latest, "state") != "failure"
        || !authority.validate(
            &latest,
            &Subject {
                repository: target_repository.to_string(),
                sha: target_sha.to_string(),
                context: context.to_string(),
            },
            None,
        )
        || !is_sha(current_control_head_sha)
    {
        return Ok(false);
    }
    let Some(run_id) = trusted_control_run_id(text(&latest, "target_url"), control_repository)
    else {
        return Ok(false);
    };
    let description = StatusAuthority::original_status_description(&latest);
    // The reviewed #540 cleanup check was introduced after this exact, unclassified
    // failure. Allow one fresh central run, not a successful verdict or a general
    // markerless retry. A new failed run has a different ID and cannot reuse this.
    let reviewed_cleanup_retry = control_repository == "fongap-labs/action-worker"
        && target_repository == "fongap-labs/delta"
        && target_sha == "3427917bbf96b976126e2d68d2955dfd183a0f7b"
        && context == "main CI Evidence"
        && run_id == 51941648645
        && description == "Central CI failed";
    // The reviewed mirror-only gate was installed after this exact #546 failure.
    // Its old central run cannot be repaired by rerunning the old workflow.
    let reviewed_mirror_retry = control_repository == "fongap-labs/action-worker"
        && target_repository == "fongap-labs/delta"
        && target_sha == "afa84e4d9b5c011165b4536a1de2a54e4217c19d"
        && context == "main CI Evidence"
        && run_id == 52035574145
        && description == "Central CI failed";
    let legacy_marker_retry = description == "Central CI failed"
        && !reviewed_cleanup_retry && !reviewed_mirror_retry;
    if !reviewed_cleanup_retry
        && !reviewed_mirror_retry
        && !legacy_marker_retry
        && parse_ci_failure_marker(&description).is_none()
    {
        return Ok(false);
    }
    let run_path = format!("repos/{control_repository}/actions/runs/{run_id}");
    let run = if legacy_marker_retry {
        match reader.get(&run_path) {
            Ok(run) => run,
            Err(error) if error.status == Some(404) => return Ok(false),
            Err(error) => return Err(PolicyError::new(error.message, 65)),
        }
    } else {
        read(reader, &run_path)?
    };
    if reviewed_cleanup_retry
        && text(&run, "head_sha") != "1ef93cac1df3dd350acef7bac899645cf53e6bf3"
    {
        return Ok(false);
    }
    if reviewed_mirror_retry
        && text(&run, "head_sha") != "c5fcef3e0ef849c038da584354da4fcbfdabe6ea"
    {
        return Ok(false);
    }
    let Some(attempt) = attempt else {
        return Ok(false);
    };
    let current_attempt = run.get("run_attempt").and_then(Value::as_f64).unwrap_or(0.0);
    if !run.is_object()
        || text(&run, "status") != "completed"
        || text(&run, "head_sha") == current_control_head_sha
    {
        return Ok(false);
    }
    // A skipped rerun must not erase the signed failure from an earlier attempt.
    let failed_run = if current_attempt > attempt as f64 {
        read(reader, &format!("{run_path}/attempts/{attempt}"))?
    } else {
        run.clone()
    };
    let stable = parse_branch_policy(branch_policy)?
        .default_branch(control_repository)
        .unwrap_or("")
        .to_string();
    let verified_failure = failed_run.get("id").and_then(Value::as_f64) == Some(run_id as f64)
        && failed_run.get("run_attempt").and_then(Value::as_f64) == Some(attempt as f64)
        && text(&failed_run, "head_sha") == text(&run, "head_sha")
        && failed_run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            == Some(control_repository)
        && text(&failed_run, "path") == ".github/workflows/central-ci-dispatch.yml"
        && text(&failed_run, "event") == "repository_dispatch"
        && text(&failed_run, "head_branch") == stable
        && text(&failed_run, "status") == "completed"
        && text(&failed_run, "conclusion") == "failure"
        && is_sha(text(&run, "head_sha"))
        && text(&run, "head_sha") != current_control_head_sha;
    if !verified_failure {
        return Ok(false);
    }
    if legacy_marker_retry && !parse_timestamp(text(&latest, "created_at"))
        .is_some_and(|created_at| run_inside_window(&failed_run, created_at))
    {
        return Ok(false);
    }
    let comparison = read(
        reader,
        &format!(
            "repos/{control_repository}/compare/{}...{current_control_head_sha}",
            text(&run, "head_sha")
        ),
    )?;
    if legacy_marker_retry {
        if !legacy_marker_recipe_changed(&comparison, target_repository)
        {
            return Ok(false);
        }
        let jobs = read(reader, &format!("{run_path}/attempts/{attempt}/jobs?per_page=100"))?;
        return Ok(legacy_marker_publish_attempt(&jobs, run_id, attempt));
    }
    if text(&comparison, "status") != "ahead" {
        return Ok(false);
    }
    // Existing individually reviewed legacy receipts retain their exact one-time
    // path. All classified failures use the shared, bounded retry decision.
    if reviewed_cleanup_retry || reviewed_mirror_retry {
        return Ok(true);
    }
    Ok(decide_ci_failure_retry_with_mode(
        response, reader, control_repository, target_repository, target_sha, context,
        now_ms, contract, branch_policy, authority, true,
    )? == CiFailureRetryDecision::Retry)
}

#[allow(clippy::too_many_arguments)]
pub fn has_unresolved_ci_evidence_failure(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    current_control_head_sha: &str,
    context: &str,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<bool> {
    let Some(latest) = latest_ci_status(response, context) else {
        return Ok(false);
    };
    if text(&latest, "state") != "pending"
        || !authority.validate(
            &latest,
            &Subject {
                repository: target_repository.to_string(),
                sha: target_sha.to_string(),
                context: context.to_string(),
            },
            None,
        )
    {
        return Ok(false);
    }
    let Some(run_id) = trusted_control_run_id(text(&latest, "target_url"), control_repository)
    else {
        return Ok(false);
    };
    let run = read(
        reader,
        &format!("repos/{control_repository}/actions/runs/{run_id}"),
    )?;
    if !run.is_object() {
        return Ok(false);
    }
    let workflow = text(&run, "path");
    let event = text(&run, "event");
    let has_started_ci = workflow == ".github/workflows/central-ci-dispatch.yml"
        && StatusAuthority::original_status_description(&latest)
            == "Central CI running; awaiting test verdict";
    let stable = parse_branch_policy(branch_policy)?
        .default_branch(control_repository)
        .unwrap_or("")
        .to_string();
    let head_sha = text(&run, "head_sha");
    let is_sha = |value: &str| {
        value.len() == 40
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    if run
        .get("repository")
        .and_then(|repository| repository.get("full_name"))
        .and_then(Value::as_str)
        != Some(control_repository)
        || text(&run, "head_branch") != stable
        || text(&run, "status") != "completed"
        || (text(&run, "conclusion") != "failure" && !has_started_ci)
        || (workflow != ".github/workflows/intake.yml" && event != "repository_dispatch")
        || ![
            ".github/workflows/central-ci-dispatch.yml",
            ".github/workflows/handle-pr-dispatch.yml",
            ".github/workflows/intake.yml",
        ]
        .contains(&workflow)
        || !is_sha(head_sha)
    {
        return Ok(false);
    }
    if workflow == ".github/workflows/intake.yml" {
        let jobs = read(
            reader,
            &format!("repos/{control_repository}/actions/runs/{run_id}/jobs?per_page=100"),
        )?;
        let main_ci = jobs
            .get("jobs")
            .and_then(Value::as_array)
            .and_then(|jobs| {
                jobs.iter()
                    .find(|job| text(job, "name") == "Main CI")
            });
        if main_ci.map(|job| text(job, "conclusion")) != Some("failure") {
            return Ok(false);
        }
    }
    Ok(!is_sha(current_control_head_sha) || head_sha == current_control_head_sha)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
    use base64::Engine;
    use serde_json::json;

    const CONTROL: &str = "fongap-labs/action-worker";

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                CONTROL: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Failure main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Failure next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    fn failure_contract() -> GateContract {
        GateContract {
            trusted_workflows: std::collections::BTreeMap::from([(
                "ci_failure".to_string(),
                vec![".github/workflows/central-ci-dispatch.yml".to_string()],
            )]),
            ..Default::default()
        }
    }

    #[test]
    fn decisions_are_enum_stable() {
        assert_ne!(CiFailureRetryDecision::Retry, CiFailureRetryDecision::Wait);
        assert_ne!(CiFailureRetryDecision::Wait, CiFailureRetryDecision::Stop);
        assert_eq!(PENDING_LEASE_MS, 120_000);
    }

    struct FakeReader(std::collections::BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            self.0.get(path).cloned().ok_or_else(|| crate::github::GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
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

    const TARGET: &str = "fongap-labs/example";
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn pending_status(authority: &StatusAuthority) -> Value {
        let target_url = "https://github.com/fongap-labs/action-worker/actions/runs/42";
        let description = authority
            .sign(
                &CommitStatus {
                    repository: TARGET.to_string(),
                    sha: SHA.to_string(),
                    state: "pending".to_string(),
                    context: "CI Evidence".to_string(),
                    description: "Central CI running".to_string(),
                    target_url: target_url.to_string(),
                },
                "1",
            )
            .unwrap();
        json!({
            "context": "CI Evidence",
            "state": "pending",
            "description": description,
            "target_url": target_url,
            "updated_at": "2026-01-01T00:00:00Z",
            "created_at": "2026-01-01T00:00:00Z"
        })
    }

    #[test]
    fn absent_or_untrusted_failures_are_not_recovered() {
        let authority = authority();
        let policy = branch_policy();
        let reader = FakeReader(std::collections::BTreeMap::new());
        let empty = json!({"statuses": []});
        assert!(!has_stale_ci_evidence_failure(
            &empty,
            &reader,
            "fongap-labs/action-worker",
            TARGET,
            SHA,
            &"d".repeat(40),
            "CI Evidence",
            parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
            &authority
        )
        .unwrap());
        assert!(!has_unresolved_ci_evidence_failure(
            &empty,
            &reader,
            "fongap-labs/action-worker",
            TARGET,
            SHA,
            &"d".repeat(40),
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
        let unsigned = json!({"statuses": [{"context": "CI Evidence", "state": "pending", "target_url": "https://github.com/fongap-labs/action-worker/actions/runs/42"}]});
        assert!(!has_unresolved_ci_evidence_failure(
            &unsigned,
            &reader,
            "fongap-labs/action-worker",
            TARGET,
            SHA,
            &"d".repeat(40),
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
    }

    fn signed_failure_status(authority: &StatusAuthority, description: &str) -> Value {
        signed_failure_status_at(authority, description, 42, "1", "2026-01-01T00:00:00Z")
    }

    fn signed_failure_status_at(
        authority: &StatusAuthority, description: &str, run_id: u64, attempt: &str, timestamp: &str,
    ) -> Value {
        let target_url = format!("https://github.com/{CONTROL}/actions/runs/{run_id}");
        let description = authority
            .sign(
                &CommitStatus {
                    repository: TARGET.to_string(),
                    sha: SHA.to_string(),
                    state: "failure".to_string(),
                    context: "CI Evidence".to_string(),
                    description: description.to_string(),
                    target_url: target_url.to_string(),
                },
                attempt,
            )
            .unwrap();
        json!({
            "context": "CI Evidence",
            "state": "failure",
            "description": description,
            "target_url": target_url,
            "updated_at": timestamp,
            "created_at": timestamp
        })
    }

    fn failed_control_run(control_head_sha: &str) -> Value {
        json!({
            "id": 42,
            "run_attempt": 1,
            "head_sha": control_head_sha,
            "repository": {"full_name": CONTROL},
            "head_branch": "main",
            "path": ".github/workflows/central-ci-dispatch.yml",
            "event": "repository_dispatch",
            "status": "completed",
            "conclusion": "failure"
        })
    }

    fn dated_failure_run(control_sha: &str, run_id: u64) -> Value {
        let mut run = failed_control_run(control_sha);
        run["id"] = json!(run_id);
        run["run_started_at"] = json!("2025-12-31T23:50:00Z");
        run["updated_at"] = json!("2026-01-01T00:01:00Z");
        run
    }

    fn control_comparison(
        old_control_sha: &str,
        current_control_sha: &str,
        status: &str,
    ) -> (String, Value) {
        (
            format!("repos/{CONTROL}/compare/{old_control_sha}...{current_control_sha}"),
            json!({"status": status}),
        )
    }

    #[test]
    fn signed_failures_from_an_older_control_revision_are_revalidated_even_with_retry_markers() {
        let authority = authority();
        let policy = branch_policy();
        let current_control_sha = "e".repeat(40);
        let old_control_sha = "d".repeat(40);
        let run_path = format!("repos/{CONTROL}/actions/runs/42");
        for marker in [
            format!("R0:{}", "a".repeat(62)),
            format!("N:{}", "b".repeat(62)),
        ] {
            let response = json!({"statuses": [signed_failure_status(&authority, &marker)]});
            let reader = FakeReader(std::collections::BTreeMap::from([
                (run_path.clone(), dated_failure_run(&old_control_sha, 42)),
                control_comparison(&old_control_sha, &current_control_sha, "ahead"),
                (format!("repos/{TARGET}/commits/{SHA}/statuses?per_page=100&page=1"), response["statuses"].clone()),
            ]));
            assert!(
                has_stale_ci_evidence_failure(
                    &response,
                    &reader,
                    CONTROL,
                    TARGET,
                    SHA,
                    &current_control_sha,
                    "CI Evidence",
                    parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
                    &authority
                )
                .unwrap()
            );
        }
    }

    #[test]
    fn newer_control_revisions_share_the_same_verified_failure_budget() {
        let authority = authority();
        let policy = branch_policy();
        let contract = failure_contract();
        let now = parse_timestamp("2026-01-01T01:00:00Z").unwrap();
        let current = "e".repeat(40);
        let last_control = "d".repeat(40);
        let marker = format!("N:{}", "b".repeat(62));
        let last = signed_failure_status(&authority, &marker);
        let prior = signed_failure_status_at(&authority, &marker, 41, "1", "2025-12-31T23:59:00Z");
        let earlier = signed_failure_status_at(&authority, &marker, 40, "1", "2025-12-31T23:58:00Z");
        let history_path = format!("repos/{TARGET}/commits/{SHA}/statuses?per_page=100&page=1");
        let response = json!({"statuses": [last.clone()]});
        let evaluate = |history: Value, run40: Value| {
            let reader = FakeReader(std::collections::BTreeMap::from([
                (format!("repos/{CONTROL}/actions/runs/42"), dated_failure_run(&last_control, 42)),
                (format!("repos/{CONTROL}/actions/runs/41"), dated_failure_run(&"c".repeat(40), 41)),
                (format!("repos/{CONTROL}/actions/runs/40"), run40),
                control_comparison(&last_control, &current, "ahead"),
                (history_path.clone(), history),
            ]));
            has_stale_ci_evidence_failure(
                &response, &reader, CONTROL, TARGET, SHA, &current, "CI Evidence",
                now, &contract, &policy, &authority,
            ).unwrap()
        };
        let run40 = dated_failure_run(&"b".repeat(40), 40);
        // One original failure or two distinct failures still permits review of
        // an actual newer control revision. Duplicate statuses do not use a slot.
        assert!(evaluate(json!([last.clone()]), run40.clone()));
        assert!(evaluate(json!([last.clone(), prior.clone(), prior.clone()]), run40.clone()));
        // Three completed, signed attempts for the same root are terminal even
        // though the controller has advanced again.
        assert!(!evaluate(json!([last.clone(), prior.clone(), earlier.clone()]), run40.clone()));
        // A different permanent fingerprint or untrusted duplicate cannot
        // consume a slot in this cause's retry budget.
        let other = signed_failure_status_at(&authority, &format!("N:{}", "a".repeat(62)), 40, "1", "2025-12-31T23:58:00Z");
        assert!(evaluate(json!([last.clone(), prior.clone(), other]), run40.clone()));
        let mut unsigned = earlier.clone();
        unsigned["description"] = json!(marker);
        assert!(evaluate(json!([last.clone(), prior.clone(), unsigned]), run40.clone()));
        // Missing, reordered or truncated history cannot authorize an extra run.
        assert!(!evaluate(json!([prior.clone()]), run40.clone()));
        assert!(!evaluate(json!(vec![last.clone(); 100]), run40.clone()));
        let mut wrong_attempt = run40;
        wrong_attempt["run_attempt"] = json!(0);
        assert!(!evaluate(json!([last, prior, earlier]), wrong_attempt));
    }

    #[test]
    fn transient_retry_budget_counts_same_cause_permanent_failures_and_exact_attempts() {
        let authority = authority();
        let policy = branch_policy();
        let contract = failure_contract();
        let now = parse_timestamp("2026-01-01T01:00:00Z").unwrap();
        let fingerprint = "b".repeat(62);
        let transient = signed_failure_status(&authority, &format!("R0:{fingerprint}"));
        let permanent = format!("N:{fingerprint}");
        let prior = signed_failure_status_at(&authority, &permanent, 41, "1", "2025-12-31T23:59:00Z");
        let older = signed_failure_status_at(&authority, &permanent, 40, "1", "2025-12-31T23:58:00Z");
        let response = json!({"statuses": [transient.clone()]});
        let history_path = format!("repos/{TARGET}/commits/{SHA}/statuses?per_page=100&page=1");
        let old_attempt = dated_failure_run(&"c".repeat(40), 41);
        let mut latest_attempt = old_attempt.clone();
        latest_attempt["run_attempt"] = json!(2);
        latest_attempt["conclusion"] = json!("success");
        let evaluate = |history: Value, original: Value| {
            let reader = FakeReader(std::collections::BTreeMap::from([
                (format!("repos/{CONTROL}/actions/runs/42"), dated_failure_run(&"d".repeat(40), 42)),
                (format!("repos/{CONTROL}/actions/runs/41"), latest_attempt.clone()),
                (format!("repos/{CONTROL}/actions/runs/41/attempts/1"), original),
                (format!("repos/{CONTROL}/actions/runs/40"), dated_failure_run(&"b".repeat(40), 40)),
                (history_path.clone(), history),
            ]));
            decide_ci_failure_retry(
                &response, &reader, CONTROL, TARGET, SHA, "CI Evidence", now,
                &contract, &policy, &authority,
            ).unwrap()
        };
        assert_eq!(evaluate(json!([transient.clone(), prior.clone()]), old_attempt.clone()), CiFailureRetryDecision::Retry);
        assert_eq!(evaluate(json!([transient.clone(), prior.clone(), older]), old_attempt.clone()), CiFailureRetryDecision::Stop);
        let mut wrong = old_attempt;
        wrong["run_attempt"] = json!(2);
        assert_eq!(evaluate(json!([transient, prior]), wrong), CiFailureRetryDecision::Stop);
    }

    #[test]
    fn signed_failure_from_the_current_control_revision_is_not_stale() {
        let authority = authority();
        let policy = branch_policy();
        let current_control_sha = "e".repeat(40);
        let run_path = format!("repos/{CONTROL}/actions/runs/42");
        let reader = FakeReader(std::collections::BTreeMap::from([(
            run_path,
            failed_control_run(&current_control_sha),
        )]));
        let response = json!({
            "statuses": [signed_failure_status(&authority, &format!("N:{}", "b".repeat(62)))]
        });

        assert!(
            !has_stale_ci_evidence_failure(
                &response,
                &reader,
                CONTROL,
                TARGET,
                SHA,
                &current_control_sha,
                "CI Evidence",
                parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
                &authority
            )
            .unwrap()
        );
    }

    #[test]
    fn stale_failure_revalidation_requires_a_signed_marker_and_matching_control_run() {
        let authority = authority();
        let policy = branch_policy();
        let current_control_sha = "e".repeat(40);
        let old_control_sha = "d".repeat(40);
        let run_path = format!("repos/{CONTROL}/actions/runs/42");
        let response = json!({
            "statuses": [signed_failure_status(&authority, &format!("N:{}", "b".repeat(62)))]
        });

        let reader = FakeReader(std::collections::BTreeMap::from([(
            run_path.clone(),
            failed_control_run(&old_control_sha),
        )]));
        let mut unsigned = response.clone();
        unsigned["statuses"][0]["description"] = json!(format!("N:{}", "b".repeat(62)));
        assert!(
            !has_stale_ci_evidence_failure(
                &unsigned,
                &reader,
                CONTROL,
                TARGET,
                SHA,
                &current_control_sha,
                "CI Evidence",
                parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
                &authority
            )
            .unwrap()
        );

        let unmarked = json!({
            "statuses": [signed_failure_status(&authority, "Central CI failed")]
        });
        assert!(
            !has_stale_ci_evidence_failure(
                &unmarked,
                &reader,
                CONTROL,
                TARGET,
                SHA,
                &current_control_sha,
                "CI Evidence",
                parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
                &authority
            )
            .unwrap()
        );

        let mut wrong_workflow = failed_control_run(&old_control_sha);
        wrong_workflow["path"] = json!(".github/workflows/other.yml");
        let wrong_workflow_reader = FakeReader(std::collections::BTreeMap::from([(
            run_path,
            wrong_workflow,
        )]));
        assert!(
            !has_stale_ci_evidence_failure(
                &response,
                &wrong_workflow_reader,
                CONTROL,
                TARGET,
                SHA,
                &current_control_sha,
                "CI Evidence",
                parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
                &authority
            )
            .unwrap()
        );
    }

    #[test]
    fn legacy_marker_migration_needs_the_target_recipe_and_exact_publisher_transition() {
        let comparison = json!({"status": "ahead", "files": [
            {"filename": "rust-engine/src/main.rs", "status": "modified",
             "patch": "- let marker = ci_failure_fingerprint(\n+ let marker = ci_failure_marker("},
            {"filename": "tests/packs/example/conftest.py", "status": "modified"}
        ]});
        assert!(legacy_marker_recipe_changed(&comparison, TARGET));
        assert!(!legacy_marker_recipe_changed(&comparison, "fongap-labs/other"));
        for path in ["docs/guide.md", "tests/packs/other/conftest.py", "tests/packs/example/README.md"] {
            let mut unrelated = comparison.clone();
            unrelated["files"][1]["filename"] = json!(path);
            assert!(!legacy_marker_recipe_changed(&unrelated, TARGET));
        }
        let mut incomplete = comparison.clone();
        incomplete["files"] = json!(vec![json!({"filename": "tests/packs/example/pack.json", "status": "modified"}); 300]);
        assert!(!legacy_marker_recipe_changed(&incomplete, TARGET));
        let mut no_transition = comparison.clone();
        no_transition["files"][0]["patch"] = json!("+ let marker = ci_failure_marker(");
        assert!(!legacy_marker_recipe_changed(&no_transition, TARGET));
        let mut behind = comparison.clone();
        behind["status"] = json!("behind");
        assert!(!legacy_marker_recipe_changed(&behind, TARGET));
    }

    #[test]
    fn legacy_marker_migration_is_tied_to_the_exact_signed_attempt_and_one_new_revision() {
        let authority = authority();
        let policy = branch_policy();
        let old = "d".repeat(40);
        let current = "e".repeat(40);
        let run_path = format!("repos/{CONTROL}/actions/runs/42");
        let jobs_path = format!("{run_path}/attempts/1/jobs?per_page=100");
        let mut run = failed_control_run(&old);
        run["run_started_at"] = json!("2025-12-31T23:59:00Z");
        run["updated_at"] = json!("2026-01-01T00:01:00Z");
        let compare_path = format!("repos/{CONTROL}/compare/{old}...{current}");
        let comparison = json!({"status": "ahead", "files": [
            {"filename": "rust-engine/src/main.rs", "status": "modified",
             "patch": "- let marker = ci_failure_fingerprint(\n+ let marker = ci_failure_marker("},
            {"filename": "tests/packs/example/pack.json", "status": "modified"}
        ]});
        let jobs = json!({"total_count": 1, "jobs": [{"id": 71, "name": "Publish Central CI", "run_id": 42,
            "run_attempt": 1, "status": "completed", "conclusion": "failure", "steps": [
                {"name": "Classify failed CI evidence", "status": "completed", "conclusion": "success"},
                {"name": "Publish target status", "status": "completed", "conclusion": "failure"}
            ]}]});
        let response = json!({"statuses": [signed_failure_status(&authority, "Central CI failed")]});
        let evaluate = |response: &Value, run: Value, jobs: Value| {
            let reader = FakeReader(std::collections::BTreeMap::from([
                (run_path.clone(), run), (compare_path.clone(), comparison.clone()), (jobs_path.clone(), jobs)
            ]));
            has_stale_ci_evidence_failure(response, &reader, CONTROL, TARGET, SHA, &current,
                "CI Evidence", parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority).unwrap()
        };
        assert!(evaluate(&response, run.clone(), jobs.clone()));
        let mut current_run = run.clone();
        current_run["head_sha"] = json!(current);
        assert!(!evaluate(&response, current_run, jobs.clone()));
        let mut wrong_attempt = jobs.clone();
        wrong_attempt["jobs"][0]["run_attempt"] = json!(2);
        assert!(!evaluate(&response, run.clone(), wrong_attempt));
        let mut missing_classification = jobs.clone();
        missing_classification["jobs"][0]["steps"][0]["conclusion"] = json!("skipped");
        assert!(!evaluate(&response, run.clone(), missing_classification));
        let mut different_time = run.clone();
        different_time["run_started_at"] = json!("2026-01-02T00:00:00Z");
        different_time["updated_at"] = json!("2026-01-02T00:01:00Z");
        assert!(!evaluate(&response, different_time, jobs.clone()));
        let mut unsigned = response.clone();
        unsigned["statuses"][0]["description"] = json!("Central CI failed");
        assert!(!evaluate(&unsigned, run.clone(), jobs.clone()));
        let mut pending = response.clone();
        pending["statuses"][0] = pending_status(&authority);
        assert!(!evaluate(&pending, run, jobs));
    }

    #[test]
    fn reviewed_delta_cleanup_only_retries_the_exact_old_signed_failure() {
        let authority = authority();
        let policy = branch_policy();
        let target = "fongap-labs/delta";
        let sha = "3427917bbf96b976126e2d68d2955dfd183a0f7b";
        let current = "6e590e8ee88dae10b96d65240efdd56ce7403392";
        let old = "1ef93cac1df3dd350acef7bac899645cf53e6bf3";
        let url = "https://github.com/fongap-labs/action-worker/actions/runs/51941648645";
        let context = "main CI Evidence";
        let signed = |target: &str, sha: &str, url: &str| {
            let description = authority.sign(&CommitStatus {
                repository: target.to_string(),
                sha: sha.to_string(),
                state: "failure".to_string(),
                context: context.to_string(),
                description: "Central CI failed".to_string(),
                target_url: url.to_string(),
            }, "2").unwrap();
            json!({"statuses": [{"context": context, "state": "failure",
                "description": description, "target_url": url,
                "created_at": "2026-12-26T12:01:00Z", "updated_at": "2026-12-26T12:01:00Z"}]})
        };
        let run_path = format!("repos/{CONTROL}/actions/runs/51941648645");
        let mut run = failed_control_run(old);
        run["id"] = json!(51941648645_u64);
        run["run_attempt"] = json!(2);
        let reader = FakeReader(std::collections::BTreeMap::from([
            (run_path.clone(), run.clone()),
            control_comparison(old, current, "ahead"),
        ]));
        assert!(has_stale_ci_evidence_failure(
            &signed(target, sha, url), &reader, CONTROL, target, sha, current,
            context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
        ).unwrap());
        for (other_target, other_sha, other_url) in [
            (TARGET, sha, url),
            (target, SHA, url),
            (target, sha, "https://github.com/fongap-labs/action-worker/actions/runs/51941648646"),
        ] {
            assert!(!has_stale_ci_evidence_failure(
                &signed(other_target, other_sha, other_url), &reader, CONTROL,
                other_target, other_sha, current, context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
            ).unwrap());
        }
        run["status"] = json!("in_progress");
        let active = FakeReader(std::collections::BTreeMap::from([(run_path, run)]));
        assert!(!has_stale_ci_evidence_failure(
            &signed(target, sha, url), &active, CONTROL, target, sha, current,
            context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
        ).unwrap());
    }

    #[test]
    fn reviewed_delta_mirror_only_retries_the_exact_old_signed_failure() {
        let authority = authority();
        let policy = branch_policy();
        let target = "fongap-labs/delta";
        let sha = "afa84e4d9b5c011165b4536a1de2a54e4217c19d";
        let current = "5408b0904b08f58fd83903c05a98f9398236c37a";
        let old = "c5fcef3e0ef849c038da584354da4fcbfdabe6ea";
        let url = "https://github.com/fongap-labs/action-worker/actions/runs/52035574145";
        let context = "main CI Evidence";
        let signed = |target: &str, sha: &str, url: &str| {
            let description = authority.sign(&CommitStatus {
                repository: target.to_string(),
                sha: sha.to_string(),
                state: "failure".to_string(),
                context: context.to_string(),
                description: "Central CI failed".to_string(),
                target_url: url.to_string(),
            }, "1").unwrap();
            json!({"statuses": [{"context": context, "state": "failure",
                "description": description, "target_url": url,
                "created_at": "2026-12-26T12:01:00Z", "updated_at": "2026-12-26T12:01:00Z"}]})
        };
        let run_path = format!("repos/{CONTROL}/actions/runs/52035574145");
        let mut run = failed_control_run(old);
        run["id"] = json!(52035574145_u64);
        run["run_attempt"] = json!(1);
        let reader = FakeReader(std::collections::BTreeMap::from([
            (run_path.clone(), run.clone()),
            control_comparison(old, current, "ahead"),
        ]));
        assert!(has_stale_ci_evidence_failure(
            &signed(target, sha, url), &reader, CONTROL, target, sha, current,
            context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
        ).unwrap());
        for (other_target, other_sha, other_url) in [
            (TARGET, sha, url),
            (target, SHA, url),
            (target, sha, "https://github.com/fongap-labs/action-worker/actions/runs/52035574146"),
        ] {
            assert!(!has_stale_ci_evidence_failure(
                &signed(other_target, other_sha, other_url), &reader, CONTROL,
                other_target, other_sha, current, context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
            ).unwrap());
        }
        let mut different_control = run.clone();
        different_control["head_sha"] = json!("a".repeat(40));
        let wrong_control = FakeReader(std::collections::BTreeMap::from([
            (run_path.clone(), different_control),
        ]));
        assert!(!has_stale_ci_evidence_failure(
            &signed(target, sha, url), &wrong_control, CONTROL, target, sha, current,
            context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
        ).unwrap());
        run["status"] = json!("in_progress");
        let active = FakeReader(std::collections::BTreeMap::from([(run_path, run)]));
        assert!(!has_stale_ci_evidence_failure(
            &signed(target, sha, url), &active, CONTROL, target, sha, current,
            context, parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy, &authority
        ).unwrap());
    }

    #[test]
    fn an_active_control_run_or_short_lease_holds_the_reservation() {
        let authority = authority();
        let status = pending_status(&authority);
        let response = json!({"statuses": [status]});
        let policy = branch_policy();
        let run_path = "repos/fongap-labs/action-worker/actions/runs/42";
        let reader = FakeReader(std::collections::BTreeMap::from([(
            run_path.to_string(),
            json!({
                "repository": {"full_name": "fongap-labs/action-worker"},
                "head_branch": "main",
                "path": ".github/workflows/central-ci-dispatch.yml",
                "status": "in_progress"
            }),
        )]));
        assert!(has_active_ci_evidence_reservation(
            &response,
            &reader,
            "fongap-labs/action-worker",
            TARGET,
            SHA,
            0,
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
        let empty = FakeReader(std::collections::BTreeMap::from([(
            run_path.to_string(),
            json!({}),
        )]));
        assert!(has_active_ci_evidence_reservation(
            &response,
            &empty,
            "fongap-labs/action-worker",
            TARGET,
            SHA,
            parse_timestamp("2026-01-01T00:00:30Z").unwrap(),
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
        assert!(!has_active_ci_evidence_reservation(
            &response,
            &empty,
            "fongap-labs/action-worker",
            TARGET,
            SHA,
            parse_timestamp("2026-01-01T01:00:00Z").unwrap(),
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
    }

    #[test]
    fn stale_failure_revalidation_requires_the_failed_control_commit_to_be_an_ancestor() {
        let authority = authority();
        let policy = branch_policy();
        let current_control_sha = "e".repeat(40);
        let old_control_sha = "d".repeat(40);
        let run_path = format!("repos/{CONTROL}/actions/runs/42");
        let response = json!({
            "statuses": [signed_failure_status(&authority, &format!("N:{}", "b".repeat(62)))]
        });

        for relation in ["behind", "diverged"] {
            let reader = FakeReader(std::collections::BTreeMap::from([
                (run_path.clone(), failed_control_run(&old_control_sha)),
                control_comparison(&old_control_sha, &current_control_sha, relation),
            ]));
            assert!(
                !has_stale_ci_evidence_failure(
                    &response,
                    &reader,
                    CONTROL,
                    TARGET,
                    SHA,
                    &current_control_sha,
                    "CI Evidence",
                    parse_timestamp("2026-01-01T01:00:00Z").unwrap(), &failure_contract(), &policy,
                    &authority
                )
                .unwrap()
            );
        }
    }
}
