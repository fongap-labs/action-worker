//! Whether a main-ref Central CI request should run.

use serde_json::Value;

use crate::ci_evidence::{
    has_verified_ci_evidence, latest_ci_status, trusted_control_run_id, GateContract,
    NoTrace, VerifiedCiEvidenceOptions,
};
use crate::failure_budget::{
    decide_ci_failure_retry, has_active_ci_evidence_reservation, has_stale_ci_evidence_failure,
    has_unresolved_ci_evidence_failure, CiFailureRetryDecision,
};
use crate::github::GithubRead;
use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};
use crate::status::StatusAuthority;

const INTAKE_QUEUED_DESCRIPTION: &str = "Central CI queued by central intake";
const PENDING_INTAKE_STATES: [&str; 5] = ["queued", "in_progress", "pending", "waiting", "requested"];

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn read(reader: &dyn GithubRead, path: &str) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| PolicyError::new(error.message, 65))
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn control_run_matches_head(
    reader: &dyn GithubRead,
    control_repository: &str,
    run_head_sha: &str,
    control_head_sha: &str,
) -> PolicyResult<bool> {
    if !is_sha(run_head_sha) || !is_sha(control_head_sha) {
        return Ok(false);
    }
    if run_head_sha == control_head_sha {
        return Ok(true);
    }
    let path = format!(
        "repos/{control_repository}/compare/{run_head_sha}...{control_head_sha}"
    );
    match reader.get(&path) {
        Ok(comparison) => Ok(matches!(text(&comparison, "status"), "ahead" | "identical")),
        Err(error) if error.is_missing() => Ok(false),
        Err(error) => Err(PolicyError::new(error.message, 65)),
    }
}

fn pending_intake_status(
    response: &Value,
    control_repository: &str,
    control_head_sha: &str,
    target_repository: &str,
    target_sha: &str,
    ci_context: &str,
    authority: &StatusAuthority,
) -> Option<(Value, u64)> {
    let latest = latest_ci_status(response, ci_context)?;
    if text(&latest, "state") != "pending"
        || StatusAuthority::original_status_description(&latest) != INTAKE_QUEUED_DESCRIPTION
        || !is_sha(control_head_sha)
        || !authority.validate(
            &latest,
            &crate::status::Subject {
                repository: target_repository.to_string(),
                sha: target_sha.to_string(),
                context: ci_context.to_string(),
            },
            None,
        )
    {
        return None;
    }
    let run_id = trusted_control_run_id(text(&latest, "target_url"), control_repository)?;
    Some((latest, run_id))
}

#[allow(clippy::too_many_arguments)]
pub fn is_trusted_intake_ci_handoff(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    control_head_sha: &str,
    ci_context: &str,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<bool> {
    let Some((_, run_id)) = pending_intake_status(
        response,
        control_repository,
        control_head_sha,
        target_repository,
        target_sha,
        ci_context,
        authority,
    ) else {
        return Ok(false);
    };
    let Some(run_id) = trusted_control_run_id(
        &format!("https://github.com/{control_repository}/actions/runs/{run_id}"),
        control_repository,
    ) else {
        return Ok(false);
    };
    let run = read(
        reader,
        &format!("repos/{control_repository}/actions/runs/{run_id}"),
    )?;
    let control_default = parse_branch_policy(branch_policy)?
        .default_branch(control_repository)
        .unwrap_or_default()
        .to_string();
    if !run.is_object()
        || run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(control_repository)
        || text(&run, "path") != ".github/workflows/intake.yml"
        || text(&run, "head_branch") != control_default
        || text(&run, "status") != "completed"
        || text(&run, "conclusion") != "success"
        || !control_run_matches_head(
            reader,
            control_repository,
            text(&run, "head_sha"),
            control_head_sha,
        )?
    {
        return Ok(false);
    }
    let jobs = read(
        reader,
        &format!("repos/{control_repository}/actions/runs/{run_id}/jobs?per_page=100"),
    )?;
    let main_ci: Vec<&Value> = jobs
        .get("jobs")
        .and_then(Value::as_array)
        .map(|jobs| {
            jobs.iter()
                .filter(|job| text(job, "name") == "Main CI")
                .collect()
        })
        .unwrap_or_default();
    Ok(main_ci.len() == 1 && text(main_ci[0], "conclusion") == "success")
}

#[allow(clippy::too_many_arguments)]
pub fn wait_for_signed_intake_completion(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    control_head_sha: &str,
    ci_context: &str,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
    max_checks: u32,
) -> PolicyResult<bool> {
    let Some((_, run_id)) = pending_intake_status(
        response,
        control_repository,
        control_head_sha,
        target_repository,
        target_sha,
        ci_context,
        authority,
    ) else {
        return Ok(false);
    };
    let control_default = parse_branch_policy(branch_policy)?
        .default_branch(control_repository)
        .unwrap_or_default()
        .to_string();
    let mut head_matches = None;
    for check in 0..max_checks {
        let run = read(
            reader,
            &format!("repos/{control_repository}/actions/runs/{run_id}"),
        )?;
        if !run.is_object()
            || run
                .get("repository")
                .and_then(|repository| repository.get("full_name"))
                .and_then(Value::as_str)
                != Some(control_repository)
            || text(&run, "path") != ".github/workflows/intake.yml"
            || text(&run, "head_branch") != control_default
        {
            return Ok(false);
        }
        let matches = match head_matches {
            Some(value) => value,
            None => {
                let value = control_run_matches_head(
                    reader,
                    control_repository,
                    text(&run, "head_sha"),
                    control_head_sha,
                )?;
                head_matches = Some(value);
                value
            }
        };
        if !matches {
            return Ok(false);
        }
        let status = text(&run, "status");
        if status == "completed" {
            return Ok(true);
        }
        if !PENDING_INTAKE_STATES.contains(&status) || check + 1 == max_checks {
            return Ok(false);
        }
        wait(5_000);
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
pub fn should_run_ref_ci(
    response: &Value,
    reader: &dyn GithubRead,
    control_repository: &str,
    target_repository: &str,
    target_branch: &str,
    target_sha: &str,
    control_head_sha: &str,
    now_ms: i64,
    is_dispatched_main_ref: bool,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<bool> {
    let ci_context = contract
        .context(target_repository, &target_branch, "ci_evidence")
        .unwrap_or("")
        .to_string();
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = VerifiedCiEvidenceOptions {
        control_repository,
        target_repository,
        target_sha,
        expected_branch: Some(target_branch),
        workflow_paths: &workflow_paths,
        run_attempts: 1,
        retry_delay_ms: 0,
        trace: &NoTrace,
        ..Default::default()
    };
    if has_verified_ci_evidence(
        reader,
        response,
        &options,
        contract,
        branch_policy,
        authority,
        &mut |_| {},
    )? {
        return Ok(false);
    }
    let intake_handoff = is_dispatched_main_ref
        && is_trusted_intake_ci_handoff(
            response,
            reader,
            control_repository,
            target_repository,
            target_sha,
            control_head_sha,
            &ci_context,
            branch_policy,
            authority,
        )?;
    if !intake_handoff
        && has_active_ci_evidence_reservation(
            response,
            reader,
            control_repository,
            target_repository,
            target_sha,
            now_ms,
            &ci_context,
            branch_policy,
            authority,
        )?
    {
        return Ok(false);
    }
    if has_unresolved_ci_evidence_failure(
        response,
        reader,
        control_repository,
        target_repository,
        target_sha,
        control_head_sha,
        &ci_context,
        branch_policy,
        authority,
    )? {
        return Ok(false);
    }
    if has_stale_ci_evidence_failure(
        response,
        reader,
        control_repository,
        target_repository,
        target_sha,
        control_head_sha,
        &ci_context,
        now_ms,
        contract,
        branch_policy,
        authority,
    )? {
        return Ok(true);
    }
    let latest = latest_ci_status(response, &ci_context).unwrap_or(Value::Null);
    let state = text(&latest, "state");
    if (state == "failure" || state == "error")
        && authority.validate(
            &latest,
            &crate::status::Subject {
                repository: target_repository.to_string(),
                sha: target_sha.to_string(),
                context: ci_context.clone(),
            },
            None,
        )
    {
        return Ok(state == "failure"
            && decide_ci_failure_retry(
                response,
                reader,
                control_repository,
                target_repository,
                target_sha,
                &ci_context,
                now_ms,
                contract,
                branch_policy,
                authority,
            )? == CiFailureRetryDecision::Retry);
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::parse_timestamp;

    #[test]
    fn an_active_signed_lease_suppresses_duplicate_ci() {
        use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
        use base64::Engine;
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &serde_json::json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        let authority = StatusAuthority::new(
            Migration::from_policy(&serde_json::json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            keyring,
        );
        let target = "fongap-labs/example";
        let sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let target_url = "https://github.com/fongap-labs/action-worker/actions/runs/42";
        let description = authority
            .sign(
                &CommitStatus {
                    repository: target.to_string(),
                    sha: sha.to_string(),
                    state: "pending".to_string(),
                    context: "CI Evidence".to_string(),
                    description: "Central CI running".to_string(),
                    target_url: target_url.to_string(),
                },
                "1",
            )
            .unwrap();
        let response = serde_json::json!({"statuses": [{
            "context": "CI Evidence",
            "state": "pending",
            "description": description,
            "target_url": target_url,
            "updated_at": "2026-01-01T00:00:00Z",
            "created_at": "2026-01-01T00:00:00Z"
        }]});
        struct ActiveReader;
        impl GithubRead for ActiveReader {
            fn get(&self, _path: &str) -> Result<Value, crate::github::GithubError> {
                Ok(serde_json::json!({
                    "repository": {"full_name": "fongap-labs/action-worker"},
                    "head_branch": "main",
                    "path": ".github/workflows/central-ci-dispatch.yml",
                    "status": "in_progress"
                }))
            }
        }
        let policy = fixture_policy();
        let contract = fixture_contract();
        assert!(!should_run_ref_ci(
            &response,
            &ActiveReader,
            "fongap-labs/action-worker",
            target,
            "main",
            sha,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            0,
            false,
            &contract,
            &policy,
            &authority
        )
        .unwrap());
    }

    #[test]
    fn a_verified_success_is_reused_but_an_unrelated_run_is_not() {
        use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
        use base64::Engine;
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &serde_json::json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        let authority = StatusAuthority::new(
            Migration::from_policy(&serde_json::json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            keyring,
        );
        let target = "fongap-labs/delta";
        let sha = "a".repeat(40);
        let controller = "b".repeat(40);
        let now = "2026-01-01T00:00:00Z";
        let target_url = "https://github.com/fongap-labs/action-worker/actions/runs/1234";
        let description = authority
            .sign(
                &CommitStatus {
                    repository: target.to_string(),
                    sha: sha.clone(),
                    state: "success".to_string(),
                    context: "CI Evidence".to_string(),
                    description: "Central CI passed".to_string(),
                    target_url: target_url.to_string(),
                },
                "1",
            )
            .unwrap();
        let response = serde_json::json!({"statuses": [{
            "context": "CI Evidence",
            "state": "success",
            "description": description,
            "target_url": target_url,
            "created_at": now,
            "updated_at": now
        }]});
        struct RunReader(&'static str, &'static str);
        impl GithubRead for RunReader {
            fn get(&self, _path: &str) -> Result<Value, crate::github::GithubError> {
                Ok(serde_json::json!({
                    "id": 1234,
                    "run_attempt": 1,
                    "repository": {"full_name": "fongap-labs/action-worker"},
                    "path": self.0,
                    "event": "repository_dispatch",
                    "head_branch": "main",
                    "head_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    "status": "completed",
                    "conclusion": "success",
                    "run_started_at": self.1,
                    "updated_at": self.1
                }))
            }
        }
        let policy = fixture_policy();
        let contract = fixture_contract();
        let decide = |path: &'static str| {
            should_run_ref_ci(
                &response,
                &RunReader(path, now),
                "fongap-labs/action-worker",
                target,
                "main",
                &sha,
                &controller,
                0,
                false,
                &contract,
                &policy,
                &authority,
            )
            .unwrap()
        };
        assert!(!decide(".github/workflows/central-ci-dispatch.yml"));
        assert!(decide(".github/workflows/handle-task-dispatch.yml"));
    }

    #[test]
    fn evidence_reuse_reads_the_requested_branch_context() {
        use crate::status::CommitStatus;
        let authority = fixture_authority();
        let policy = fixture_policy();
        let contract = fixture_contract();
        let target = "fongap-labs/delta";
        let sha = "a".repeat(40);
        let controller = "b".repeat(40);
        let now = "2026-01-01T00:00:00Z";
        let target_url = "https://github.com/fongap-labs/action-worker/actions/runs/1234";
        let signed = |context: &str| {
            let description = authority
                .sign(
                    &CommitStatus {
                        repository: target.to_string(),
                        sha: sha.clone(),
                        state: "success".to_string(),
                        context: context.to_string(),
                        description: "Central CI passed".to_string(),
                        target_url: target_url.to_string(),
                    },
                    "1",
                )
                .unwrap();
            serde_json::json!({"statuses": [{
                "context": context,
                "state": "success",
                "description": description,
                "target_url": target_url,
                "created_at": now,
                "updated_at": now
            }]})
        };
        struct RunReader(&'static str);
        impl GithubRead for RunReader {
            fn get(&self, _path: &str) -> Result<Value, crate::github::GithubError> {
                Ok(serde_json::json!({
                    "id": 1234,
                    "run_attempt": 1,
                    "repository": {"full_name": "fongap-labs/action-worker"},
                    "path": ".github/workflows/central-ci-dispatch.yml",
                    "event": "repository_dispatch",
                    "head_branch": "main",
                    "head_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    "status": "completed",
                    "conclusion": "success",
                    "run_started_at": self.0,
                    "updated_at": self.0
                }))
            }
        }
        let decide = |response: &Value, branch: &str| {
            should_run_ref_ci(
                response,
                &RunReader(now),
                "fongap-labs/action-worker",
                target,
                branch,
                &sha,
                &controller,
                0,
                false,
                &contract,
                &policy,
                &authority,
            )
            .unwrap()
        };
        assert!(
            decide(&signed("CI Evidence"), "next"),
            "main evidence must not satisfy next"
        );
        assert!(
            !decide(&signed("Next CI Evidence"), "next"),
            "next evidence is reused for next"
        );
        assert!(
            !decide(&signed("CI Evidence"), "main"),
            "main evidence is reused for main"
        );
    }

    fn fixture_authority() -> StatusAuthority {
        use crate::status::{parse_status_signing_keys, Migration};
        use base64::Engine;
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &serde_json::json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        StatusAuthority::new(
            Migration::from_policy(&serde_json::json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            keyring,
        )
    }

    fn fixture_signed(authority: &StatusAuthority, state: &str, description: &str, updated_at: &str) -> Value {
        fixture_signed_context(authority, "CI Evidence", state, description, updated_at)
    }

    fn fixture_signed_context(
        authority: &StatusAuthority,
        context: &str,
        state: &str,
        description: &str,
        updated_at: &str,
    ) -> Value {
        use crate::status::CommitStatus;
        let target_url = "https://github.com/fongap-labs/action-worker/actions/runs/1234";
        let signed = authority
            .sign(
                &CommitStatus {
                    repository: "fongap-labs/delta".to_string(),
                    sha: "a".repeat(40),
                    state: state.to_string(),
                    context: context.to_string(),
                    description: description.to_string(),
                    target_url: target_url.to_string(),
                },
                "1",
            )
            .unwrap();
        serde_json::json!({
            "context": context,
            "state": state,
            "description": signed,
            "target_url": target_url,
            "created_at": "2026-01-01T00:00:00Z",
            "updated_at": updated_at
        })
    }

    fn fixture_contexts() -> std::collections::BTreeMap<
        String,
        std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
    > {
        let mut contexts = std::collections::BTreeMap::new();
        for repository in [
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            "fongap-labs/example",
        ] {
            let mut branches = std::collections::BTreeMap::new();
            for (branch, ci, pull, merge) in [
                ("main", "CI Evidence", "PR Governance", "validate-merge"),
                (
                    "next",
                    "Next CI Evidence",
                    "Next PR Governance",
                    "validate-merge-next",
                ),
            ] {
                branches.insert(
                    branch.to_string(),
                    [
                        ("ci_evidence", ci),
                        ("pr_governance", pull),
                        ("merge_validation", merge),
                    ]
                    .into_iter()
                    .map(|(key, value)| (key.to_string(), value.to_string()))
                    .collect(),
                );
            }
            contexts.insert(repository.to_string(), branches);
        }
        contexts
    }

    fn fixture_contract() -> GateContract {
        GateContract {
            contexts: fixture_contexts(),
            trusted_workflows: std::collections::BTreeMap::from([
                ("ci_evidence".to_string(), vec![".github/workflows/central-ci-dispatch.yml".to_string()]),
                ("ci_failure".to_string(), vec![".github/workflows/central-ci-dispatch.yml".to_string()]),
            ]),
        }
    }

    fn fixture_policy() -> Value {
        serde_json::json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/action-worker": {
                    "release_key": "action-worker",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect Stable Branch", "template": "protected-branch"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect Beta Branch", "template": "protected-branch"}}
                    }
                },
                "fongap-labs/delta": {
                    "release_key": "delta",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "delta", "channels": ["stable", "beta"], "ruleset": {"name": "Protect main Branch", "template": "protected-branch"}},
                        "next": {"line_id": "next", "release_id": "delta-next", "channels": ["beta"], "ruleset": {"name": "Protect next Branch", "template": "protected-branch"}}
                    }
                },
                "fongap-labs/example": {
                    "release_key": "example",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect Stable Branch", "template": "protected-branch"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect Beta Branch", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    struct Fixed(Value);

    impl GithubRead for Fixed {
        fn get(&self, _path: &str) -> Result<Value, crate::github::GithubError> {
            Ok(self.0.clone())
        }
    }

    struct RecoveryReader {
        run: Value,
        old_sha: String,
        current_sha: String,
        failure_history: Value,
    }

    impl GithubRead for RecoveryReader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            if path
                == format!(
                    "repos/fongap-labs/action-worker/compare/{}...{}",
                    self.old_sha, self.current_sha
                )
            {
                Ok(serde_json::json!({"status": "ahead"}))
            } else if path.ends_with("/statuses?per_page=100&page=1") {
                Ok(self.failure_history.clone())
            } else {
                Ok(self.run.clone())
            }
        }
    }

    fn control_run(overrides: Value) -> Value {
        let mut run = serde_json::json!({
            "id": 1234,
            "run_attempt": 1,
            "repository": {"full_name": "fongap-labs/action-worker"},
            "path": ".github/workflows/central-ci-dispatch.yml",
            "event": "repository_dispatch",
            "head_branch": "main",
            "head_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "status": "completed",
            "conclusion": "failure",
            "run_started_at": "2026-01-01T00:00:00Z",
            "updated_at": "2026-01-01T00:00:00Z"
        });
        if let (Some(target), Some(extra)) = (run.as_object_mut(), overrides.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        run
    }

    #[test]
    fn old_control_revisions_and_cancelled_leases_can_be_recovered() {
        let authority = fixture_authority();
        let contract = fixture_contract();
        let policy = fixture_policy();
        let controller = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let old_sha = "cccccccccccccccccccccccccccccccccccccccc";
        let old = control_run(serde_json::json!({"head_sha": old_sha}));
        let failure = serde_json::json!({
            "statuses": [fixture_signed(
                &authority,
                "failure",
                &format!("N:{}", "b".repeat(62)),
                "2026-01-01T00:00:00Z"
            )]
        });
        let reader = RecoveryReader {
            run: old,
            old_sha: old_sha.to_string(),
            current_sha: controller.to_string(),
            failure_history: failure["statuses"].clone(),
        };
        assert!(
            should_run_ref_ci(
                &failure,
                &reader,
                "fongap-labs/action-worker",
                "fongap-labs/delta",
                "main",
                &"a".repeat(40),
                controller,
                parse_timestamp("2026-01-01T00:10:00Z").unwrap(),
                false,
                &contract,
                &policy,
                &authority
            )
            .unwrap()
        );
        let cancelled = control_run(serde_json::json!({"conclusion": "cancelled"}));
        let expired = serde_json::json!({"statuses": [fixture_signed(&authority, "pending", "Central CI failed", "2026-01-01T00:00:00Z")]});
        assert!(should_run_ref_ci(
            &expired, &Fixed(cancelled), "fongap-labs/action-worker", "fongap-labs/delta", "main", &"a".repeat(40),
            controller, parse_timestamp("2026-01-01T00:10:00Z").unwrap(), false, &contract, &policy, &authority
        ).unwrap());
    }

    #[test]
    fn intake_wait_accepts_a_matching_signed_handoff_after_pending_polls() {
        use std::cell::RefCell;
        let authority = fixture_authority();
        let policy = fixture_policy();
        let status = serde_json::json!({"statuses": [fixture_signed(&authority, "pending", "Central CI queued by central intake", "2026-01-01T00:00:00Z")]});
        struct Sequence {
            responses: RefCell<Vec<Value>>,
            attempts: RefCell<u32>,
        }
        impl GithubRead for Sequence {
            fn get(&self, _path: &str) -> Result<Value, crate::github::GithubError> {
                let mut attempts = self.attempts.borrow_mut();
                *attempts += 1;
                let run = self.responses.borrow()[(*attempts as usize - 1).min(self.responses.borrow().len() - 1)].clone();
                Ok(run)
            }
        }
        let reader = Sequence {
            responses: RefCell::new(vec![
                control_run(serde_json::json!({"path": ".github/workflows/intake.yml", "status": "in_progress", "conclusion": null})),
                control_run(serde_json::json!({"path": ".github/workflows/intake.yml", "status": "in_progress", "conclusion": null})),
                control_run(serde_json::json!({"path": ".github/workflows/intake.yml", "status": "completed", "conclusion": "success"})),
            ]),
            attempts: RefCell::new(0),
        };
        let mut delays = 0;
        assert!(wait_for_signed_intake_completion(
            &status, &reader, "fongap-labs/action-worker", "fongap-labs/delta", &"a".repeat(40),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "CI Evidence", &policy, &authority, &mut |_| { delays += 1; }, 4
        ).unwrap());
        assert_eq!(*reader.attempts.borrow(), 3);
        assert_eq!(delays, 2);

        let wrong = Fixed(control_run(
            serde_json::json!({"path": ".github/workflows/handle-task-dispatch.yml"}),
        ));
        assert!(!wait_for_signed_intake_completion(
            &status, &wrong, "fongap-labs/action-worker", "fongap-labs/delta", &"a".repeat(40),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "CI Evidence", &policy, &authority, &mut |_| {}, 2
        ).unwrap());
        let mismatched = serde_json::json!({"statuses": [fixture_signed(&authority, "pending", "Central CI running; awaiting test verdict", "2026-01-01T00:00:00Z")]});
        assert!(!wait_for_signed_intake_completion(
            &mismatched, &wrong, "fongap-labs/action-worker", "fongap-labs/delta", &"a".repeat(40),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "CI Evidence", &policy, &authority, &mut |_| {}, 2
        ).unwrap());
        let unfinished = Fixed(control_run(
            serde_json::json!({"path": ".github/workflows/intake.yml", "status": "in_progress", "conclusion": null}),
        ));
        assert!(!wait_for_signed_intake_completion(
            &status, &unfinished, "fongap-labs/action-worker", "fongap-labs/delta", &"a".repeat(40),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "CI Evidence", &policy, &authority, &mut |_| {}, 2
        ).unwrap());
    }

    struct IntakeHandoffReader {
        old_sha: String,
        current_sha: String,
        comparison: &'static str,
    }

    impl GithubRead for IntakeHandoffReader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            let run_path = "repos/fongap-labs/action-worker/actions/runs/1234";
            if path == run_path {
                return Ok(serde_json::json!({
                    "id": 1234,
                    "run_attempt": 1,
                    "repository": {"full_name": "fongap-labs/action-worker"},
                    "path": ".github/workflows/intake.yml",
                    "event": "repository_dispatch",
                    "head_branch": "main",
                    "head_sha": self.old_sha,
                    "status": "completed",
                    "conclusion": "success",
                    "run_started_at": "2026-01-01T00:00:00Z",
                    "updated_at": "2026-01-01T00:00:00Z"
                }));
            }
            if path == format!("{run_path}/jobs?per_page=100") {
                return Ok(serde_json::json!({
                    "jobs": [{"name": "Main CI", "conclusion": "success"}]
                }));
            }
            if path
                == format!(
                    "repos/fongap-labs/action-worker/compare/{}...{}",
                    self.old_sha, self.current_sha
                )
            {
                return Ok(serde_json::json!({"status": self.comparison}));
            }
            Err(crate::github::GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    #[test]
    fn signed_intake_resumes_only_in_the_requested_branch_context() {
        let authority = fixture_authority();
        let policy = fixture_policy();
        let contract = fixture_contract();
        let repo = "fongap-labs/delta";
        let control = "fongap-labs/action-worker";
        let sha = "a".repeat(40);
        let reader = IntakeHandoffReader {
            old_sha: "c".repeat(40),
            current_sha: "b".repeat(40),
            comparison: "ahead",
        };
        let context = contract.context(repo, "next", "ci_evidence").unwrap();
        let status = serde_json::json!({"statuses": [fixture_signed_context(
            &authority, context, "pending", INTAKE_QUEUED_DESCRIPTION, "2026-01-01T00:00:00Z"
        )]});
        let head = &reader.current_sha;
        assert!(wait_for_signed_intake_completion(
            &status, &reader, control, repo, &sha, head, context, &policy, &authority, &mut |_| {}, 2
        ).unwrap());
        assert!(!is_trusted_intake_ci_handoff(
            &status, &reader, control, repo, &sha, head, "CI Evidence", &policy, &authority
        ).unwrap());
        assert!(should_run_ref_ci(
            &status, &reader, control, repo, "next", &sha, head,
            parse_timestamp("2026-01-01T00:00:10Z").unwrap(), true, &contract, &policy, &authority
        ).unwrap());
    }

    #[test]
    fn trusted_intake_handoff_from_older_control_revision_resumes_queued_ci() {
        let authority = fixture_authority();
        let policy = fixture_policy();
        let contract = fixture_contract();
        let current_sha = "b".repeat(40);
        let status = serde_json::json!({"statuses": [fixture_signed(
            &authority,
            "pending",
            "Central CI queued by central intake",
            "2026-01-01T00:00:00Z"
        )]});
        let reader = IntakeHandoffReader {
            old_sha: "c".repeat(40),
            current_sha: current_sha.clone(),
            comparison: "ahead",
        };
        assert!(is_trusted_intake_ci_handoff(
            &status,
            &reader,
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            &"a".repeat(40),
            &current_sha,
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
        assert!(wait_for_signed_intake_completion(
            &status,
            &reader,
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            &"a".repeat(40),
            &current_sha,
            "CI Evidence",
            &policy,
            &authority,
            &mut |_| {},
            2
        )
        .unwrap());
        assert!(should_run_ref_ci(
            &status,
            &reader,
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            "main",
            &"a".repeat(40),
            &current_sha,
            parse_timestamp("2026-01-01T00:00:10Z").unwrap(),
            true,
            &contract,
            &policy,
            &authority
        )
        .unwrap());
    }

    #[test]
    fn diverged_intake_control_revision_stays_suppressed_by_pending_lease() {
        let authority = fixture_authority();
        let policy = fixture_policy();
        let contract = fixture_contract();
        let current_sha = "b".repeat(40);
        let status = serde_json::json!({"statuses": [fixture_signed(
            &authority,
            "pending",
            "Central CI queued by central intake",
            "2026-01-01T00:00:00Z"
        )]});
        let reader = IntakeHandoffReader {
            old_sha: "c".repeat(40),
            current_sha: current_sha.clone(),
            comparison: "diverged",
        };
        assert!(!is_trusted_intake_ci_handoff(
            &status,
            &reader,
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            &"a".repeat(40),
            &current_sha,
            "CI Evidence",
            &policy,
            &authority
        )
        .unwrap());
        assert!(!wait_for_signed_intake_completion(
            &status,
            &reader,
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            &"a".repeat(40),
            &current_sha,
            "CI Evidence",
            &policy,
            &authority,
            &mut |_| {},
            2
        )
        .unwrap());
        assert!(!should_run_ref_ci(
            &status,
            &reader,
            "fongap-labs/action-worker",
            "fongap-labs/delta",
            "main",
            &"a".repeat(40),
            &current_sha,
            parse_timestamp("2026-01-01T00:00:10Z").unwrap(),
            true,
            &contract,
            &policy,
            &authority
        )
        .unwrap());
    }

    #[test]
    fn absent_evidence_does_not_suppress_a_real_ci_run() {
        let policy = fixture_policy();
        let authority = crate::status::StatusAuthority::new(
            crate::status::Migration::from_policy(&serde_json::json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        );
        struct Reader;
        impl GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
                Err(crate::github::GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }
        let contract = GateContract {
            contexts: fixture_contexts(),
            trusted_workflows: std::collections::BTreeMap::new(),
        };
        assert!(should_run_ref_ci(
            &serde_json::json!({"statuses": []}),
            &Reader,
            "fongap-labs/action-worker",
            "fongap-labs/example",
            "main",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            0,
            false,
            &contract,
            &policy,
            &authority
        )
        .unwrap());
    }
}
