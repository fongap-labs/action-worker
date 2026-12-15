//! Branch transfer status contexts.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::ci_evidence::{GateContract, VerifiedCiEvidenceOptions};
use crate::github::GithubRead;
use crate::policy::{branch_names, PolicyError, PolicyResult};
use crate::status::StatusAuthority;
use crate::transfer_intent::{verify_staged_transfer_proof, TRANSFER_PREPARATION_CONTEXT};

pub const TRANSFER_WORKFLOW_PATH: &str = ".github/workflows/authorize-branch-transfer.yml";
pub use crate::bootstrap::MERGE_GROUP_BOOTSTRAP_PATH;
pub const MERGE_GROUP_BOOTSTRAP_REQUEST_MARKER: &str =
    "<!-- action-worker:merge-group-bootstrap-request:v1 -->";

fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn encode_component(value: &str) -> String {
    let mut output = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            output.push(byte as char);
        } else {
            output.push_str(&format!("%{byte:02X}"));
        }
    }
    output
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn transfer_snapshot_tree(
    scope: &crate::ci_scope::PrCiScope,
    commit: &Value,
) -> PolicyResult<String> {
    let parents = commit.get("parents").and_then(Value::as_array);
    let tree = commit
        .get("tree")
        .map(|tree| field(tree, "sha"))
        .unwrap_or("");
    if commit.get("sha").and_then(Value::as_str) != Some(scope.merge_sha.as_str())
        || parents.map(Vec::len) != Some(2)
        || parents
            .and_then(|items| items.first())
            .map(|parent| field(parent, "sha"))
            != Some(scope.base_sha.as_str())
        || parents
            .and_then(|items| items.get(1))
            .map(|parent| field(parent, "sha"))
            != Some(scope.head_sha.as_str())
        || !is_sha(tree)
    {
        return Err(PolicyError::new(
            "Transfer snapshot has invalid parents or tree.",
            75,
        ));
    }
    Ok(tree.to_string())
}

pub fn require_equivalent_transfer_snapshot(
    reader: &dyn GithubRead,
    authorized: &crate::ci_scope::PrCiScope,
    current: &crate::ci_scope::PrCiScope,
) -> PolicyResult<()> {
    if authorized.repository != current.repository
        || authorized.pr_number != current.pr_number
        || authorized.target_branch != current.target_branch
        || authorized.base_sha != current.base_sha
        || authorized.head_sha != current.head_sha
    {
        return Err(PolicyError::new(
            "Transfer identity changed; a new authorization is required.",
            75,
        ));
    }
    let prefix = format!("repos/{}/git/commits/", authorized.repository);
    let read = |sha: &str| {
        reader
            .get(&format!("{prefix}{sha}"))
            .map_err(|error| PolicyError::new(error.message, 75))
    };
    let original = transfer_snapshot_tree(authorized, &read(&authorized.merge_sha)?)?;
    if authorized.merge_sha != current.merge_sha
        && original != transfer_snapshot_tree(current, &read(&current.merge_sha)?)?
    {
        return Err(PolicyError::new(
            "Transfer tree changed; a new authorization and CI are required.",
            75,
        ));
    }
    Ok(())
}

/// Native GitHub status is SHA-scoped, not PR-scoped. Refuse any known competing target PR.
pub fn require_exclusive_transfer_head(
    reader: &dyn GithubRead,
    scope: &crate::ci_scope::PrCiScope,
) -> PolicyResult<()> {
    let mut matching: Vec<u64> = Vec::new();
    for page in 1..=10 {
        let pulls = reader
            .get(&format!(
                "repos/{}/pulls?state=open&base={}&per_page=100&page={page}",
                scope.repository, scope.target_branch
            ))
            .map_err(|_| {
                PolicyError::new("Transfer head exclusivity cannot be established.", 75)
            })?;
        let Some(pulls) = pulls.as_array() else {
            return Err(PolicyError::new(
                "Transfer head exclusivity cannot be established.",
                75,
            ));
        };
        for pull in pulls {
            let base = pull.get("base").unwrap_or(&Value::Null);
            let head = pull.get("head").unwrap_or(&Value::Null);
            let number = pull.get("number").and_then(Value::as_f64).unwrap_or(0.0);
            if !pull.is_object()
                || field(pull, "state") != "open"
                || field(base, "ref") != scope.target_branch
                || !is_sha(field(head, "sha"))
                || number < 1.0
            {
                return Err(PolicyError::new(
                    "Transfer head exclusivity cannot be established.",
                    75,
                ));
            }
            if field(head, "sha") == scope.head_sha {
                matching.push(number as u64);
            }
        }
        if pulls.len() < 100 {
            if matching.len() != 1 || matching[0] != scope.pr_number {
                return Err(PolicyError::new(
                    "Another target PR shares the transfer head, or the PR is no longer open.",
                    75,
                ));
            }
            return Ok(());
        }
    }
    Err(PolicyError::new(
        "Transfer head exclusivity scan exceeded its bound.",
        75,
    ))
}

pub fn assert_transfer_compare(
    scope: &crate::ci_scope::PrCiScope,
    compare: &Value,
) -> PolicyResult<()> {
    let ahead = compare.get("ahead_by").and_then(Value::as_f64).unwrap_or(0.0);
    if field(compare, "status") != "ahead"
        || compare.get("behind_by").and_then(Value::as_f64) != Some(0.0)
        || ahead < 1.0
        || compare
            .get("merge_base_commit")
            .map(|commit| field(commit, "sha"))
            .unwrap_or("")
            != scope.base_sha
    {
        return Err(PolicyError::new(
            "Transfer source must include the current target tip; no protected branch refresh is allowed.",
            75,
        ));
    }
    Ok(())
}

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

pub fn verify_transfer_commit(
    scope: &crate::ci_scope::PrCiScope,
    write_sha: &str,
    pull: &Value,
    commit: &Value,
    snapshot: &Value,
    branch_policy: &Value,
) -> PolicyResult<()> {
    crate::ci_scope::pr_ci_scope_description(scope, branch_policy)?;
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    let commit_parents = commit.get("parents").and_then(Value::as_array);
    let snapshot_parents = snapshot.get("parents").and_then(Value::as_array);
    let valid = {
        let is_sha = |value: &str| {
            value.len() == 40
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        };
        is_sha(write_sha)
            && pull.is_object()
            && pull.get("number").and_then(Value::as_f64) == Some(scope.pr_number as f64)
            && field(pull, "state") == "closed"
            && pull.get("merged").and_then(Value::as_bool) == Some(true)
            && (crate::pr_preflight::is_managed_transfer_direction(
                pull,
                &scope.repository,
                branch_policy,
            ) || crate::pr_preflight::is_staged_transfer_direction(
                pull,
                &scope.repository,
                branch_policy,
            ))
            && field(base, "ref") == scope.target_branch
            && field(head, "sha") == scope.head_sha
            && field(pull, "merge_commit_sha") == write_sha
            && crate::status::parse_timestamp(field(pull, "merged_at")).is_some()
            && commit.is_object()
            && field(commit, "sha") == write_sha
            && commit_parents.map(Vec::len) == Some(1)
            && commit_parents
                .and_then(|parents| parents.first())
                .map(|parent| field(parent, "sha"))
                == Some(scope.base_sha.as_str())
            && snapshot.is_object()
            && field(snapshot, "sha") == scope.merge_sha
            && snapshot_parents.map(Vec::len) == Some(2)
            && snapshot_parents
                .and_then(|parents| parents.first())
                .map(|parent| field(parent, "sha"))
                == Some(scope.base_sha.as_str())
            && snapshot_parents
                .and_then(|parents| parents.get(1))
                .map(|parent| field(parent, "sha"))
                == Some(scope.head_sha.as_str())
            && is_sha(
                snapshot
                    .get("tree")
                    .map(|tree| field(tree, "sha"))
                    .unwrap_or(""),
            )
            && commit
                .get("tree")
                .map(|tree| field(tree, "sha"))
                .unwrap_or("")
                == snapshot
                    .get("tree")
                    .map(|tree| field(tree, "sha"))
                    .unwrap_or("")
    };
    if !valid {
        return Err(PolicyError::new(
            "Transfer write does not match the authorized squash snapshot.",
            65,
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferWriteError {
    Pending(String),
    Fatal(PolicyError),
}

impl From<PolicyError> for TransferWriteError {
    fn from(error: PolicyError) -> Self {
        TransferWriteError::Fatal(error)
    }
}

fn pending(message: &str) -> TransferWriteError {
    TransferWriteError::Pending(message.to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn verify_recorded_transfer_write(
    reader: &dyn GithubRead,
    repository: &str,
    target_branch: &str,
    write_sha: &str,
    pr_number: u64,
    head_sha: &str,
    control_repository: &str,
    now_ms: i64,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> Result<crate::ci_scope::PrCiScope, TransferWriteError> {
    let fatal = |message: &str| PolicyError::new(message, 65);
    let prefix = format!("repos/{repository}");
    let read = |path: String| {
        reader
            .get(&path)
            .map_err(|error| TransferWriteError::Fatal(PolicyError::new(error.message, 65)))
    };
    let pull = read(format!("{prefix}/pulls/{pr_number}"))?;
    let merged_at = crate::status::parse_timestamp(
        pull.get("merged_at").and_then(Value::as_str).unwrap_or(""),
    );
    let statuses = read(format!("{prefix}/commits/{write_sha}/status"))?;
    let context = transfer_receipt_context(target_branch, branch_policy)?;
    let receipt = authority.latest_attested(
        &statuses,
        &crate::status::Subject {
            repository: repository.to_string(),
            sha: write_sha.to_string(),
            context: context.clone(),
        },
        None,
    );
    let description = crate::status::StatusAuthority::original_status_description(
        receipt.as_ref().unwrap_or(&Value::Null),
    );
    let marker = regex::Regex::new(r"^transfer-v1=([0-9a-f]{40})$")
        .expect("transfer marker")
        .captures(&description)
        .and_then(|captures| captures.get(1).map(|item| item.as_str().to_string()));
    let run_url = receipt
        .as_ref()
        .and_then(|receipt| receipt.get("target_url"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let run_id = crate::ci_evidence::trusted_control_run_id(run_url, control_repository);
    let attempt = crate::status::StatusAuthority::run_attempt(
        receipt.as_ref().unwrap_or(&Value::Null),
    );
    let receipt_success = receipt
        .as_ref()
        .and_then(|receipt| receipt.get("state"))
        .and_then(Value::as_str)
        == Some("success");
    if !receipt_success || marker.is_none() || run_id.is_none() || attempt != Some(1) {
        if merged_at.is_some_and(|merged| merged <= now_ms && now_ms - merged < 300_000) {
            return Err(pending("Transfer merge receipt is not yet available."));
        }
        return Err(TransferWriteError::Fatal(fatal(
            "Managed transfer lacks a signed merge receipt.",
        )));
    }
    let run_id = run_id.unwrap_or(0);
    let run = read(format!("repos/{control_repository}/actions/runs/{run_id}"))?;
    let actor = run.get("actor").unwrap_or(&Value::Null);
    let triggering = run.get("triggering_actor").unwrap_or(&Value::Null);
    let stable = crate::policy::branch_names(branch_policy)?.stable;
    if !run.is_object()
        || run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(control_repository)
        || run.get("id").and_then(Value::as_f64) != Some(run_id as f64)
        || run.get("run_attempt").and_then(Value::as_f64) != Some(1.0)
        || field(&run, "path") != TRANSFER_WORKFLOW_PATH
        || field(&run, "head_branch") != stable
        || field(&run, "event") != "workflow_dispatch"
        || field(actor, "type") != "User"
        || actor.get("id").and_then(Value::as_f64).unwrap_or(0.0) < 1.0
        || actor.get("id").and_then(Value::as_f64) != triggering.get("id").and_then(Value::as_f64)
    {
        return Err(TransferWriteError::Fatal(fatal(
            "Transfer receipt does not identify a fresh manual administrator run.",
        )));
    }
    if ["queued", "in_progress", "waiting", "pending"].contains(&field(&run, "status")) {
        return Err(pending("Transfer publisher is still running."));
    }
    let commit = read(format!("{prefix}/git/commits/{write_sha}"))?;
    let parent = commit
        .get("parents")
        .and_then(Value::as_array)
        .filter(|parents| parents.len() == 1)
        .and_then(|parents| parents.first())
        .and_then(|parent| parent.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let scope = crate::ci_scope::PrCiScope {
        repository: repository.to_string(),
        pr_number,
        target_branch: target_branch.to_string(),
        base_sha: parent.to_string(),
        head_sha: head_sha.to_string(),
        merge_sha: marker.clone().unwrap_or_default(),
    };
    let snapshot = read(format!("{prefix}/git/commits/{}", scope.merge_sha))?;
    verify_transfer_commit(&scope, write_sha, &pull, &commit, &snapshot, branch_policy)?;
    if crate::pr_preflight::is_staged_transfer_direction(&pull, repository, branch_policy) {
        let reference = pull
            .get("head")
            .and_then(|head| head.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let preparation = verify_staged_transfer_proof(
            reader,
            &scope,
            reference,
            run_id,
            run_url,
            branch_policy,
            authority,
        )?;
        let workbook_paths = vec![TRANSFER_WORKFLOW_PATH.to_string()];
        let options = VerifiedCiEvidenceOptions {
            control_repository,
            target_repository: repository,
            target_sha: head_sha,
            workflow_paths: &workbook_paths,
            run_attempts: 1,
            ..Default::default()
        };
        let verified = crate::ci_evidence::has_verified_control_status(
            reader,
            &preparation.statuses,
            TRANSFER_PREPARATION_CONTEXT,
            &options,
            contract,
            branch_policy,
            authority,
            &mut |_| {},
        )?;
        if merged_at.is_some_and(|merged| preparation.created_at > merged) || !verified {
            return Err(TransferWriteError::Fatal(fatal(
                "Staged transfer preparation is not independently verified.",
            )));
        }
    }
    let receipt_at = crate::status::parse_timestamp(
        receipt
            .as_ref()
            .and_then(|receipt| receipt.get("created_at"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let gate_context = transfer_gate_context(target_branch, contract, branch_policy)?;
    let gate_statuses = read(format!("{prefix}/commits/{}/status", scope.merge_sha))?;
    let gate = authority.latest_attested(
        &gate_statuses,
        &crate::status::Subject {
            repository: repository.to_string(),
            sha: scope.merge_sha.clone(),
            context: gate_context.clone(),
        },
        None,
    );
    let gate_at = crate::status::parse_timestamp(
        gate.as_ref()
            .and_then(|gate| gate.get("created_at"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    );
    let gate_valid = gate.as_ref().is_some_and(|gate| {
        gate.get("state").and_then(Value::as_str) == Some("success")
            && crate::status::StatusAuthority::run_attempt(gate) == Some(1)
            && crate::status::StatusAuthority::original_status_description(gate)
                == crate::ci_scope::pr_ci_scope_description(&scope, branch_policy)
                    .unwrap_or_default()
            && gate.get("target_url").and_then(Value::as_str) == Some(run_url)
    });
    if receipt_at.is_none()
        || merged_at.is_none()
        || receipt_at.unwrap_or(0) < merged_at.unwrap_or(0)
        || !gate_valid
        || gate_at.is_none()
        || gate_at.unwrap_or(i64::MAX) > merged_at.unwrap_or(0)
    {
        return Err(TransferWriteError::Fatal(fatal(
            "Transfer write lacks the exact pre-merge CI gate.",
        )));
    }
    for (response, status_context, sha) in [
        (&statuses, context.as_str(), write_sha),
        (&gate_statuses, gate_context.as_str(), scope.merge_sha.as_str()),
    ] {
        let workflow_paths = vec![TRANSFER_WORKFLOW_PATH.to_string()];
        let options = VerifiedCiEvidenceOptions {
            control_repository,
            target_repository: repository,
            target_sha: sha,
            workflow_paths: &workflow_paths,
            run_attempts: 1,
            ..Default::default()
        };
        if !crate::ci_evidence::has_verified_control_status(
            reader,
            response,
            status_context,
            &options,
            contract,
            branch_policy,
            authority,
            &mut |_| {},
        )? {
            return Err(TransferWriteError::Fatal(fatal(
                "Transfer gate or receipt publisher is not verified.",
            )));
        }
    }
    Ok(scope)
}

pub fn assert_transfer_ready(
    scope: &crate::ci_scope::PrCiScope,
    expected: &str,
    pull: &Value,
    title_fingerprint: &str,
    staging_ref: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let title = pull
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace(['\r', '\n'], " ");
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    let direction_ok = if staging_ref.is_empty() {
        crate::pr_preflight::is_managed_transfer_direction(
            pull,
            &scope.repository,
            branch_policy,
        )
    } else {
        crate::pr_preflight::is_staged_transfer_direction(
            pull,
            &scope.repository,
            branch_policy,
        ) && field(head, "ref") == staging_ref
    };
    if crate::ci_scope::pr_ci_scope_description(scope, branch_policy)? != expected
        || !pull.is_object()
        || pull.get("number").and_then(Value::as_f64) != Some(scope.pr_number as f64)
        || !direction_ok
        || field(base, "ref") != scope.target_branch
        || field(pull, "state") != "open"
        || pull.get("draft").and_then(Value::as_bool) != Some(false)
        || pull.get("mergeable").and_then(Value::as_bool) != Some(true)
        || matches!(field(pull, "mergeable_state"), "behind" | "dirty")
        || field(base, "sha") != scope.base_sha
        || field(head, "sha") != scope.head_sha
        || title.is_empty()
        || (!title_fingerprint.is_empty()
            && crate::policy::pr_title_fingerprint(&title) != title_fingerprint)
    {
        return Err(PolicyError::new(
            "Authorized transfer snapshot or PR title changed, or PR is not ready.",
            75,
        ));
    }
    let trusted = crate::private_ci::evaluate_pr_trust(pull, &scope.head_sha)
        .map(|decision| decision.trusted)
        .unwrap_or(false);
    if !trusted {
        return Err(PolicyError::new(
            "Transfer PR author is not trusted for central CI.",
            77,
        ));
    }
    Ok(title)
}

#[allow(clippy::too_many_arguments)]
pub fn revoke_transfer_head_gate(
    reader: &dyn GithubRead,
    repository: &str,
    head_sha: &str,
    target_branch: &str,
    snapshot: &str,
    run_url: &str,
    publish: &dyn Fn(&str, &str, &str, &str) -> PolicyResult<()>,
    is_revocation_required: bool,
    wait: &mut dyn FnMut(u64),
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<()> {
    let context = transfer_gate_context(target_branch, contract, branch_policy)?;
    let path = format!("repos/{repository}/commits/{head_sha}/status");
    let mut has_revoked_gate = false;
    for attempt in 0..5 {
        let response = reader
            .get(&path)
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let latest = crate::ci_evidence::latest_ci_status(&response, &context)
            .unwrap_or(Value::Null);
        if field(&latest, "target_url") == run_url && !latest.is_null() {
            if !authority.validate(
                &latest,
                &crate::status::Subject {
                    repository: repository.to_string(),
                    sha: head_sha.to_string(),
                    context: context.clone(),
                },
                None,
            ) || crate::status::StatusAuthority::run_attempt(&latest) != Some(1)
                || crate::status::StatusAuthority::original_status_description(&latest)
                    != snapshot
            {
                return Err(PolicyError::new(
                    "Refusing to revoke a mismatched transfer head gate.",
                    75,
                ));
            }
            match field(&latest, "state") {
                "failure" => return Ok(()),
                "success" => {}
                _ => {
                    return Err(PolicyError::new(
                        "Unexpected transfer head gate state.",
                        75,
                    ))
                }
            }
            if !has_revoked_gate {
                publish(head_sha, &context, "failure", snapshot)?;
                has_revoked_gate = true;
            }
        } else {
            if !is_revocation_required && !has_revoked_gate {
                return Ok(());
            }
            if field(&latest, "state") == "success" {
                return Err(PolicyError::new(
                    "A different publisher owns the active target gate.",
                    75,
                ));
            }
        }
        if attempt < 4 {
            wait(1_000);
        }
    }
    Err(PolicyError::new(
        "Could not confirm withdrawal of the temporary transfer head gate.",
        75,
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferCleanupScope {
    pub head_sha: String,
    pub snapshot: String,
    pub target_branch: String,
}

pub fn parse_transfer_cleanup_scope(
    run_attempt: &str,
    head_sha: &str,
    snapshot: &str,
    target_branch: &str,
) -> PolicyResult<TransferCleanupScope> {
    let valid_snapshot = snapshot.len() == "scope-v1=".len() + 43
        && snapshot.starts_with("scope-v1=")
        && snapshot["scope-v1=".len()..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    if run_attempt != "1" || !is_sha(head_sha) || !valid_snapshot {
        return Err(PolicyError::new("Invalid transfer cleanup scope.", 75));
    }
    Ok(TransferCleanupScope {
        head_sha: head_sha.to_string(),
        snapshot: snapshot.to_string(),
        target_branch: target_branch.to_string(),
    })
}

pub fn lease_push_args(repository: &str, reference: &str, head_sha: &str) -> Vec<String> {
    let lease_ref = format!("refs/heads/{reference}");
    vec![
        "-c".to_string(),
        "credential.helper=".to_string(),
        "-c".to_string(),
        "credential.helper=!gh auth git-credential".to_string(),
        "push".to_string(),
        format!("--force-with-lease={lease_ref}:{head_sha}"),
        format!("https://github.com/{repository}.git"),
        format!(":{lease_ref}"),
    ]
}

pub fn delete_staged_transfer_ref_with_lease(
    repository: &str,
    reference: &str,
    head_sha: &str,
    token: &str,
) -> PolicyResult<()> {
    let output = std::process::Command::new("git")
        .args(lease_push_args(repository, reference, head_sha))
        .env("GH_TOKEN", token)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|_| PolicyError::new("Could not safely delete the merged staging ref.", 75))?;
    if !output.status.success() {
        return Err(PolicyError::new(
            "Could not safely delete the merged staging ref.",
            75,
        ));
    }
    Ok(())
}

pub fn is_transfer_candidate(pull: &Value, repository: &str, branch_policy: &Value) -> bool {
    let Ok(names) = branch_names(branch_policy) else {
        return false;
    };
    if !pull.is_object()
        || field(pull, "state") != "open"
        || pull.get("draft").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    let source = names.role_of(field(head, "ref"));
    let target = names.role_of(field(base, "ref"));
    matches!(
        (source, target),
        (Some("development"), Some("stable")) | (Some("stable"), Some("development"))
    ) && pull
        .get("head")
        .and_then(|head| head.get("repo"))
        .and_then(|repo| repo.get("full_name"))
        .and_then(Value::as_str)
        == Some(repository)
        && pull
            .get("base")
            .and_then(|base| base.get("repo"))
            .and_then(|repo| repo.get("full_name"))
            .and_then(Value::as_str)
            == Some(repository)
}

pub fn resolve_transfer_pr_number(
    reader: &dyn GithubRead,
    repository: &str,
    requested: u64,
    branch_policy: &Value,
) -> PolicyResult<u64> {
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new("Invalid cross-branch PR number.", 65));
    }
    if requested > 0 {
        let pull = reader
            .get(&format!("repos/{repository}/pulls/{requested}"))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let number = pull.get("number").and_then(Value::as_f64).unwrap_or(0.0);
        if !is_transfer_candidate(&pull, repository, branch_policy)
            || number != requested as f64
        {
            return Err(PolicyError::new(
                "The specified PR is not an open, non-draft same-repository main/dev transfer.",
                75,
            ));
        }
        return Ok(requested);
    }
    let owner = repository.split('/').next().unwrap_or("");
    let names = branch_names(branch_policy)?;
    let mut candidates = BTreeSet::new();
    for (source, target) in [
        (names.development.clone(), names.stable.clone()),
        (names.stable.clone(), names.development.clone()),
    ] {
        let query = format!(
            "state=open&head={}&base={}&per_page=100",
            encode_component(&format!("{owner}:{source}")),
            encode_component(&target)
        );
        let pulls = reader
            .get(&format!("repos/{repository}/pulls?{query}"))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let Some(pulls) = pulls.as_array().filter(|pulls| pulls.len() < 100) else {
            return Err(PolicyError::new(
                "Cross-branch PR discovery is incomplete; specify the exact PR.",
                75,
            ));
        };
        for pull in pulls {
            if !is_transfer_candidate(pull, repository, branch_policy) {
                continue;
            }
            let number = pull.get("number").and_then(Value::as_f64).unwrap_or(0.0);
            if number < 1.0 || number.fract() != 0.0 {
                return Err(PolicyError::new(
                    "Cross-branch PR discovery returned an invalid number.",
                    75,
                ));
            }
            candidates.insert(number as u64);
        }
    }
    match candidates.len() {
        0 => Err(PolicyError::new(
            "No open main/dev transfer PR exists; create one before authorization.",
            75,
        )),
        1 => Ok(*candidates.iter().next().unwrap_or(&0)),
        _ => Err(PolicyError::new(
            "Multiple cross-branch PRs exist; specify the exact PR number.",
            75,
        )),
    }
}

pub struct TransferCleanupInputs<'a> {
    pub repository: &'a str,
    pub head_sha: &'a str,
    pub target_branch: &'a str,
    pub snapshot: &'a str,
    pub run_url: &'a str,
    pub staging_ref: &'a str,
    pub pr_number: u64,
    pub run_id: u64,
    pub original_pr: u64,
    pub original_head: &'a str,
    pub cleanup_token: &'a str,
    pub branch_write_token: &'a str,
    pub run_attempt: &'a str,
}

#[allow(clippy::too_many_arguments)]
pub fn run_transfer_cleanup(
    reader: &dyn GithubRead,
    inputs: &TransferCleanupInputs<'_>,
    publish: &dyn Fn(&str, &str, &str, &str) -> PolicyResult<()>,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<()> {
    parse_transfer_cleanup_scope(
        inputs.run_attempt,
        inputs.head_sha,
        inputs.snapshot,
        inputs.target_branch,
    )?;
    revoke_transfer_head_gate(
        reader,
        inputs.repository,
        inputs.head_sha,
        inputs.target_branch,
        inputs.snapshot,
        inputs.run_url,
        publish,
        false,
        &mut |_| {},
        contract,
        branch_policy,
        authority,
    )?;
    if inputs.staging_ref.is_empty() {
        return Ok(());
    }
    let cleanup_client = crate::github::GithubClient::from_env(inputs.cleanup_token);
    let writer = |method: &str, path: &str, body: Option<&Value>| {
        cleanup_client
            .request(method, path, body)
            .map_err(|error| PolicyError::new(error.message, 75))
    };
    crate::transfer_intent::close_unused_staged_transfer(
        reader,
        &writer,
        inputs.repository,
        inputs.pr_number,
        inputs.head_sha,
        inputs.staging_ref,
        inputs.run_id,
        inputs.run_url,
        branch_policy,
        authority,
    )?;
    let delete = |repository: &str, reference: &str, head: &str| {
        delete_staged_transfer_ref_with_lease(
            repository,
            reference,
            head,
            inputs.branch_write_token,
        )
    };
    let delete_ref = if inputs.branch_write_token.is_empty() {
        None
    } else {
        Some(&delete as &dyn Fn(&str, &str, &str) -> PolicyResult<()>)
    };
    crate::transfer_intent::cleanup_merged_staged_transfer_ref(
        reader,
        inputs.repository,
        inputs.pr_number,
        inputs.head_sha,
        inputs.staging_ref,
        inputs.target_branch,
        inputs.original_pr,
        inputs.original_head,
        inputs.run_id,
        inputs.run_url,
        delete_ref,
        branch_policy,
        authority,
    )?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferExecutionEnvironment {
    pub stage: String,
    pub repository: String,
    pub control_repository: String,
    pub head_sha: String,
    pub pr_number: u64,
    pub snapshot: String,
    pub promotion_path: String,
    pub staging_ref: String,
    pub is_confirmed: bool,
    pub run_id: u64,
}

pub fn parse_transfer_execution_environment(
    stage: &str,
    values: &std::collections::BTreeMap<String, String>,
    stable_branch: &str,
) -> PolicyResult<TransferExecutionEnvironment> {
    let value = |key: &str| values.get(key).cloned().unwrap_or_default();
    let repository = value("REPOSITORY");
    let control_repository = value("GITHUB_REPOSITORY");
    let pr_number = value("PR_NUMBER").parse::<u64>().unwrap_or(0);
    let run_id = value("GITHUB_RUN_ID").parse::<u64>().unwrap_or(0);
    let is_confirmed = value("OPERATOR_CONFIRMED") == "true";
    if !matches!(stage, "prepare" | "execute" | "cleanup")
        || control_repository != "fongap-labs/action-worker"
        || value("GITHUB_REF") != format!("refs/heads/{stable_branch}")
        || value("GITHUB_EVENT_NAME") != "workflow_dispatch"
        || value("OPERATION") != "transfer"
        || (stage != "prepare" && !is_confirmed)
        || pr_number < 1
    {
        return Err(PolicyError::new(
            "Transfer execution requires a fresh trusted manual workflow.",
            75,
        ));
    }
    Ok(TransferExecutionEnvironment {
        stage: stage.to_string(),
        repository,
        control_repository,
        head_sha: value("SOURCE_SHA"),
        pr_number,
        snapshot: value("TRANSFER_SNAPSHOT"),
        promotion_path: value("PROMOTION_PATH").trim().to_string(),
        staging_ref: value("TRANSFER_STAGING_REF"),
        is_confirmed,
        run_id,
    })
}

#[allow(clippy::too_many_arguments)]
pub fn publish_transfer_status(
    authority: &StatusAuthority,
    client: &crate::github::GithubClient,
    repository: &str,
    sha: &str,
    context: &str,
    state: &str,
    description: &str,
    run_url: &str,
    attempt: &str,
) -> PolicyResult<()> {
    let signed = authority.sign(
        &crate::status::CommitStatus {
            repository: repository.to_string(),
            sha: sha.to_string(),
            state: state.to_string(),
            context: context.to_string(),
            description: description.to_string(),
            target_url: run_url.to_string(),
        },
        attempt,
    )?;
    let mut body = serde_json::json!({
        "state": state,
        "context": context,
        "description": signed
    });
    if !run_url.is_empty() {
        body["target_url"] = serde_json::json!(run_url);
    }
    client
        .request(
            "POST",
            &format!("repos/{repository}/statuses/{sha}"),
            Some(&body),
        )
        .map_err(|error| PolicyError::new(error.message, 65))?;
    Ok(())
}

pub fn is_automatic_bootstrap_transfer_invocation(
    event_name: &str,
    dispatch_run_id: u64,
    dispatch_run_attempt: u64,
    authorization_run_attempt: u64,
) -> bool {
    event_name == "workflow_dispatch"
        && dispatch_run_id > 0
        && dispatch_run_attempt == 1
        && authorization_run_attempt == 1
}

pub fn is_github_actions_bot(value: &Value) -> bool {
    value.get("login").and_then(Value::as_str) == Some("github-actions[bot]")
        && value.get("type").and_then(Value::as_str) == Some("Bot")
        && value.get("id").and_then(Value::as_u64).is_some_and(|id| id > 0)
}

pub fn is_same_github_actions_bot(left: &Value, right: &Value) -> bool {
    is_github_actions_bot(left)
        && is_github_actions_bot(right)
        && left.get("id").and_then(Value::as_u64) == right.get("id").and_then(Value::as_u64)
}

/// Shared write transport; callers must first verify branch-specific admission.
pub fn squash_managed_pull(
    run: &dyn Fn(&[String], &str) -> PolicyResult<String>,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    token: &str,
) -> PolicyResult<String> {
    if !crate::is_repository_name(repository) || pr_number < 1 || !is_sha(head_sha) {
        return Err(PolicyError::new(
            "Invalid immutable squash merge identity.",
            64,
        ));
    }
    if token.is_empty() {
        return Err(PolicyError::new("Scoped merge write token required.", 77));
    }
    let args = vec![
        "api".to_string(),
        "--method".to_string(),
        "PUT".to_string(),
        format!("repos/{repository}/pulls/{pr_number}/merge"),
        "-f".to_string(),
        format!("sha={head_sha}"),
        "-f".to_string(),
        "merge_method=squash".to_string(),
    ];
    let output = run(&args, token)?;
    let result: Value = serde_json::from_str(&output).unwrap_or(Value::Null);
    let sha = result.get("sha").and_then(Value::as_str).unwrap_or("");
    if result.get("merged").and_then(Value::as_bool) != Some(true) || !is_sha(sha) {
        return Err(PolicyError::new(
            "GitHub did not confirm the immutable-head squash merge.",
            75,
        ));
    }
    Ok(sha.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::BTreeMap;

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
    fn transfer_writes_must_match_the_authorized_squash_snapshot() {
        let scope = crate::ci_scope::PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        };
        let write = "d".repeat(40);
        let tree = "e".repeat(40);
        let pull = json!({
            "number": 7,
            "state": "closed",
            "merged": true,
            "merge_commit_sha": write,
            "merged_at": "2026-01-01T00:00:00Z",
            "base": {"ref": "main", "repo": {"full_name": scope.repository}},
            "head": {"sha": scope.head_sha, "ref": "aw-transfer/dev/8/1", "repo": {"full_name": scope.repository}}
        });
        let commit = json!({"sha": write, "tree": {"sha": tree}, "parents": [{"sha": scope.base_sha}]});
        let snapshot = json!({
            "sha": scope.merge_sha,
            "tree": {"sha": tree},
            "parents": [{"sha": scope.base_sha}, {"sha": scope.head_sha}]
        });
        let policy = policy();
        assert!(verify_transfer_commit(&scope, &write, &pull, &commit, &snapshot, &policy).is_ok());
        let wrong_parent = json!({
            "sha": scope.merge_sha,
            "tree": {"sha": tree},
            "parents": [{"sha": scope.head_sha}, {"sha": scope.base_sha}]
        });
        assert!(verify_transfer_commit(&scope, &write, &pull, &commit, &wrong_parent, &policy).is_err());
        let mut stale = pull.clone();
        stale["head"]["sha"] = json!("f".repeat(40));
        assert!(verify_transfer_commit(&scope, &write, &stale, &commit, &snapshot, &policy).is_err());
    }

    fn authority() -> StatusAuthority {
        StatusAuthority::new(
            crate::status::Migration::from_policy(&json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        )
    }

    #[test]
    fn transfer_pr_discovery_requires_exactly_one_candidate() {
        use crate::github::GithubError;
        struct Reader(BTreeMap<String, Value>);
        impl GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, GithubError> {
                self.0.get(path).cloned().ok_or_else(|| GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }
        let repository = "fongap-labs/example";
        let candidate = json!({
            "number": 7,
            "state": "open",
            "draft": false,
            "head": {"ref": "dev", "repo": {"full_name": repository}},
            "base": {"ref": "main", "repo": {"full_name": repository}}
        });
        let reader = Reader(BTreeMap::from([
            (
                format!("repos/{repository}/pulls?state=open&head=fongap-labs%3Adev&base=main&per_page=100"),
                json!([candidate]),
            ),
            (
                format!("repos/{repository}/pulls?state=open&head=fongap-labs%3Amain&base=dev&per_page=100"),
                json!([]),
            ),
            (
                format!("repos/{repository}/pulls/7"),
                candidate,
            ),
        ]));
        let policy = policy();
        assert_eq!(resolve_transfer_pr_number(&reader, repository, 0, &policy).unwrap(), 7);
        assert_eq!(resolve_transfer_pr_number(&reader, repository, 7, &policy).unwrap(), 7);
        assert!(resolve_transfer_pr_number(&reader, repository, 8, &policy).is_err());
        assert!(resolve_transfer_pr_number(&reader, "invalid", 0, &policy).is_err());
    }

    #[test]
    fn execution_requires_a_trusted_manual_dispatch() {
        let values = std::collections::BTreeMap::from([
            ("REPOSITORY".to_string(), "fongap-labs/example".to_string()),
            ("GITHUB_REPOSITORY".to_string(), "fongap-labs/action-worker".to_string()),
            ("GITHUB_REF".to_string(), "refs/heads/main".to_string()),
            ("GITHUB_EVENT_NAME".to_string(), "workflow_dispatch".to_string()),
            ("OPERATION".to_string(), "transfer".to_string()),
            ("PR_NUMBER".to_string(), "7".to_string()),
            ("GITHUB_RUN_ID".to_string(), "42".to_string()),
        ]);
        assert!(parse_transfer_execution_environment("prepare", &values, "main").is_ok());
        assert!(parse_transfer_execution_environment("execute", &values, "main").is_err());
        let mut confirmed = values.clone();
        confirmed.insert("OPERATOR_CONFIRMED".to_string(), "true".to_string());
        assert!(parse_transfer_execution_environment("execute", &confirmed, "main").is_ok());
        for (key, value) in [
            ("GITHUB_REPOSITORY", "other/repo"),
            ("GITHUB_REF", "refs/heads/dev"),
            ("GITHUB_EVENT_NAME", "pull_request"),
            ("OPERATION", "merge"),
            ("PR_NUMBER", "0"),
        ] {
            let mut invalid = confirmed.clone();
            invalid.insert(key.to_string(), value.to_string());
            assert!(parse_transfer_execution_environment("execute", &invalid, "main").is_err(), "{key}");
        }
        assert!(parse_transfer_execution_environment("other", &confirmed, "main").is_err());
    }

    #[test]
    fn squash_merges_are_immutable_and_confirmed() {
        let head = "a".repeat(40);
        let merged = "b".repeat(40);
        let run = |args: &[String], token: &str| {
            assert_eq!(token, "token");
            assert_eq!(args[3], "repos/fongap-labs/action-worker/pulls/7/merge");
            assert_eq!(args[5], format!("sha={head}"));
            Ok(json!({"merged": true, "sha": merged}).to_string())
        };
        assert_eq!(
            squash_managed_pull(&run, "fongap-labs/action-worker", 7, &head, "token").unwrap(),
            merged
        );
        let unconfirmed = |_: &[String], _: &str| Ok(json!({"merged": false}).to_string());
        assert!(squash_managed_pull(&unconfirmed, "fongap-labs/action-worker", 7, &head, "token").is_err());
        assert!(squash_managed_pull(&run, "fongap-labs/action-worker", 0, &head, "token").is_err());
        assert!(squash_managed_pull(&run, "fongap-labs/action-worker", 7, "main", "token").is_err());
        assert!(squash_managed_pull(&run, "fongap-labs/action-worker", 7, &head, "").is_err());
    }

    #[test]
    fn automatic_bootstrap_requires_one_exact_dispatch() {
        assert!(is_automatic_bootstrap_transfer_invocation("workflow_dispatch", 1, 1, 1));
        for (event, run, dispatch_attempt, auth_attempt) in [
            ("push", 1, 1, 1),
            ("workflow_dispatch", 0, 1, 1),
            ("workflow_dispatch", 1, 2, 1),
            ("workflow_dispatch", 1, 1, 2),
        ] {
            assert!(!is_automatic_bootstrap_transfer_invocation(event, run, dispatch_attempt, auth_attempt));
        }
        let bot = json!({"login": "github-actions[bot]", "type": "Bot", "id": 7});
        assert!(is_github_actions_bot(&bot));
        assert!(is_same_github_actions_bot(&bot, &bot));
        assert!(!is_same_github_actions_bot(&bot, &json!({"login": "github-actions[bot]", "type": "Bot", "id": 8})));
        assert!(!is_github_actions_bot(&json!({"login": "dependabot[bot]", "type": "Bot", "id": 7})));
    }

    #[test]
    fn the_staging_ref_is_deleted_only_with_an_exact_lease() {
        let head = "a".repeat(40);
        let args = lease_push_args("fongap-labs/action-worker", "aw-transfer/dev/7/42", &head);
        assert_eq!(
            args[5],
            format!("--force-with-lease=refs/heads/aw-transfer/dev/7/42:{head}")
        );
        assert_eq!(args[7], ":refs/heads/aw-transfer/dev/7/42");
        assert!(args[6].ends_with("fongap-labs/action-worker.git"));
    }

    #[test]
    fn cleanup_scope_requires_the_first_attempt_and_a_signed_snapshot() {
        let head = "a".repeat(40);
        let snapshot = format!("scope-v1={}", "A".repeat(43));
        assert_eq!(
            parse_transfer_cleanup_scope("1", &head, &snapshot, "main")
                .unwrap()
                .head_sha,
            head
        );
        for (attempt, sha, value) in [
            ("2", head.as_str(), snapshot.as_str()),
            ("1", "main", snapshot.as_str()),
            ("1", head.as_str(), "scope-v1=short"),
            ("1", head.as_str(), "other"),
        ] {
            assert!(parse_transfer_cleanup_scope(attempt, sha, value, "main").is_err());
        }
    }

    #[test]
    fn a_foreign_gate_is_left_untouched() {
        use crate::github::GithubError;
        struct Reader;
        impl GithubRead for Reader {
            fn get(&self, _path: &str) -> Result<Value, GithubError> {
                Ok(json!({"statuses": []}))
            }
        }
        let published = std::cell::Cell::new(0);
        let publish = |_: &str, _: &str, _: &str, _: &str| {
            published.set(published.get() + 1);
            Ok(())
        };
        revoke_transfer_head_gate(
            &Reader,
            "fongap-labs/action-worker",
            &"a".repeat(40),
            "main",
            "scope",
            "https://github.com/fongap-labs/action-worker/actions/runs/1",
            &publish,
            false,
            &mut |_| {},
            &contract(),
            &policy(),
            &authority(),
        )
        .unwrap();
        assert_eq!(published.get(), 0);
    }

    #[test]
    fn transfer_readiness_binds_snapshot_title_and_author() {
        let scope = crate::ci_scope::PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        };
        let policy = policy();
        let expected = crate::ci_scope::pr_ci_scope_description(&scope, &policy).unwrap();
        let pull = json!({
            "number": 7,
            "title": "feat: transfer",
            "state": "open",
            "draft": false,
            "mergeable": true,
            "mergeable_state": "clean",
            "author_association": "MEMBER",
            "base": {"ref": "main", "sha": scope.base_sha, "repo": {"full_name": scope.repository}},
            "head": {"ref": "dev", "sha": scope.head_sha, "repo": {"full_name": scope.repository}}
        });
        let fingerprint = crate::policy::pr_title_fingerprint("feat: transfer");
        assert_eq!(
            assert_transfer_ready(&scope, &expected, &pull, &fingerprint, "", &policy).unwrap(),
            "feat: transfer"
        );
        let mut draft = pull.clone();
        draft["draft"] = json!(true);
        assert!(assert_transfer_ready(&scope, &expected, &draft, "", "", &policy).is_err());
        let mut behind = pull.clone();
        behind["mergeable_state"] = json!("behind");
        assert!(assert_transfer_ready(&scope, &expected, &behind, "", "", &policy).is_err());
        assert!(
            assert_transfer_ready(&scope, &expected, &pull, &"0".repeat(64), "", &policy).is_err()
        );
        let mut untrusted = pull.clone();
        untrusted["author_association"] = json!("CONTRIBUTOR");
        assert_eq!(
            assert_transfer_ready(&scope, &expected, &untrusted, "", "", &policy)
                .unwrap_err()
                .code,
            77
        );
    }

    #[test]
    fn bootstrap_protocol_constants_have_one_source() {
        assert_eq!(
            MERGE_GROUP_BOOTSTRAP_PATH,
            ".github/workflows/notify-action-worker.yml"
        );
        assert_eq!(
            MERGE_GROUP_BOOTSTRAP_REQUEST_MARKER,
            "<!-- action-worker:merge-group-bootstrap-request:v1 -->"
        );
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
