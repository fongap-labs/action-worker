//! Main write request parsing and provenance.

use serde::Serialize;
use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainWriteRequest {
    pub request_id: String,
    pub repository: String,
    pub before_sha: String,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MainWriteProvenance {
    pub repository: String,
    pub main_sha: String,
    pub pr_number: u64,
    pub pr_head_sha: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

fn exact_keys(value: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    let mut actual: Vec<&str> = value.keys().map(String::as_str).collect();
    actual.sort_unstable();
    let mut expected = keys.to_vec();
    expected.sort_unstable();
    actual == expected
}

pub fn parse_main_write_request(value: &Value) -> PolicyResult<MainWriteRequest> {
    let invalid = || PolicyError::new("::error::Main write request is invalid.", 64);
    let object = value.as_object().ok_or_else(invalid)?;
    let request_id = object.get("request_id").and_then(Value::as_str).unwrap_or("");
    let repository = object.get("repository").and_then(Value::as_str).unwrap_or("");
    let before_sha = object.get("before_sha").and_then(Value::as_str).unwrap_or("");
    let head_sha = object.get("head_sha").and_then(Value::as_str).unwrap_or("");
    let valid = exact_keys(
        object,
        &[
            "before_sha",
            "event",
            "head_sha",
            "repository",
            "request_id",
            "schema_version",
        ],
    ) && object.get("schema_version").and_then(Value::as_str) == Some("1")
        && !request_id.is_empty()
        && request_id.len() <= 128
        && request_id.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-')
        })
        && crate::is_repository_name(repository)
        && crate::is_full_sha(before_sha)
        && crate::is_full_sha(head_sha)
        && object.get("event").and_then(Value::as_str) == Some("push")
        && before_sha != head_sha;
    if !valid {
        return Err(invalid());
    }
    Ok(MainWriteRequest {
        request_id: request_id.to_string(),
        repository: repository.to_string(),
        before_sha: before_sha.to_string(),
        head_sha: head_sha.to_string(),
    })
}

pub fn main_write_evidence_error(context: &str, reason: &str) -> PolicyError {
    let message = format!(
        "::error::Merged PR head has no successful Action Worker {context} status ({reason})."
    );
    if reason == "run-still-running" {
        PolicyError::new(message, 75)
    } else {
        PolicyError::new(message, 65)
    }
}

pub fn has_verified_main_write_guard(
    reader: &dyn crate::github::GithubRead,
    value: &Value,
    repository: &str,
    sha: &str,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
    trace: &dyn crate::ci_evidence::Trace,
) -> PolicyResult<bool> {
    let control_repository = crate::ci_evidence::control_repository_of();
    let self_run_id = std::env::var("GITHUB_RUN_ID")
        .ok()
        .filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|value| value.parse::<u64>().ok());
    let parsed = crate::policy::parse_branch_policy(branch_policy)?;
    let stable = parsed
        .default_branch(repository)
        .ok_or_else(|| {
            PolicyError::new("Managed repository has no governed default branch.", 65)
        })?
        .to_string();
    let context =
        crate::provenance::managed_branch_write_context(&stable, repository, branch_policy)?;
    let statuses = value
        .get("statuses")
        .and_then(Value::as_array)
        .ok_or_else(|| PolicyError::new("GitHub API returned an invalid response.", 65))?;
    let mut matching: Vec<&Value> = statuses
        .iter()
        .filter(|item| item.is_object() && text(item, "context") == context)
        .filter(|item| {
            self_run_id.is_none()
                || crate::ci_evidence::trusted_control_run_id(
                    text(item, "target_url"),
                    &control_repository,
                ) != self_run_id
        })
        .collect();
    matching.sort_by(|left, right| {
        crate::status::parse_timestamp(text(right, "created_at"))
            .unwrap_or(0)
            .cmp(&crate::status::parse_timestamp(text(left, "created_at")).unwrap_or(0))
    });
    let workflow_paths = contract
        .trusted_workflows
        .get("main_write_guard")
        .cloned()
        .unwrap_or_default();
    for status in matching {
        let description = crate::status::StatusAuthority::original_status_description(status);
        if description.starts_with(crate::ci_evidence::POST_MERGE_REMEDIATION_STATUS_PREFIX) {
            trace.trace(
                "post-merge-remediation-not-source-proof",
                &serde_json::json!({"repository": repository, "sha": sha}),
            );
            continue;
        }
        let options = crate::ci_evidence::VerifiedCiEvidenceOptions {
            control_repository: &control_repository,
            target_repository: repository,
            target_sha: sha,
            workflow_paths: &workflow_paths,
            // The outer caller (assertTrustedMainWrite) owns the waiting window.
            run_attempts: 1,
            trace,
            ..Default::default()
        };
        if crate::ci_evidence::has_verified_control_status(
            reader,
            &serde_json::json!({"statuses": [status]}),
            &context,
            &options,
            contract,
            branch_policy,
            authority,
            &mut |_| {},
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

#[allow(clippy::too_many_arguments)]
pub fn validate_main_write_provenance(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    main_sha: &str,
    is_central_status_required: bool,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
) -> PolicyResult<MainWriteProvenance> {
    if !crate::is_repository_name(repository) || !crate::is_full_sha(main_sha) {
        return Err(PolicyError::new(
            "::error::Main write provenance input is invalid.",
            64,
        ));
    }
    let read = |path: String| {
        reader
            .get(&path)
            .map_err(|error| PolicyError::new(error.message, 65))
    };
    let parsed = crate::policy::parse_branch_policy(branch_policy)?;
    let stable = parsed
        .default_branch(repository)
        .ok_or_else(|| {
            PolicyError::new("Managed repository has no governed default branch.", 65)
        })?
        .to_string();
    let repository_value = read(format!("repos/{repository}"))?;
    if text(&repository_value, "default_branch") != stable {
        return Err(PolicyError::new(
            format!(
                "::error::Managed repository default branch must be the governed default ({stable}): {repository}."
            ),
            65,
        ));
    }
    let commit = read(format!("repos/{repository}/commits/{main_sha}"))?;
    if text(&commit, "sha") != main_sha {
        return Err(PolicyError::new(
            "::error::Main write commit could not be resolved exactly.",
            65,
        ));
    }
    if crate::clean_root::is_delta_clean_root_target(repository, main_sha) {
        if repository_value.get("private").and_then(Value::as_bool) != Some(false) {
            return Err(PolicyError::new(
                "::error::Delta clean-root exception requires a verified public repository.",
                65,
            ));
        }
        crate::clean_root::verify_delta_clean_root_commit(repository, main_sha, &commit)?;
        return Ok(MainWriteProvenance {
            repository: repository.to_string(),
            main_sha: main_sha.to_string(),
            pr_number: 0,
            pr_head_sha: main_sha.to_string(),
            source: Some("delta-clean-root".to_string()),
        });
    }
    let attribution = crate::provenance::resolve_managed_branch_merge(
        reader,
        repository,
        &stable,
        main_sha,
        &commit,
        branch_policy,
    )?;
    if attribution.managed_source.is_some() {
        return Err(PolicyError::new(
            "Invalid protected main transfer source.",
            65,
        ));
    } else if is_central_status_required {
        require_central_pr_evidence(
            reader,
            repository,
            &attribution.pr_head_sha,
            contract,
            branch_policy,
            authority,
        )?;
    } else {
        require_local_merge_check(reader, repository, &attribution.pr_head_sha)?;
    }
    Ok(MainWriteProvenance {
        repository: repository.to_string(),
        main_sha: main_sha.to_string(),
        pr_number: attribution.pr_number,
        pr_head_sha: attribution.pr_head_sha,
        source: None,
    })
}

/// The combined status exposes only the newest status per context, so a later untrusted
/// "pending" write can hide an earlier successful governance attestation. Read the bounded
/// status history instead; every candidate is still verified before it can count.
fn commit_status_history(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    sha: &str,
) -> PolicyResult<Value> {
    let mut statuses: Vec<Value> = Vec::new();
    for page in 1..=10 {
        let response = reader
            .get(&format!(
                "repos/{repository}/commits/{sha}/statuses?per_page=100&page={page}"
            ))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let items = response.as_array().ok_or_else(|| {
            PolicyError::new("::error::Invalid commit status history response.", 65)
        })?;
        statuses.extend(items.iter().filter(|item| item.is_object()).cloned());
        if items.len() < 100 {
            return Ok(serde_json::json!({ "statuses": statuses }));
        }
    }
    Err(PolicyError::new(
        "::error::Commit status history exceeded supported pagination.",
        65,
    ))
}

fn require_central_pr_evidence(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_head_sha: &str,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
) -> PolicyResult<()> {
    use crate::ci_evidence::{has_verified_ci_evidence, VerificationRecorder};
    let status = commit_status_history(reader, repository, pr_head_sha)?;
    let control = crate::ci_evidence::control_repository_of();
    let label = format!("{repository}@{}", &pr_head_sha[..pr_head_sha.len().min(12)]);
    let governance_paths = contract
        .trusted_workflows
        .get("pr_governance")
        .cloned()
        .unwrap_or_default();
    let governance = VerificationRecorder::new(&format!("PR Governance {label}"));
    let options = crate::ci_evidence::VerifiedCiEvidenceOptions {
        control_repository: &control,
        target_repository: repository,
        target_sha: pr_head_sha,
        workflow_paths: &governance_paths,
        trace: &governance,
        ..Default::default()
    };
    if !crate::ci_evidence::has_verified_control_status(
        reader,
        &status,
        "PR Governance",
        &options,
        contract,
        branch_policy,
        authority,
        &mut |_| {},
    )? {
        return Err(main_write_evidence_error(
            "PR Governance",
            &governance.last_failure(),
        ));
    }
    let evidence = VerificationRecorder::new(&format!("CI Evidence {label}"));
    let ci_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    if !has_verified_ci_evidence(
        reader,
        &status,
        &crate::ci_evidence::VerifiedCiEvidenceOptions {
            workflow_paths: &ci_paths,
            trace: &evidence,
            ..options
        },
        contract,
        branch_policy,
        authority,
        &mut |_| {},
    )? {
        return Err(main_write_evidence_error(
            "CI Evidence",
            &evidence.last_failure(),
        ));
    }
    let merge = VerificationRecorder::new(&format!("validate-merge {label}"));
    if !crate::ci_evidence::has_verified_control_status(
        reader,
        &status,
        "validate-merge",
        &crate::ci_evidence::VerifiedCiEvidenceOptions {
            workflow_paths: &ci_paths,
            trace: &merge,
            ..options
        },
        contract,
        branch_policy,
        authority,
        &mut |_| {},
    )? {
        return Err(main_write_evidence_error(
            "validate-merge",
            &merge.last_failure(),
        ));
    }
    Ok(())
}

fn require_local_merge_check(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_head_sha: &str,
) -> PolicyResult<()> {
    let mut checks: Vec<Value> = Vec::new();
    for page in 1..=10 {
        let response = reader
            .get(&format!(
                "repos/{repository}/commits/{pr_head_sha}/check-runs?per_page=100&page={page}"
            ))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let page_checks: Vec<Value> = response
            .get("check_runs")
            .and_then(Value::as_array)
            .ok_or_else(|| PolicyError::new("GitHub API returned an invalid response.", 65))?
            .iter()
            .filter(|item| item.is_object())
            .cloned()
            .collect();
        let count = page_checks.len();
        checks.extend(page_checks);
        if count < 100 {
            break;
        }
        if page == 10 {
            return Err(PolicyError::new(
                "::error::PR head check-run search exceeded supported pagination.",
                65,
            ));
        }
    }
    let merge_gates: Vec<&Value> = checks
        .iter()
        .filter(|item| {
            text(item, "name") == "validate-merge"
                && item
                    .get("app")
                    .map(|app| text(app, "slug"))
                    .unwrap_or("")
                    == "github-actions"
        })
        .collect();
    if merge_gates.iter().any(|item| {
        text(item, "status") == "completed" && text(item, "conclusion") == "success"
    }) {
        return Ok(());
    }
    let running = merge_gates.iter().any(|item| {
        let status = text(item, "status");
        !status.is_empty() && status != "completed"
    });
    if running {
        return Err(PolicyError::new(
            "::error::PR head has no successful local validate-merge check yet: validate-merge is still running.",
            75,
        ));
    }
    Err(PolicyError::new(
        "::error::PR head has no successful local validate-merge check.",
        65,
    ))
}

#[allow(clippy::too_many_arguments)]
pub fn assert_trusted_main_write(
    reader: &dyn crate::github::GithubRead,
    issue_client: Option<&crate::github::GithubClient>,
    repository: &str,
    main_sha: &str,
    is_central_status_required: bool,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<MainWriteProvenance> {
    let provenance = validate_main_write_provenance(
        reader,
        repository,
        main_sha,
        is_central_status_required,
        contract,
        branch_policy,
        authority,
    )?;
    crate::incidents::assert_no_open_main_write_incidents(
        reader,
        issue_client,
        repository,
        branch_policy,
    )?;
    let label = format!(
        "Main Write Guard {repository}@{}",
        &main_sha[..main_sha.len().min(12)]
    );
    let guard = crate::ci_evidence::VerificationRecorder::new(&label);
    let mut observed: Vec<Value> = Vec::new();
    for attempt in 0..12 {
        // The combined status endpoint keeps only the newest status per context,
        // so a deploy's own attestation would hide every earlier one.
        let statuses = reader
            .get(&format!(
                "repos/{repository}/statuses/{main_sha}?per_page=100"
            ))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let statuses = statuses.as_array().ok_or_else(|| {
            PolicyError::new("GitHub API returned an invalid response.", 65)
        })?;
        let status = serde_json::json!({ "statuses": statuses });
        if has_verified_main_write_guard(
            reader,
            &status,
            repository,
            main_sha,
            contract,
            branch_policy,
            authority,
            &guard,
        )? {
            return Ok(provenance);
        }
        observed = statuses
            .iter()
            .filter(|item| item.is_object())
            .filter(|item| text(item, "context") == "Main Write Guard")
            .cloned()
            .collect();
        let guard_states: Vec<&str> = observed.iter().map(|item| text(item, "state")).collect();
        if guard_states.contains(&"failure") || guard_states.contains(&"error") {
            return Err(PolicyError::new(
                format!(
                    "::error::Source SHA failed Main Write Guard: {repository}@{} did not come from a merged pull request with passing Action Worker checks, so it is not trusted. Change main only by merging a pull request that passed validate-merge; the next such merge makes main trusted again.",
                    &main_sha[..main_sha.len().min(12)]
                ),
                65,
            ));
        }
        if attempt + 1 < 12 {
            wait(5_000);
        }
    }
    let observed: Vec<Value> = observed
        .iter()
        .map(|item| {
            serde_json::json!({
                "state": text(item, "state"),
                "target_url": text(item, "target_url"),
                "created_at": text(item, "created_at")
            })
        })
        .collect();
    println!(
        "verification {label} observed {}",
        serde_json::to_string(&observed).unwrap_or_default()
    );
    Err(PolicyError::new(
        format!(
            "::error::Source SHA has no successful Main Write Guard status: {repository}@{} has not been attested yet. Intake attests every managed main automatically within minutes; start this workflow again in a few minutes. If it repeats, the Main write audit job of the latest Intake run says why. Last check: {}.",
            &main_sha[..main_sha.len().min(12)],
            guard.last_failure()
        ),
        65,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request() -> Value {
        json!({
            "schema_version": "1",
            "request_id": "main:1",
            "repository": "fongap-labs/action-worker",
            "before_sha": "a".repeat(40),
            "head_sha": "b".repeat(40),
            "event": "push"
        })
    }

    fn policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/action-worker": {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Main write main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Main write next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    #[test]
    fn merged_pr_ci_evidence_uses_its_own_trusted_workflow_list() {
        use crate::ci_evidence::GateContract;
        use crate::github::GithubError;
        use crate::status::{CommitStatus, Migration, StatusAuthority, parse_status_signing_keys};
        use base64::Engine;
        use std::collections::BTreeMap;

        const REPOSITORY: &str = "fongap-labs/action-worker";
        const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const CONTROL: &str = "fongap-labs/action-worker";
        const STARTED_AT: &str = "2026-01-01T00:00:00Z";
        const CREATED_AT: &str = "2026-01-01T00:05:00Z";
        const UPDATED_AT: &str = "2026-01-01T00:10:00Z";

        struct Reader(BTreeMap<String, Value>);
        impl crate::github::GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, GithubError> {
                self.0.get(path).cloned().ok_or_else(|| GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }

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
        let authority = StatusAuthority::new(migration, keyring);

        let make_status = |context: &str, run_id: u64| {
            let target_url = format!("https://github.com/{CONTROL}/actions/runs/{run_id}");
            let description = authority
                .sign(
                    &CommitStatus {
                        repository: REPOSITORY.to_string(),
                        sha: SHA.to_string(),
                        state: "success".to_string(),
                        context: context.to_string(),
                        description: "Verified test evidence".to_string(),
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
                "created_at": CREATED_AT
            })
        };
        let make_run = |run_id: u64, path: &str| {
            json!({
                "id": run_id,
                "repository": {"full_name": CONTROL},
                "path": path,
                "head_branch": "main",
                "run_started_at": STARTED_AT,
                "updated_at": UPDATED_AT,
                "status": "completed",
                "conclusion": "success",
                "run_attempt": 1
            })
        };

        let governance_status = make_status("PR Governance", 41);
        let ci_status = make_status("CI Evidence", 42);
        let merge_status = make_status("validate-merge", 43);
        let status_path = format!("repos/{REPOSITORY}/commits/{SHA}/statuses?per_page=100&page=1");
        let responses = BTreeMap::from([
            (
                status_path,
                json!([governance_status, ci_status, merge_status]),
            ),
            (
                format!("repos/{CONTROL}/actions/runs/41"),
                make_run(41, ".github/workflows/handle-pr-dispatch.yml"),
            ),
            (
                format!("repos/{CONTROL}/actions/runs/42"),
                make_run(42, ".github/workflows/central-ci-dispatch.yml"),
            ),
            (
                format!("repos/{CONTROL}/actions/runs/43"),
                make_run(43, ".github/workflows/central-ci-dispatch.yml"),
            ),
        ]);
        let reader = Reader(responses);
        let mut contract = GateContract::default();
        contract.contexts.insert(
            REPOSITORY.to_string(),
            BTreeMap::from([(
                "main".to_string(),
                BTreeMap::from([
                    ("pr_governance".to_string(), "PR Governance".to_string()),
                    ("ci_evidence".to_string(), "CI Evidence".to_string()),
                    ("merge_validation".to_string(), "validate-merge".to_string()),
                ]),
            )]),
        );
        contract.trusted_workflows.insert(
            "pr_governance".to_string(),
            vec![".github/workflows/handle-pr-dispatch.yml".to_string()],
        );
        contract.trusted_workflows.insert(
            "ci_evidence".to_string(),
            vec![".github/workflows/central-ci-dispatch.yml".to_string()],
        );
        let branch_policy = json!({
            "schema_version": 2,
            "repositories": {
                REPOSITORY: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {
                            "line_id": "main",
                            "channels": ["stable"],
                            "ruleset": {"name": "Main", "template": "protected-branch"}
                        }
                    }
                }
            }
        });

        assert!(require_central_pr_evidence(
            &reader,
            REPOSITORY,
            SHA,
            &contract,
            &branch_policy,
            &authority
        )
        .is_ok());
    }

    #[test]
    fn requests_are_exact_and_pinned() {
        let parsed = parse_main_write_request(&request()).unwrap();
        assert_eq!(parsed.head_sha, "b".repeat(40));
        let mut extra = request();
        extra["extra"] = json!(true);
        let mut same = request();
        same["head_sha"] = same["before_sha"].clone();
        for invalid in [
            extra,
            same,
            json!({"schema_version": "2"}),
            json!({"schema_version": "1", "request_id": "bad id", "repository": "a/b", "before_sha": "a".repeat(40), "head_sha": "b".repeat(40), "event": "push"}),
            json!({"schema_version": "1", "request_id": "main:1", "repository": "a/b", "before_sha": "main", "head_sha": "b".repeat(40), "event": "push"}),
            json!({"schema_version": "1", "request_id": "main:1", "repository": "a/b", "before_sha": "a".repeat(40), "head_sha": "b".repeat(40), "event": "pull_request"}),
            Value::Null,
        ] {
            assert!(parse_main_write_request(&invalid).is_err());
        }
    }

    #[test]
    fn an_empty_status_list_never_establishes_main_write_trust() {
        use crate::ci_evidence::{GateContract, NoTrace};
        use crate::status::{Migration, StatusAuthority};
        struct Reader;
        impl crate::github::GithubRead for Reader {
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
        let contract = GateContract::default();
        let branch_policy = policy();
        assert!(!has_verified_main_write_guard(
            &Reader,
            &json!({"statuses": []}),
            "fongap-labs/action-worker",
            &"a".repeat(40),
            &contract,
            &branch_policy,
            &authority,
            &NoTrace
        )
        .unwrap());
    }

    #[test]
    fn provenance_inputs_are_validated_before_any_read() {
        use crate::ci_evidence::{GateContract, NoTrace};
        use crate::status::{Migration, StatusAuthority};
        struct Reader;
        impl crate::github::GithubRead for Reader {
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
        let contract = GateContract::default();
        let branch_policy = policy();
        for (repository, sha) in [("invalid", "a".repeat(40)), ("a/b", "main".to_string())] {
            assert_eq!(
                validate_main_write_provenance(
                    &Reader,
                    &repository,
                    &sha,
                    true,
                    &contract,
                    &branch_policy,
                    &authority
                )
                .unwrap_err()
                .code,
                64
            );
        }
        let _ = NoTrace;
    }

    #[test]
    fn evidence_errors_distinguish_pending_from_failure() {
        assert_eq!(main_write_evidence_error("CI Evidence", "run-still-running").code, 75);
        assert_eq!(main_write_evidence_error("CI Evidence", "missing").code, 65);
        assert_eq!(
            main_write_evidence_error("PR Governance", "missing").message,
            "::error::Merged PR head has no successful Action Worker PR Governance status (missing)."
        );
    }
}
