//! Authorized branch transfer intents.

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};

pub const MERGE_GROUP_BOOTSTRAP_PATH: &str = ".github/workflows/notify-action-worker.yml";
const MODES: [&str; 5] = [
    "source-tree",
    "merge-tree",
    "private-docs-tree",
    "merge-group-bootstrap-tree",
    "no-change",
];
const STAGE_MESSAGE_PREFIX: &str =
    "chore(transfer): stage authorized branch transfer\n\n按已授权的分支流转意图生成验证快照。\n\n";
const LEGACY_STAGE_MESSAGE_PREFIX: &str = "Action Worker authorized transfer\n\n";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferIntent {
    pub repository: String,
    pub pr_number: u64,
    pub target_branch: String,
    pub base_sha: String,
    pub source_sha: String,
    pub tree_sha: String,
    pub basis_sha: String,
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub promotion_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub promotion_blob_sha: Option<String>,
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub fn validate_transfer_intent(
    value: &Value,
    branch_policy: &Value,
) -> PolicyResult<TransferIntent> {
    let object = value.as_object();
    let mode = object
        .map(|_| text(value, "mode"))
        .unwrap_or("");
    let is_bootstrap = mode == "merge-group-bootstrap-tree";
    let promotion_path = text(value, "promotionPath").to_string();
    let promotion_blob_sha = text(value, "promotionBlobSha").to_string();
    let target_branch = text(value, "targetBranch").to_string();
    let repository = text(value, "repository").to_string();
    let shas = ["baseSha", "sourceSha", "treeSha", "basisSha"]
        .iter()
        .all(|key| is_sha(text(value, key)));
    // Authorized transfer intents target the declared stable branch only.
    let target_managed = parse_branch_policy(branch_policy)?
        .get(&repository, &target_branch)
        .is_some_and(|record| record.is_default());
    let pr_number = value.get("prNumber").and_then(Value::as_u64).unwrap_or(0);
    if object.is_none()
        || !crate::is_repository_name(&repository)
        || pr_number < 1
        || !target_managed
        || !MODES.contains(&mode)
        || !shas
        || (if is_bootstrap {
            promotion_path != MERGE_GROUP_BOOTSTRAP_PATH
                || !is_sha(&promotion_blob_sha)
                || text(value, "basisSha") != text(value, "sourceSha")
        } else {
            value.get("promotionPath").is_some() || value.get("promotionBlobSha").is_some()
        })
    {
        return Err(PolicyError::new("Invalid managed transfer intent.", 75));
    }
    Ok(TransferIntent {
        repository,
        pr_number,
        target_branch,
        base_sha: text(value, "baseSha").to_string(),
        source_sha: text(value, "sourceSha").to_string(),
        tree_sha: text(value, "treeSha").to_string(),
        basis_sha: text(value, "basisSha").to_string(),
        mode: mode.to_string(),
        promotion_path: is_bootstrap.then_some(promotion_path),
        promotion_blob_sha: is_bootstrap.then_some(promotion_blob_sha),
    })
}

pub fn source_branch_of(
    repository: &str,
    target: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    if parse_branch_policy(branch_policy)?
        .get(repository, target)
        .is_none()
    {
        return Err(PolicyError::new(
            "Invalid managed transfer target branch.",
            65,
        ));
    }
    Err(PolicyError::new(
        "Managed branch transfers are not supported.",
        65,
    ))
}

pub fn transfer_intent_description(
    intent: &TransferIntent,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let value = validate_transfer_intent(
        &serde_json::to_value(intent).unwrap_or(Value::Null),
        branch_policy,
    )?;
    let fields = if value.mode == "merge-group-bootstrap-tree" {
        json!([
            "action-worker-transfer-intent-v2",
            value.repository,
            value.pr_number,
            value.target_branch,
            value.base_sha,
            value.source_sha,
            value.basis_sha,
            value.mode,
            value.promotion_path,
            value.promotion_blob_sha
        ])
    } else {
        json!([
            "action-worker-transfer-intent-v1",
            value.repository,
            value.pr_number,
            value.target_branch,
            value.base_sha,
            value.source_sha,
            value.tree_sha,
            value.mode,
            if value.mode == "merge-tree" { String::new() } else { value.basis_sha }
        ])
    };
    let digest = Sha256::digest(serde_json::to_string(&fields).unwrap_or_default().as_bytes());
    Ok(format!(
        "intent-v1={}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest)
    ))
}

pub fn transfer_stage_ref(
    intent: &TransferIntent,
    run_id: u64,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let value = validate_transfer_intent(
        &serde_json::to_value(intent).unwrap_or(Value::Null),
        branch_policy,
    )?;
    if run_id < 1 || value.mode == "no-change" {
        return Err(PolicyError::new("Invalid staging run or empty transfer.", 75));
    }
    Ok(format!(
        "aw-transfer/{}/{}/{run_id}",
        source_branch_of(&value.repository, &value.target_branch, branch_policy)?,
        value.pr_number
    ))
}

pub fn transfer_stage_message(
    intent: &TransferIntent,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let value = validate_transfer_intent(
        &serde_json::to_value(intent).unwrap_or(Value::Null),
        branch_policy,
    )?;
    Ok(format!(
        "{STAGE_MESSAGE_PREFIX}{}",
        serde_json::to_string(&value).unwrap_or_default()
    ))
}

pub fn intent_from_stage_commit(
    commit: &Value,
    branch_policy: &Value,
) -> PolicyResult<TransferIntent> {
    let message = text(commit, "message");
    let remainder = [STAGE_MESSAGE_PREFIX, LEGACY_STAGE_MESSAGE_PREFIX]
        .iter()
        .find_map(|prefix| message.strip_prefix(prefix))
        .ok_or_else(|| {
            PolicyError::new("Staged transfer commit message is not an authorized intent.", 75)
        })?;
    let value: Value = serde_json::from_str(remainder).map_err(|_| {
        PolicyError::new("Staged transfer commit message is not an authorized intent.", 75)
    })?;
    validate_transfer_intent(&value, branch_policy)
}

pub enum TransferPlan<'a> {
    Direct(&'a crate::ci_scope::PrCiScope),
    Intent(&'a TransferIntent),
}

pub fn transfer_plan_description(
    plan: &TransferPlan<'_>,
    branch_policy: &Value,
) -> PolicyResult<String> {
    match plan {
        TransferPlan::Direct(scope) => {
            crate::ci_scope::pr_ci_scope_description(scope, branch_policy)
        }
        TransferPlan::Intent(intent) => transfer_intent_description(intent, branch_policy),
    }
}

pub fn commit_tree(sha: &str, value: &Value) -> PolicyResult<String> {
    let tree = value
        .get("tree")
        .and_then(|tree| tree.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if value.get("sha").and_then(Value::as_str) != Some(sha) || !is_sha(tree) {
        return Err(PolicyError::new(
            "Transfer commit tree is not independently verified.",
            75,
        ));
    }
    Ok(tree.to_string())
}

pub fn merge_tree(scope: &crate::ci_scope::PrCiScope, value: &Value) -> PolicyResult<String> {
    let parents = value.get("parents").and_then(Value::as_array);
    if !value.is_object()
        || parents.map(Vec::len) != Some(2)
        || parents
            .and_then(|items| items.first())
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            != Some(scope.base_sha.as_str())
        || parents
            .and_then(|items| items.get(1))
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            != Some(scope.head_sha.as_str())
    {
        return Err(PolicyError::new(
            "Transfer merge tree has unexpected parents.",
            75,
        ));
    }
    commit_tree(&scope.merge_sha, value)
}

pub fn is_ancestor_comparison(compare: &Value, ancestor: &str) -> bool {
    let ahead = compare.get("ahead_by").and_then(Value::as_u64);
    let status = compare.get("status").and_then(Value::as_str).unwrap_or("");
    compare.is_object()
        && compare.get("behind_by").and_then(Value::as_u64) == Some(0)
        && ahead.is_some()
        && ((status == "ahead" && ahead.unwrap_or(0) > 0)
            || (status == "identical" && ahead == Some(0)))
        && compare
            .get("merge_base_commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            == Some(ancestor)
}

pub fn verify_stage_commit(
    intent: &TransferIntent,
    sha: &str,
    commit: &Value,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let tree = commit_tree(sha, commit)?;
    let parents = commit.get("parents").and_then(Value::as_array);
    if tree != intent.tree_sha
        || !commit.is_object()
        || parents.map(Vec::len) != Some(1)
        || parents
            .and_then(|items| items.first())
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            != Some(intent.base_sha.as_str())
        || text(commit, "message").trim_end() != transfer_stage_message(intent, branch_policy)?
    {
        return Err(PolicyError::new(
            "Staging commit does not match the authorized target parent and tree.",
            75,
        ));
    }
    Ok(())
}

pub fn verify_intent_objects(
    reader: &dyn crate::github::GithubRead,
    intent: &TransferIntent,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let value = validate_transfer_intent(
        &serde_json::to_value(intent).unwrap_or(Value::Null),
        branch_policy,
    )?;
    let prefix = format!("repos/{}", value.repository);
    let read = |path: String| {
        reader
            .get(&path)
            .map_err(|error| PolicyError::new(error.message, 75))
    };
    let base_tree = commit_tree(
        &value.base_sha,
        &read(format!("{prefix}/git/commits/{}", value.base_sha))?,
    )?;
    let source_tree = commit_tree(
        &value.source_sha,
        &read(format!("{prefix}/git/commits/{}", value.source_sha))?,
    )?;
    let basis = read(format!("{prefix}/git/commits/{}", value.basis_sha))?;
    match value.mode.as_str() {
        "source-tree" => {
            if commit_tree(&value.basis_sha, &basis)? != base_tree
                || source_tree != value.tree_sha
                || !is_ancestor_comparison(
                    &read(format!(
                        "{prefix}/compare/{}...{}",
                        value.basis_sha, value.source_sha
                    ))?,
                    &value.basis_sha,
                )
            {
                return Err(PolicyError::new(
                    "Staged transfer source tree no longer proves the target content baseline.",
                    75,
                ));
            }
        }
        "merge-tree" => {
            let scope = crate::ci_scope::PrCiScope {
                repository: value.repository.clone(),
                pr_number: value.pr_number,
                target_branch: value.target_branch.clone(),
                base_sha: value.base_sha.clone(),
                head_sha: value.source_sha.clone(),
                merge_sha: value.basis_sha.clone(),
            };
            if merge_tree(&scope, &basis)? != value.tree_sha {
                return Err(PolicyError::new(
                    "Staged transfer does not match the integrated merge tree.",
                    75,
                ));
            }
        }
        "private-docs-tree" | "merge-group-bootstrap-tree" => {
            return Err(PolicyError::new(
                "Transfer mode is not yet migrated to Rust.",
                75,
            ))
        }
        _ => {
            return Err(PolicyError::new(
                "An empty transfer must never create a staging commit.",
                75,
            ))
        }
    }
    if base_tree == value.tree_sha && value.mode != "merge-group-bootstrap-tree" {
        return Err(PolicyError::new(
            "Staged transfer has no content change.",
            75,
        ));
    }
    Ok(())
}

pub const TRANSFER_PREPARATION_CONTEXT: &str = "Transfer Preparation";

#[derive(Debug, Clone)]
pub struct StagedTransferProof {
    pub intent: TransferIntent,
    pub created_at: i64,
    pub statuses: Value,
}

pub fn verify_staged_transfer_proof(
    reader: &dyn crate::github::GithubRead,
    scope: &crate::ci_scope::PrCiScope,
    reference: &str,
    run_id: u64,
    run_url: &str,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
) -> PolicyResult<StagedTransferProof> {
    let prefix = format!("repos/{}", scope.repository);
    let read = |path: String| {
        reader
            .get(&path)
            .map_err(|error| PolicyError::new(error.message, 75))
    };
    let commit = read(format!("{prefix}/git/commits/{}", scope.head_sha))?;
    let intent = intent_from_stage_commit(&commit, branch_policy)?;
    if intent.repository != scope.repository
        || intent.target_branch != scope.target_branch
        || intent.base_sha != scope.base_sha
        || intent.pr_number == scope.pr_number
        || transfer_stage_ref(&intent, run_id, branch_policy)? != reference
    {
        return Err(PolicyError::new(
            "Staged transfer scope does not match the original intent.",
            75,
        ));
    }
    verify_stage_commit(&intent, &scope.head_sha, &commit, branch_policy)?;
    verify_intent_objects(reader, &intent, branch_policy)?;
    let merge = read(format!("{prefix}/git/commits/{}", scope.merge_sha))?;
    if merge_tree(scope, &merge)? != intent.tree_sha {
        return Err(PolicyError::new(
            "Staged PR merge tree differs from the authorized intent.",
            75,
        ));
    }
    let statuses = read(format!("{prefix}/commits/{}/status", scope.head_sha))?;
    let proof = authority.latest_attested(
        &statuses,
        &crate::status::Subject {
            repository: scope.repository.clone(),
            sha: scope.head_sha.clone(),
            context: TRANSFER_PREPARATION_CONTEXT.to_string(),
        },
        None,
    );
    let created_at = proof
        .as_ref()
        .and_then(|proof| proof.get("created_at"))
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    let valid = proof.as_ref().is_some_and(|proof| {
        proof.get("state").and_then(Value::as_str) == Some("success")
            && crate::status::StatusAuthority::original_status_description(proof)
                == transfer_intent_description(&intent, branch_policy).unwrap_or_default()
            && proof.get("target_url").and_then(Value::as_str) == Some(run_url)
            && crate::status::StatusAuthority::run_attempt(proof) == Some(1)
            && created_at.is_some()
    });
    if !valid {
        return Err(PolicyError::new(
            "Missing signed preparation proof from the current authorized transfer.",
            75,
        ));
    }
    Ok(StagedTransferProof {
        intent,
        created_at: created_at.unwrap_or(0),
        statuses,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StagedTransferCleanupResult {
    Deleted,
    AlreadyAbsent,
    NotMerged,
    ScopeMismatch,
    HeadChanged,
    OpenPullReference,
    WriteUnavailable,
}

fn optional(
    reader: &dyn crate::github::GithubRead,
    path: &str,
) -> PolicyResult<Option<Value>> {
    match reader.get(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is_missing() => Ok(None),
        Err(error) => Err(PolicyError::new(error.message, 75)),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn cleanup_merged_staged_transfer_ref(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    reference: &str,
    target_branch: &str,
    original_pr_number: u64,
    original_head_sha: &str,
    run_id: u64,
    run_url: &str,
    delete_ref: Option<&dyn Fn(&str, &str, &str) -> PolicyResult<()>>,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
) -> PolicyResult<StagedTransferCleanupResult> {
    let names = parse_branch_policy(branch_policy)?;
    if !crate::is_repository_name(repository)
        || pr_number < 1
        || !is_sha(head_sha)
        || !names.is_default(repository, target_branch)
        || original_pr_number < 1
        || original_pr_number == pr_number
        || !is_sha(original_head_sha)
        || run_id < 1
    {
        return Err(PolicyError::new(
            "Invalid staged transfer cleanup scope.",
            65,
        ));
    }
    let prefix = format!("repos/{repository}");
    let pull = reader
        .get(&format!("{prefix}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let merge_sha = pull
        .get("merge_commit_sha")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !pull.is_object()
        || pull.get("number").and_then(Value::as_f64) != Some(pr_number as f64)
        || text(&pull, "state") != "closed"
        || pull.get("merged").and_then(Value::as_bool) != Some(true)
        || text(&pull, "merged_at").is_empty()
        || !is_sha(merge_sha)
    {
        return Ok(StagedTransferCleanupResult::NotMerged);
    }
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    if !crate::pr_preflight::is_staged_transfer_direction(&pull, repository, branch_policy)
        || text(head, "ref") != reference
        || text(head, "sha") != head_sha
        || text(base, "ref") != target_branch
    {
        return Ok(StagedTransferCleanupResult::ScopeMismatch);
    }
    let commit = reader
        .get(&format!("{prefix}/git/commits/{head_sha}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let intent = intent_from_stage_commit(&commit, branch_policy)?;
    if intent.repository != repository
        || intent.target_branch != target_branch
        || intent.pr_number != original_pr_number
        || intent.source_sha != original_head_sha
        || transfer_stage_ref(&intent, run_id, branch_policy)? != reference
    {
        return Ok(StagedTransferCleanupResult::ScopeMismatch);
    }
    verify_stage_commit(&intent, head_sha, &commit, branch_policy)?;
    verify_intent_objects(reader, &intent, branch_policy)?;
    let statuses = reader
        .get(&format!("{prefix}/commits/{head_sha}/status"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let proof = authority.latest_attested(
        &statuses,
        &crate::status::Subject {
            repository: repository.to_string(),
            sha: head_sha.to_string(),
            context: TRANSFER_PREPARATION_CONTEXT.to_string(),
        },
        None,
    );
    let created_at = proof
        .as_ref()
        .and_then(|proof| proof.get("created_at"))
        .and_then(Value::as_str)
        .and_then(crate::status::parse_timestamp);
    let valid = proof.as_ref().is_some_and(|proof| {
        proof.get("state").and_then(Value::as_str) == Some("success")
            && crate::status::StatusAuthority::original_status_description(proof)
                == transfer_intent_description(&intent, branch_policy).unwrap_or_default()
            && proof.get("target_url").and_then(Value::as_str) == Some(run_url)
            && crate::status::StatusAuthority::run_attempt(proof) == Some(1)
            && created_at.is_some()
    });
    if !valid {
        return Err(PolicyError::new(
            "Merged staging ref lacks the current signed preparation proof.",
            75,
        ));
    }
    let ref_path = format!("{prefix}/git/ref/heads/{reference}");
    let Some(current) = optional(reader, &ref_path)? else {
        return Ok(StagedTransferCleanupResult::AlreadyAbsent);
    };
    if text(&current, "ref") != format!("refs/heads/{reference}")
        || current
            .get("object")
            .and_then(|object| object.get("sha"))
            .and_then(Value::as_str)
            != Some(head_sha)
    {
        return Ok(StagedTransferCleanupResult::HeadChanged);
    }
    for page in 1..=10 {
        let pulls = reader
            .get(&format!(
                "repos/{repository}/pulls?state=open&per_page=100&page={page}"
            ))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let pulls = pulls.as_array().ok_or_else(|| {
            PolicyError::new("Open pull request references could not be verified.", 75)
        })?;
        for pull in pulls {
            let head = pull.get("head").filter(|value| value.is_object());
            let base = pull.get("base").filter(|value| value.is_object());
            let (Some(head), Some(base)) = (head, base) else {
                return Err(PolicyError::new(
                    "Open pull request references could not be verified.",
                    75,
                ));
            };
            if text(head, "ref") == reference || text(base, "ref") == reference {
                return Ok(StagedTransferCleanupResult::OpenPullReference);
            }
        }
        if pulls.len() < 100 {
            break;
        }
        if page == 10 {
            return Err(PolicyError::new(
                "Open pull request reference scan exceeded its bound.",
                75,
            ));
        }
    }
    let Some(delete_ref) = delete_ref else {
        return Ok(StagedTransferCleanupResult::WriteUnavailable);
    };
    delete_ref(repository, reference, head_sha)?;
    Ok(StagedTransferCleanupResult::Deleted)
}

pub type TransferWriter<'a> =
    &'a dyn Fn(&str, &str, Option<&Value>) -> PolicyResult<Value>;
pub type TransferPublisher<'a> = &'a dyn Fn(&str, &str, &str, &str) -> PolicyResult<()>;

#[derive(Debug, Clone)]
pub struct StagedTransfer {
    pub scope: crate::ci_scope::PrCiScope,
    pub reference: String,
    pub intent: TransferIntent,
}

#[allow(clippy::too_many_arguments)]
pub fn create_staged_transfer(
    reader: &dyn crate::github::GithubRead,
    writer: TransferWriter<'_>,
    publish: TransferPublisher<'_>,
    intent: &TransferIntent,
    title: &str,
    run_id: u64,
    assert_current: &dyn Fn() -> PolicyResult<()>,
    wait: &mut dyn FnMut(u64),
    branch_policy: &Value,
    approved_template: &str,
) -> PolicyResult<StagedTransfer> {
    let mut staged = intent.clone();
    verify_intent_objects(reader, &staged, branch_policy)?;
    assert_current()?;
    let prefix = format!("repos/{}", staged.repository);
    let reference = transfer_stage_ref(&staged, run_id, branch_policy)?;
    let ref_path = format!("{prefix}/git/ref/heads/{reference}");
    if optional(reader, &ref_path)?.is_some() {
        return Err(PolicyError::new(
            "Transfer staging ref already exists; never overwrite a prior run.",
            75,
        ));
    }
    if staged.mode == "merge-group-bootstrap-tree" {
        let tree_sha = crate::bootstrap::materialize_merge_group_bootstrap_tree(
            reader,
            writer,
            &staged,
            approved_template,
        )?;
        staged.tree_sha = tree_sha;
        verify_intent_objects(reader, &staged, branch_policy)?;
        assert_current()?;
    }
    let commit = writer(
        "POST",
        &format!("{prefix}/git/commits"),
        Some(&serde_json::json!({
            "message": transfer_stage_message(&staged, branch_policy)?,
            "tree": staged.tree_sha,
            "parents": [staged.base_sha]
        })),
    )?;
    let sha = commit.get("sha").and_then(Value::as_str).unwrap_or("");
    if !is_sha(sha) {
        return Err(PolicyError::new("No staging commit was returned.", 75));
    }
    verify_stage_commit(&staged, sha, &commit, branch_policy)?;
    assert_current()?;
    writer(
        "POST",
        &format!("{prefix}/git/refs"),
        Some(&serde_json::json!({"ref": format!("refs/heads/{reference}"), "sha": sha})),
    )?;
    publish(
        sha,
        TRANSFER_PREPARATION_CONTEXT,
        "success",
        &transfer_intent_description(&staged, branch_policy)?,
    )?;
    let mut pr_number = 0u64;
    let outcome = (|| -> PolicyResult<StagedTransfer> {
        let pull = writer(
            "POST",
            &format!("{prefix}/pulls"),
            Some(&serde_json::json!({
                "title": title,
                "head": reference,
                "base": staged.target_branch,
                "body": format!(
                    "Authorized transfer from original PR #{}. Controller run {run_id}. Dedicated staging; ordinary governance cannot merge this branch.",
                    staged.pr_number
                )
            })),
        )?;
        pr_number = pull.get("number").and_then(Value::as_f64).unwrap_or(0.0) as u64;
        let head_sha = pull
            .get("head")
            .and_then(|head| head.get("sha"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if pr_number < 1
            || !crate::pr_preflight::is_staged_transfer_direction(&pull, &staged.repository, branch_policy)
            || !pull.is_object()
            || head_sha != sha
        {
            return Err(PolicyError::new(
                "Staged PR creation did not return the expected identity.",
                75,
            ));
        }
        for attempt in 0..10 {
            let scope = crate::ci_scope::read_current_staged_transfer_scope(
                reader,
                &staged.repository,
                pr_number,
                sha,
                &reference,
                branch_policy,
            )?;
            if let Some(scope) = scope {
                let merge = reader
                    .get(&format!("{prefix}/git/commits/{}", scope.merge_sha))
                    .map_err(|error| PolicyError::new(error.message, 75))?;
                if scope.base_sha != staged.base_sha || merge_tree(&scope, &merge)? != staged.tree_sha {
                    return Err(PolicyError::new(
                        "Staged PR snapshot changed during creation.",
                        75,
                    ));
                }
                assert_current()?;
                return Ok(StagedTransfer {
                    scope,
                    reference: reference.clone(),
                    intent: staged.clone(),
                });
            }
            if attempt < 9 {
                wait(2_000);
            }
        }
        Err(PolicyError::new(
            "Staged PR merge snapshot is not ready.",
            75,
        ))
    })();
    match outcome {
        Ok(result) => Ok(result),
        Err(error) => {
            if pr_number > 0 {
                if let Ok(pull) = reader.get(&format!("{prefix}/pulls/{pr_number}")) {
                    let head = pull.get("head").unwrap_or(&Value::Null);
                    if text(&pull, "state") == "open"
                        && text(head, "ref") == reference
                        && text(head, "sha") == sha
                        && crate::pr_preflight::is_staged_transfer_direction(
                            &pull,
                            &staged.repository,
                            branch_policy,
                        )
                    {
                        let _ = writer(
                            "PATCH",
                            &format!("{prefix}/pulls/{pr_number}"),
                            Some(&serde_json::json!({"state": "closed"})),
                        );
                    }
                }
            }
            Err(error)
        }
    }
}

pub fn close_original_transfer(
    reader: &dyn crate::github::GithubRead,
    writer: TransferWriter<'_>,
    intent: &TransferIntent,
    merged_sha: &str,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let prefix = format!("repos/{}", intent.repository);
    let pull = reader
        .get(&format!("{prefix}/pulls/{}", intent.pr_number))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let target = reader
        .get(&format!("{prefix}/branches/{}", intent.target_branch))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    if text(&pull, "state") == "open"
        && crate::pr_preflight::is_managed_transfer_direction(
            &pull,
            &intent.repository,
            branch_policy,
        )
        && pull.get("head").map(|head| text(head, "sha")).unwrap_or("") == intent.source_sha
        && pull.get("base").map(|base| text(base, "ref")).unwrap_or("") == intent.target_branch
        && target.get("commit").map(|commit| text(commit, "sha")).unwrap_or("") == merged_sha
    {
        writer(
            "PATCH",
            &format!("{prefix}/pulls/{}", intent.pr_number),
            Some(&serde_json::json!({"state": "closed"})),
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn close_unused_staged_transfer(
    reader: &dyn crate::github::GithubRead,
    writer: TransferWriter<'_>,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    reference: &str,
    run_id: u64,
    run_url: &str,
    branch_policy: &Value,
    authority: &crate::status::StatusAuthority,
) -> PolicyResult<()> {
    let prefix = format!("repos/{repository}");
    let pull = reader
        .get(&format!("{prefix}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let head = pull.get("head").unwrap_or(&Value::Null);
    if pull.get("number").and_then(Value::as_f64) != Some(pr_number as f64)
        || !crate::pr_preflight::is_staged_transfer_direction(&pull, repository, branch_policy)
        || text(head, "sha") != head_sha
        || text(head, "ref") != reference
    {
        return Err(PolicyError::new(
            "Refusing cleanup of a different staging PR.",
            75,
        ));
    }
    match text(&pull, "state") {
        "closed" => return Ok(()),
        "open" => {}
        _ => return Err(PolicyError::new("Invalid staged PR state.", 75)),
    }
    let commit = reader
        .get(&format!("{prefix}/git/commits/{head_sha}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let intent = intent_from_stage_commit(&commit, branch_policy)?;
    if intent.repository != repository
        || intent.target_branch != pull.get("base").map(|base| text(base, "ref")).unwrap_or("")
        || transfer_stage_ref(&intent, run_id, branch_policy)? != reference
    {
        return Err(PolicyError::new(
            "Refusing cleanup outside the current staging intent.",
            75,
        ));
    }
    verify_stage_commit(&intent, head_sha, &commit, branch_policy)?;
    let statuses = reader
        .get(&format!("{prefix}/commits/{head_sha}/status"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let proof = authority.latest_attested(
        &statuses,
        &crate::status::Subject {
            repository: repository.to_string(),
            sha: head_sha.to_string(),
            context: TRANSFER_PREPARATION_CONTEXT.to_string(),
        },
        None,
    );
    let valid = proof.as_ref().is_some_and(|proof| {
        proof.get("state").and_then(Value::as_str) == Some("success")
            && crate::status::StatusAuthority::original_status_description(proof)
                == transfer_intent_description(&intent, branch_policy).unwrap_or_default()
            && crate::status::StatusAuthority::run_attempt(proof) == Some(1)
            && proof.get("target_url").and_then(Value::as_str) == Some(run_url)
    });
    if !valid {
        return Err(PolicyError::new(
            "Refusing cleanup of an unsigned staging PR.",
            75,
        ));
    }
    writer(
        "PATCH",
        &format!("{prefix}/pulls/{pr_number}"),
        Some(&serde_json::json!({"state": "closed"})),
    )?;
    Ok(())
}

#[derive(Debug, Clone)]
pub enum TransferReadPlan {
    Direct {
        scope: crate::ci_scope::PrCiScope,
        title: String,
    },
    Staged {
        intent: TransferIntent,
        title: String,
    },
    Noop {
        intent: TransferIntent,
        title: String,
    },
}

impl TransferReadPlan {
    pub fn description(&self, branch_policy: &Value) -> PolicyResult<String> {
        match self {
            TransferReadPlan::Direct { scope, .. } => {
                crate::ci_scope::pr_ci_scope_description(scope, branch_policy)
            }
            TransferReadPlan::Staged { intent, .. } | TransferReadPlan::Noop { intent, .. } => {
                transfer_intent_description(intent, branch_policy)
            }
        }
    }

    pub fn mode(&self) -> &str {
        match self {
            TransferReadPlan::Direct { .. } => "direct",
            TransferReadPlan::Staged { .. } => "staged",
            TransferReadPlan::Noop { .. } => "noop",
        }
    }

    pub fn title(&self) -> &str {
        match self {
            TransferReadPlan::Direct { title, .. }
            | TransferReadPlan::Staged { title, .. }
            | TransferReadPlan::Noop { title, .. } => title,
        }
    }
}

fn read_required(reader: &dyn crate::github::GithubRead, path: &str) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| PolicyError::new(error.message, 75))
}

fn find_source_tree_anchor(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    source_sha: &str,
    target_tree: &str,
) -> PolicyResult<Option<String>> {
    let prefix = format!("repos/{repository}");
    for page in 1..=5 {
        let rows = read_required(
            reader,
            &format!("{prefix}/commits?sha={source_sha}&per_page=100&page={page}"),
        )?;
        let rows = rows
            .as_array()
            .ok_or_else(|| PolicyError::new("Source history is not readable.", 75))?;
        for row in rows {
            if !row.is_object() {
                return Err(PolicyError::new("Invalid source history entry.", 75));
            }
            let sha = row.get("sha").and_then(Value::as_str).unwrap_or("");
            let tree = row
                .get("commit")
                .and_then(|commit| commit.get("tree"))
                .and_then(|tree| tree.get("sha"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !is_sha(sha) || !is_sha(tree) {
                return Err(PolicyError::new("Incomplete source history entry.", 75));
            }
            if tree != target_tree {
                continue;
            }
            let commit = read_required(reader, &format!("{prefix}/git/commits/{sha}"))?;
            let compare = read_required(reader, &format!("{prefix}/compare/{sha}...{source_sha}"))?;
            if commit_tree(sha, &commit)? != target_tree
                || !is_ancestor_comparison(&compare, sha)
            {
                return Err(PolicyError::new(
                    "Source tree anchor is not an ancestor of the locked source.",
                    75,
                ));
            }
            return Ok(Some(sha.to_string()));
        }
        if rows.len() < 100 {
            return Ok(None);
        }
    }
    Ok(None)
}

/// Plan from live protected refs, not from a caller-selected tree or a stale PR diff.
pub fn read_transfer_plan(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
    source_sha: &str,
    promotion_path: Option<&str>,
    branch_policy: &Value,
    approved_template: &str,
) -> PolicyResult<TransferReadPlan> {
    let prefix = format!("repos/{repository}");
    if !crate::is_repository_name(repository) || pr_number < 1 || !is_sha(source_sha) {
        return Err(PolicyError::new("Invalid managed transfer request.", 75));
    }
    let repo = read_required(reader, &prefix)?;
    let parsed = parse_branch_policy(branch_policy)?;
    let stable = parsed.default_branch(repository).ok_or_else(|| {
        PolicyError::new("Transfer repository is not governed.", 75)
    })?;
    if !repo.is_object()
        || !repo.get("private").is_some_and(Value::is_boolean)
        || repo.get("default_branch").and_then(Value::as_str) != Some(stable)
        || repo.get("full_name").and_then(Value::as_str) != Some(repository)
    {
        return Err(PolicyError::new(
            "Transfer planning requires a managed downstream repository with known visibility.",
            75,
        ));
    }
    let pull = read_required(reader, &format!("{prefix}/pulls/{pr_number}"))?;
    let trusted = crate::private_ci::evaluate_pr_trust(&pull, source_sha)
        .map(|decision| decision.trusted)
        .unwrap_or(false);
    if !pull.is_object()
        || pull.get("number").and_then(Value::as_f64) != Some(pr_number as f64)
        || pull.get("state").and_then(Value::as_str) != Some("open")
        || pull.get("draft").and_then(Value::as_bool) != Some(false)
        || !crate::pr_preflight::is_managed_transfer_direction(&pull, repository, branch_policy)
        || pull
            .get("head")
            .and_then(|head| head.get("sha"))
            .and_then(Value::as_str)
            != Some(source_sha)
        || !trusted
    {
        return Err(PolicyError::new(
            "Original managed transfer PR is no longer admissible.",
            75,
        ));
    }
    let target_branch = pull
        .get("base")
        .and_then(|base| base.get("ref"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let target_role = parsed.get(repository, &target_branch);
    if !target_role.is_some_and(|record| record.is_default()) {
        return Err(PolicyError::new("Invalid managed target branch.", 75));
    }
    let title = pull
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace(['\r', '\n'], " ");
    let target = read_required(reader, &format!("{prefix}/branches/{target_branch}"))?;
    let source_branch = source_branch_of(repository, &target_branch, branch_policy)?;
    let source = read_required(reader, &format!("{prefix}/branches/{source_branch}"))?;
    let base_sha = target
        .get("commit")
        .and_then(|commit| commit.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if title.is_empty()
        || !is_sha(base_sha)
        || pull
            .get("base")
            .and_then(|base| base.get("sha"))
            .and_then(Value::as_str)
            != Some(base_sha)
        || source
            .get("commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            != Some(source_sha)
    {
        return Err(PolicyError::new("Original managed transfer refs changed.", 75));
    }
    let base_commit = read_required(reader, &format!("{prefix}/git/commits/{base_sha}"))?;
    let base_tree = commit_tree(base_sha, &base_commit)?;
    let source_commit = read_required(reader, &format!("{prefix}/git/commits/{source_sha}"))?;
    let source_tree = commit_tree(source_sha, &source_commit)?;
    let make_intent = |mode: &str, tree_sha: String, basis_sha: String| TransferIntent {
        repository: repository.to_string(),
        pr_number,
        target_branch: target_branch.clone(),
        base_sha: base_sha.to_string(),
        source_sha: source_sha.to_string(),
        tree_sha,
        basis_sha,
        mode: mode.to_string(),
        promotion_path: None,
        promotion_blob_sha: None,
    };
    if let Some(promotion_path) = promotion_path.filter(|path| !path.is_empty()) {
        if promotion_path != crate::bootstrap::MERGE_GROUP_BOOTSTRAP_PATH
            || repo.get("private").and_then(Value::as_bool) != Some(false)
            || !target_role.is_some_and(|record| record.is_default())
        {
            return Err(PolicyError::new(
                "Selected workflow promotion is not permitted for this transfer.",
                77,
            ));
        }
        // The bootstrap derivation is exercised by its own module; this plan
        // records the selected path and derives the blob through the reader.
        let derived = crate::bootstrap::derive_merge_group_bootstrap_tree(
            reader,
            repository,
            base_sha,
            source_sha,
            promotion_path,
            approved_template,
        )?;
        let mut intent = make_intent("merge-group-bootstrap-tree", base_tree, source_sha.to_string());
        intent.promotion_path = Some(promotion_path.to_string());
        intent.promotion_blob_sha = Some(derived.blob_sha);
        return Ok(TransferReadPlan::Staged { intent, title });
    }
    if repo.get("private").and_then(Value::as_bool) == Some(true) {
        return Err(PolicyError::new(
            "Private transfer planning is not yet migrated to Rust.",
            75,
        ));
    }
    if base_tree == source_tree {
        return Ok(TransferReadPlan::Noop {
            intent: make_intent("no-change", base_tree, source_sha.to_string()),
            title,
        });
    }
    let comparison = read_required(reader, &format!("{prefix}/compare/{base_sha}...{source_sha}"))?;
    if !comparison.is_object() {
        return Err(PolicyError::new(
            "Transfer comparison is unavailable.",
            75,
        ));
    }
    let ahead = comparison.get("ahead_by").and_then(Value::as_f64).unwrap_or(0.0);
    let behind = comparison.get("behind_by").and_then(Value::as_f64).unwrap_or(0.0);
    if comparison.get("status").and_then(Value::as_str) == Some("behind")
        && ahead == 0.0
        && behind > 0.0
        && comparison
            .get("merge_base_commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            == Some(source_sha)
    {
        return Ok(TransferReadPlan::Noop {
            intent: make_intent("no-change", base_tree, source_sha.to_string()),
            title,
        });
    }
    if comparison.get("status").and_then(Value::as_str) == Some("ahead")
        && is_ancestor_comparison(&comparison, base_sha)
    {
        let scope = crate::ci_scope::read_current_transfer_scope(
            reader,
            repository,
            pr_number,
            source_sha,
            branch_policy,
        )?
        .filter(|scope| scope.base_sha == base_sha)
        .ok_or_else(|| PolicyError::new("Direct transfer snapshot is not ready.", 75))?;
        return Ok(TransferReadPlan::Direct { scope, title });
    }
    if comparison.get("status").and_then(Value::as_str) != Some("diverged")
        || ahead < 1.0
        || behind < 1.0
        || !comparison
            .get("merge_base_commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            .is_some_and(is_sha)
    {
        return Err(PolicyError::new(
            "Transfer ancestry comparison is inconsistent.",
            75,
        ));
    }
    if let Some(anchor) = find_source_tree_anchor(reader, repository, source_sha, &base_tree)? {
        return Ok(TransferReadPlan::Staged {
            intent: make_intent("source-tree", source_tree, anchor),
            title,
        });
    }
    let mergeable = pull.get("mergeable").and_then(Value::as_bool) == Some(true);
    let state = pull
        .get("mergeable_state")
        .and_then(Value::as_str)
        .unwrap_or("");
    if mergeable && state != "dirty" {
        if let Some(scope) = crate::ci_scope::read_current_transfer_scope(
            reader,
            repository,
            pr_number,
            source_sha,
            branch_policy,
        )?
        .filter(|scope| scope.base_sha == base_sha)
        {
            let merge = read_required(reader, &format!("{prefix}/git/commits/{}", scope.merge_sha))?;
            let tree = merge_tree(&scope, &merge)?;
            if tree == base_tree {
                return Ok(TransferReadPlan::Noop {
                    intent: make_intent("no-change", tree, source_sha.to_string()),
                    title,
                });
            }
            return Ok(TransferReadPlan::Staged {
                intent: make_intent("merge-tree", tree, scope.merge_sha.clone()),
                title,
            });
        }
    }
    Err(PolicyError::new(
        "Diverged transfer has no verified common-content anchor or clean merge tree; reconcile content conflicts in a reviewed task branch.",
        75,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/action-worker": {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Transfer main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Transfer next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    fn intent() -> TransferIntent {
        TransferIntent {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            source_sha: "b".repeat(40),
            tree_sha: "c".repeat(40),
            basis_sha: "d".repeat(40),
            mode: "merge-tree".to_string(),
            promotion_path: None,
            promotion_blob_sha: None,
        }
    }

    #[test]
    fn descriptions_and_stage_refs_match_the_authority() {
        let intent = intent();
        assert_eq!(
            transfer_intent_description(&intent, &policy()).unwrap(),
            "intent-v1=lE6rJ2QP7yH1O7NU3cnarHFBULv2RI8o31YcuZH1mmo"
        );
        assert!(
            transfer_stage_ref(&intent, 42, &policy()).is_err(),
            "no managed transfer staging exists without a development branch"
        );
        let message = transfer_stage_message(&intent, &policy()).unwrap();
        assert!(message.contains("按已授权的分支流转意图生成验证快照。"));
        assert_eq!(
            intent_from_stage_commit(&json!({"message": message}), &policy()).unwrap(),
            intent
        );
        assert!(intent_from_stage_commit(&json!({"message": "other"}), &policy()).is_err());
    }

    #[test]
    fn commit_and_merge_trees_are_independently_verified() {
        let sha = "a".repeat(40);
        let tree = "c".repeat(40);
        assert_eq!(
            commit_tree(&sha, &json!({"sha": sha, "tree": {"sha": tree}})).unwrap(),
            tree
        );
        assert!(
            commit_tree(&sha, &json!({"sha": "b".repeat(40), "tree": {"sha": tree}})).is_err()
        );
        assert!(commit_tree(&sha, &json!({"sha": sha})).is_err());
        let scope = crate::ci_scope::PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: sha.clone(),
        };
        let merge = json!({
            "sha": sha,
            "tree": {"sha": tree},
            "parents": [{"sha": scope.base_sha}, {"sha": scope.head_sha}]
        });
        assert_eq!(merge_tree(&scope, &merge).unwrap(), tree);
        let wrong = json!({
            "sha": sha,
            "tree": {"sha": tree},
            "parents": [{"sha": scope.head_sha}, {"sha": scope.base_sha}]
        });
        assert!(merge_tree(&scope, &wrong).is_err());
    }

    #[test]
    fn ancestor_comparisons_require_a_zero_behind_ahead_base() {
        let ancestor = "a".repeat(40);
        assert!(is_ancestor_comparison(
            &json!({"behind_by": 0, "ahead_by": 2, "status": "ahead", "merge_base_commit": {"sha": ancestor}}),
            &ancestor
        ));
        assert!(is_ancestor_comparison(
            &json!({"behind_by": 0, "ahead_by": 0, "status": "identical", "merge_base_commit": {"sha": ancestor}}),
            &ancestor
        ));
        for invalid in [
            json!({"behind_by": 1, "ahead_by": 2, "status": "ahead", "merge_base_commit": {"sha": ancestor}}),
            json!({"behind_by": 0, "ahead_by": 0, "status": "ahead", "merge_base_commit": {"sha": ancestor}}),
            json!({"behind_by": 0, "ahead_by": 2, "status": "diverged", "merge_base_commit": {"sha": ancestor}}),
            json!({"behind_by": 0, "ahead_by": 2, "status": "ahead", "merge_base_commit": {"sha": "b".repeat(40)}}),
        ] {
            assert!(!is_ancestor_comparison(&invalid, &ancestor), "{invalid}");
        }
    }

    #[test]
    fn intent_objects_must_match_the_merge_snapshot() {
        use crate::github::GithubError;
        use std::collections::BTreeMap;
        struct FakeReader(BTreeMap<String, Value>);
        impl crate::github::GithubRead for FakeReader {
            fn get(&self, path: &str) -> Result<Value, GithubError> {
                self.0.get(path).cloned().ok_or_else(|| GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }
        let base = "a".repeat(40);
        let source = "b".repeat(40);
        let basis = "d".repeat(40);
        let tree = "c".repeat(40);
        let repository = "fongap-labs/action-worker";
        let intent = TransferIntent {
            repository: repository.to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: base.clone(),
            source_sha: source.clone(),
            tree_sha: tree.clone(),
            basis_sha: basis.clone(),
            mode: "merge-tree".to_string(),
            promotion_path: None,
            promotion_blob_sha: None,
        };
        let responses = BTreeMap::from([
            (
                format!("repos/{repository}/git/commits/{base}"),
                json!({"sha": base, "tree": {"sha": "e".repeat(40)}}),
            ),
            (
                format!("repos/{repository}/git/commits/{source}"),
                json!({"sha": source, "tree": {"sha": tree}}),
            ),
            (
                format!("repos/{repository}/git/commits/{basis}"),
                json!({"sha": basis, "tree": {"sha": tree}, "parents": [{"sha": base}, {"sha": source}]}),
            ),
        ]);
        assert!(verify_intent_objects(&FakeReader(responses), &intent, &policy()).is_ok());
        let empty = FakeReader(BTreeMap::new());
        assert!(verify_intent_objects(&empty, &intent, &policy()).is_err());
    }

    #[test]
    fn plan_descriptions_cover_direct_and_staged_plans() {
        let intent = intent();
        assert_eq!(
            transfer_plan_description(&TransferPlan::Intent(&intent), &policy()).unwrap(),
            transfer_intent_description(&intent, &policy()).unwrap()
        );
        let scope = crate::ci_scope::PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        };
        assert_eq!(
            transfer_plan_description(&TransferPlan::Direct(&scope), &policy()).unwrap(),
            crate::ci_scope::pr_ci_scope_description(&scope, &policy()).unwrap()
        );
    }

    #[test]
    fn stage_commits_must_match_tree_parent_and_message() {
        let intent = intent();
        let sha = "f".repeat(40);
        let message = transfer_stage_message(&intent, &policy()).unwrap();
        let commit = json!({
            "sha": sha,
            "tree": {"sha": intent.tree_sha},
            "parents": [{"sha": intent.base_sha}],
            "message": message
        });
        assert!(verify_stage_commit(&intent, &sha, &commit, &policy()).is_ok());
        for invalid in [
            json!({"sha": sha, "tree": {"sha": intent.tree_sha}, "parents": [], "message": transfer_stage_message(&intent, &policy()).unwrap()}),
            json!({"sha": sha, "tree": {"sha": intent.tree_sha}, "parents": [{"sha": "b".repeat(40)}], "message": transfer_stage_message(&intent, &policy()).unwrap()}),
            json!({"sha": sha, "tree": {"sha": "e".repeat(40)}, "parents": [{"sha": intent.base_sha}], "message": transfer_stage_message(&intent, &policy()).unwrap()}),
            json!({"sha": sha, "tree": {"sha": intent.tree_sha}, "parents": [{"sha": intent.base_sha}], "message": "other"}),
        ] {
            assert!(verify_stage_commit(&intent, &sha, &invalid, &policy()).is_err());
        }
    }

    #[test]
    fn staged_proof_fails_closed_without_authorized_objects() {
        struct Empty;
        impl crate::github::GithubRead for Empty {
            fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
                Err(crate::github::GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }
        let authority = crate::status::StatusAuthority::new(
            crate::status::Migration::from_policy(&json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        );
        let scope = crate::ci_scope::PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        };
        assert!(verify_staged_transfer_proof(
            &Empty,
            &scope,
            "aw-transfer/dev/8/42",
            42,
            "https://github.com/fongap-labs/action-worker/actions/runs/42",
            &policy(),
            &authority
        )
        .is_err());
    }

    #[test]
    fn invalid_intents_fail_closed() {
        for mutate in [
            |value: &mut TransferIntent| value.pr_number = 0,
            |value: &mut TransferIntent| value.base_sha = "main".to_string(),
            |value: &mut TransferIntent| value.mode = "unknown".to_string(),
            |value: &mut TransferIntent| value.target_branch = "next".to_string(),
            |value: &mut TransferIntent| value.promotion_path = Some("x".to_string()),
        ] {
            let mut value = intent();
            mutate(&mut value);
            assert!(
                validate_transfer_intent(&serde_json::to_value(value).unwrap(), &policy()).is_err()
            );
        }
        let bootstrap = json!({
            "repository": "fongap-labs/action-worker",
            "prNumber": 7,
            "targetBranch": "main",
            "baseSha": "a".repeat(40),
            "sourceSha": "b".repeat(40),
            "treeSha": "c".repeat(40),
            "basisSha": "b".repeat(40),
            "mode": "merge-group-bootstrap-tree",
            "promotionPath": MERGE_GROUP_BOOTSTRAP_PATH,
            "promotionBlobSha": "e".repeat(40)
        });
        assert!(validate_transfer_intent(&bootstrap, &policy()).is_ok());
    }
}
