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

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub fn dev_title_fingerprint(pull: &Value) -> PolicyResult<String> {
    let title = pull
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace(['\r', '\n'], " ");
    if title.is_empty() {
        return Err(PolicyError::new("Dev PR title missing.", 75));
    }
    Ok(crate::policy::pr_title_fingerprint(&title))
}

pub fn assert_dev_pull(
    pull: &Value,
    scope: &crate::ci_scope::PrCiScope,
    is_merged: bool,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    let base_repo = base.get("repo").unwrap_or(&Value::Null);
    let head_repo = head.get("repo").unwrap_or(&Value::Null);
    if !pull.is_object()
        || pull.get("number").and_then(Value::as_f64) != Some(scope.pr_number as f64)
        || text(pull, "state") != if is_merged { "closed" } else { "open" }
        || pull.get("merged").and_then(Value::as_bool) != Some(is_merged)
        || !crate::pr_preflight::is_governed_pull_direction(pull, &names.development, branch_policy)
        || !head.is_object()
        || !base.is_object()
        || !base_repo.is_object()
        || !base_repo.get("private").is_some_and(Value::is_boolean)
        || text(base_repo, "full_name") != scope.repository
        || text(head_repo, "full_name") != scope.repository
        || text(head, "sha") != scope.head_sha
        || (!is_merged
            && (pull.get("draft").and_then(Value::as_bool) != Some(false)
                || pull.get("mergeable").and_then(Value::as_bool) != Some(true)
                || text(pull, "mergeable_state") == "behind"
                || text(base, "sha") != scope.base_sha))
    {
        return Err(PolicyError::new(
            "Dev merge identity or direction is not eligible.",
            75,
        ));
    }
    Ok(())
}

pub fn verify_dev_squash_commit(
    reader: &dyn GithubRead,
    scope: &crate::ci_scope::PrCiScope,
    write_sha: &str,
    branch_policy: &Value,
) -> PolicyResult<Value> {
    crate::ci_scope::pr_ci_scope_description(scope, branch_policy)?;
    let names = branch_names(branch_policy)?;
    if scope.target_branch != names.development || !crate::is_full_sha(write_sha) {
        return Err(PolicyError::new("Invalid dev write identity.", 65));
    }
    let prefix = format!("repos/{}", scope.repository);
    let commit = reader
        .get(&format!("{prefix}/git/commits/{write_sha}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let snapshot = reader
        .get(&format!("{prefix}/git/commits/{}", scope.merge_sha))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let commit_parents = commit.get("parents").and_then(Value::as_array);
    let snapshot_parents = snapshot.get("parents").and_then(Value::as_array);
    let snapshot_tree = snapshot
        .get("tree")
        .and_then(|tree| tree.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if commit.get("sha").and_then(Value::as_str) != Some(write_sha)
        || snapshot.get("sha").and_then(Value::as_str) != Some(scope.merge_sha.as_str())
        || commit_parents.map(Vec::len) != Some(1)
        || commit_parents
            .and_then(|items| items.first())
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            != Some(scope.base_sha.as_str())
        || snapshot_parents.map(Vec::len) != Some(2)
        || snapshot_parents
            .and_then(|items| items.first())
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            != Some(scope.base_sha.as_str())
        || snapshot_parents
            .and_then(|items| items.get(1))
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            != Some(scope.head_sha.as_str())
        || !crate::is_full_sha(snapshot_tree)
        || commit
            .get("tree")
            .and_then(|tree| tree.get("sha"))
            .and_then(Value::as_str)
            != Some(snapshot_tree)
    {
        return Err(PolicyError::new(
            "Dev squash parent or source tree differs from CI snapshot.",
            75,
        ));
    }
    let full_commit = reader
        .get(&format!("{prefix}/commits/{write_sha}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let origin = crate::provenance::resolve_managed_branch_merge(
        reader,
        &scope.repository,
        &names.development,
        write_sha,
        &full_commit,
        branch_policy,
    )?;
    let pull = reader
        .get(&format!("{prefix}/pulls/{}", scope.pr_number))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    assert_dev_pull(&pull, scope, true, branch_policy)?;
    let merged_at = pull
        .get("merged_at")
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    if origin.pr_number != scope.pr_number
        || origin.pr_head_sha != scope.head_sha
        || pull.get("merge_commit_sha").and_then(Value::as_str) != Some(write_sha)
        || merged_at.is_none()
    {
        return Err(PolicyError::new(
            "Dev write does not match the admitted PR.",
            75,
        ));
    }
    Ok(pull)
}

#[allow(clippy::too_many_arguments)]
pub fn verify_dev_squash_write(
    reader: &dyn GithubRead,
    issue_client: Option<&crate::github::GithubClient>,
    scope: &crate::ci_scope::PrCiScope,
    write_sha: &str,
    fingerprint: &str,
    run_url: &str,
    control_repository: &str,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<()> {
    crate::ci_scope::dev_governance_receipt(scope, fingerprint, branch_policy)?;
    if crate::ci_evidence::trusted_control_run_id(run_url, control_repository).is_none() {
        return Err(PolicyError::new(
            "Invalid dev write governance identity.",
            65,
        ));
    }
    let pull = verify_dev_squash_commit(reader, scope, write_sha, branch_policy)?;
    let merged_at = pull
        .get("merged_at")
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    let statuses = match read_dev_gate_statuses(
        reader,
        scope,
        fingerprint,
        run_url,
        &DEV_WRITE_GATES,
        merged_at,
        branch_policy,
        authority,
        wait,
    ) {
        Ok(statuses) => statuses,
        Err(GateCheckError::Pending(message)) => return Err(PolicyError::new(message, 75)),
        Err(GateCheckError::Fatal(error)) => return Err(error),
    };
    let ci = authority.latest_attested(
        &statuses,
        &Subject {
            repository: scope.repository.clone(),
            sha: scope.head_sha.clone(),
            context: "Dev CI Evidence".to_string(),
        },
        None,
    );
    let ci_created = ci
        .as_ref()
        .and_then(|ci| ci.get("created_at"))
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    if ci_created.is_none() || merged_at.is_some_and(|merged| ci_created.unwrap_or(0) > merged) {
        return Err(PolicyError::new("Dev write CI must precede merge.", 75));
    }
    require_dev_ci(
        reader,
        &statuses,
        scope,
        control_repository,
        contract,
        branch_policy,
        authority,
        wait,
    )?;
    let gate_paths = contract
        .trusted_workflows
        .get("pr_governance")
        .cloned()
        .unwrap_or_default();
    for context in DEV_WRITE_GATES {
        let options = VerifiedCiEvidenceOptions {
            control_repository,
            target_repository: &scope.repository,
            target_sha: &scope.head_sha,
            workflow_paths: &gate_paths,
            run_attempts: 1,
            ..Default::default()
        };
        if !crate::ci_evidence::has_verified_control_status(
            reader,
            &statuses,
            context,
            &options,
            contract,
            branch_policy,
            authority,
            wait,
        )? {
            return Err(PolicyError::new(
                "Dev write requires completed successful governance.",
                75,
            ));
        }
    }
    let names = branch_names(branch_policy)?;
    crate::incidents::assert_no_open_managed_write_incidents(
        reader,
        issue_client,
        &scope.repository,
        &names.development,
        branch_policy,
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn verify_recorded_dev_write(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    control_repository: &str,
    now_ms: i64,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<(crate::ci_scope::PrCiScope, String)> {
    let names = branch_names(branch_policy)?;
    let prefix = format!("repos/{repository}");
    let commit = reader
        .get(&format!("{prefix}/commits/{sha}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let origin = crate::provenance::resolve_managed_branch_merge(
        reader,
        repository,
        &names.development,
        sha,
        &commit,
        branch_policy,
    )?;
    if let Some(source) = &origin.managed_source {
        if source != &names.stable {
            return Err(PolicyError::new(
                "Invalid protected development transfer source.",
                65,
            ));
        }
        let scope = match crate::transfer::verify_recorded_transfer_write(
            reader,
            repository,
            &names.development,
            sha,
            origin.pr_number,
            &origin.pr_head_sha,
            control_repository,
            now_ms,
            contract,
            branch_policy,
            authority,
        ) {
            Ok(scope) => scope,
            Err(crate::transfer::TransferWriteError::Pending(_)) => {
                return Err(PolicyError::new(
                    "Development merge receipt is not yet available.",
                    75,
                ))
            }
            Err(crate::transfer::TransferWriteError::Fatal(error)) => return Err(error),
        };
        let description = crate::ci_scope::pr_ci_scope_description(&scope, branch_policy)?;
        return Ok((scope, description));
    }
    let pull = reader
        .get(&format!("{prefix}/pulls/{}", origin.pr_number))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let statuses = reader
        .get(&format!("{prefix}/commits/{sha}/status"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let receipt = authority.latest_attested(
        &statuses,
        &Subject {
            repository: repository.to_string(),
            sha: sha.to_string(),
            context: DEV_MERGE_RECEIPT_CONTEXT.to_string(),
        },
        None,
    );
    let marker = receipt
        .as_ref()
        .map(|receipt| StatusAuthority::original_status_description(receipt))
        .and_then(|description| {
            regex::Regex::new(r"^merge-v1=([0-9a-f]{40})$")
                .expect("merge marker")
                .captures(&description)
                .and_then(|captures| captures.get(1).map(|item| item.as_str().to_string()))
        });
    let run_url = receipt
        .as_ref()
        .and_then(|receipt| receipt.get("target_url"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let run_id = crate::ci_evidence::trusted_control_run_id(run_url, control_repository);
    let receipt_success = receipt
        .as_ref()
        .and_then(|receipt| receipt.get("state"))
        .and_then(Value::as_str)
        == Some("success");
    if !receipt_success || marker.is_none() || run_id.is_none() {
        let merged_at = pull
            .get("merged_at")
            .and_then(Value::as_str)
            .and_then(crate::status::parse_timestamp);
        if merged_at.is_some_and(|merged| merged <= now_ms && now_ms - merged < 300_000) {
            return Err(PolicyError::new(
                "Development merge receipt is not yet available.",
                75,
            ));
        }
        return Err(PolicyError::new(
            "Development write lacks a signed merge receipt.",
            65,
        ));
    }
    let merged_at = pull
        .get("merged_at")
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    let receipt_at = receipt
        .as_ref()
        .and_then(|receipt| receipt.get("created_at"))
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    if merged_at.is_none() || receipt_at.is_none() || receipt_at.unwrap_or(0) < merged_at.unwrap_or(0) {
        return Err(PolicyError::new(
            "Development merge receipt must follow the actual write.",
            65,
        ));
    }
    let run_id = run_id.unwrap_or(0);
    let run = reader
        .get(&format!("repos/{control_repository}/actions/runs/{run_id}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let gate_paths = contract
        .trusted_workflows
        .get("pr_governance")
        .cloned()
        .unwrap_or_default();
    if run
        .get("repository")
        .and_then(|repository| repository.get("full_name"))
        .and_then(Value::as_str)
        == Some(control_repository)
        && run.get("id").and_then(Value::as_f64) == Some(run_id as f64)
        && gate_paths
            .iter()
            .any(|path| path == run.get("path").and_then(Value::as_str).unwrap_or(""))
        && run.get("head_branch").and_then(Value::as_str) == Some(names.stable.as_str())
        && ["queued", "in_progress", "waiting", "pending"]
            .contains(&run.get("status").and_then(Value::as_str).unwrap_or(""))
    {
        return Err(PolicyError::new(
            "Development merge publisher has not finished.",
            75,
        ));
    }
    let options = VerifiedCiEvidenceOptions {
        control_repository,
        target_repository: repository,
        target_sha: sha,
        workflow_paths: &gate_paths,
        run_attempts: 1,
        ..Default::default()
    };
    if !crate::ci_evidence::has_verified_control_status(
        reader,
        &statuses,
        DEV_MERGE_RECEIPT_CONTEXT,
        &options,
        contract,
        branch_policy,
        authority,
        wait,
    )? {
        return Err(PolicyError::new(
            "Development merge receipt publisher is not verified.",
            65,
        ));
    }
    let git_commit = reader
        .get(&format!("{prefix}/git/commits/{sha}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let parent = git_commit
        .get("parents")
        .and_then(Value::as_array)
        .filter(|parents| parents.len() == 1)
        .and_then(|parents| parents.first())
        .and_then(|parent| parent.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !crate::is_full_sha(parent) {
        return Err(PolicyError::new("Invalid development squash parent.", 65));
    }
    let scope = crate::ci_scope::PrCiScope {
        repository: repository.to_string(),
        pr_number: origin.pr_number,
        target_branch: names.development.clone(),
        base_sha: parent.to_string(),
        head_sha: origin.pr_head_sha.clone(),
        merge_sha: marker.unwrap_or_default(),
    };
    let title = pull
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace(['\r', '\n'], " ");
    if title.is_empty() {
        return Err(PolicyError::new("Development PR title missing.", 65));
    }
    assert_trusted_dev_write(
        reader,
        None,
        repository,
        parent,
        control_repository,
        contract,
        branch_policy,
        authority,
    )?;
    verify_dev_squash_write(
        reader,
        None,
        &scope,
        sha,
        &crate::policy::pr_title_fingerprint(&title),
        run_url,
        control_repository,
        contract,
        branch_policy,
        authority,
        wait,
    )?;
    let description = crate::ci_scope::pr_ci_scope_description(&scope, branch_policy)?;
    Ok((scope, description))
}

/// Both managed branches must have enabled strict protected merge policy.
pub fn dev_merge_policy_enabled(
    policy: &Value,
    repository: &str,
    control_repository: &str,
    grants: &Value,
    contract: &GateContract,
) -> PolicyResult<bool> {
    let rulesets = crate::repository_settings::managed_repository_rulesets(
        policy,
        repository,
        control_repository,
        true,
        grants,
        contract,
        policy,
    )?;
    let names = branch_names(policy)?;
    let development = rulesets
        .iter()
        .find(|rule| rule.branch_role.as_deref() == Some("development"));
    let stable = rulesets
        .iter()
        .find(|rule| rule.branch_role.as_deref() == Some("stable"));
    let dev_queue =
        crate::repository_settings::dev_merge_queue_rule(policy, repository, grants)?;
    let stable_queue = crate::repository_settings::merge_queue_rule(
        policy,
        repository,
        &names.stable,
        grants,
    )?;
    let dev_ok = match development {
        Some(rule) => crate::repository_settings::protected_merge_ruleset(
            &serde_json::to_value(rule).unwrap_or(Value::Null),
            &names.development,
            false,
            dev_queue.as_ref(),
            contract,
            policy,
        )?,
        None => false,
    };
    let stable_ok = match stable {
        Some(rule) => crate::repository_settings::protected_merge_ruleset(
            &serde_json::to_value(rule).unwrap_or(Value::Null),
            &names.stable,
            repository == control_repository,
            stable_queue.as_ref(),
            contract,
            policy,
        )?,
        None => false,
    };
    Ok(dev_ok && stable_ok)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::Migration;
    use serde_json::json;

    #[test]
    fn dev_merge_policy_requires_both_protected_branches() {
        let policy = json!({
            "schema_version": 1,
            "branch_roles": {"stable": "main", "development": "dev", "beta": "next"},
            "dev_merge_mode": "closed",
            "rulesets": [
                {
                    "name": "Dev",
                    "target": "branch",
                    "enforcement": "active",
                    "bypass_actors": [],
                    "conditions": {"ref_name": {"include": ["refs/heads/dev"], "exclude": []}},
                    "rules": [{"type": "creation"}, {"type": "deletion"}, {"type": "non_fast_forward"}, {"type": "update"}],
                    "branch_role": "development"
                },
                {
                    "name": "Main",
                    "target": "branch",
                    "enforcement": "active",
                    "bypass_actors": [],
                    "conditions": {},
                    "rules": [],
                    "branch_role": "stable"
                }
            ],
            "reserved_branch_rulesets": []
        });
        let mut contexts = std::collections::BTreeMap::new();
        for role in ["stable", "development", "beta"] {
            contexts.insert(
                role.to_string(),
                [
                    ("ci_evidence".to_string(), format!("{role} CI Evidence")),
                    ("pr_governance".to_string(), format!("{role} PR Governance")),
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
        let contract = crate::ci_evidence::GateContract {
            contexts,
            trusted_workflows: std::collections::BTreeMap::new(),
        };
        assert!(!dev_merge_policy_enabled(
            &policy,
            "fongap-labs/action-worker",
            "fongap-labs/action-worker",
            &json!({}),
            &contract
        )
        .unwrap());
    }

    #[test]
    fn dev_pull_identity_and_direction_are_enforced() {
        let repository = "fongap-labs/action-worker";
        let scope = crate::ci_scope::PrCiScope {
            repository: repository.to_string(),
            pr_number: 7,
            target_branch: "dev".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        };
        let pull = json!({
            "number": 7,
            "state": "open",
            "merged": false,
            "draft": false,
            "mergeable": true,
            "mergeable_state": "clean",
            "base": {"ref": "dev", "sha": scope.base_sha, "repo": {"full_name": repository, "private": false}},
            "head": {"ref": "feat/x", "sha": scope.head_sha, "repo": {"full_name": repository}}
        });
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        assert!(assert_dev_pull(&pull, &scope, false, &policy).is_ok());
        let mut draft = pull.clone();
        draft["draft"] = json!(true);
        assert!(assert_dev_pull(&draft, &scope, false, &policy).is_err());
        let mut fork = pull;
        fork["head"]["repo"]["full_name"] = json!("outside/fork");
        assert!(assert_dev_pull(&fork, &scope, false, &policy).is_err());
    }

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
