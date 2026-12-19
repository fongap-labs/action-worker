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

pub type TransferWriter<'a> =
    &'a dyn Fn(&str, &str, Option<&Value>) -> PolicyResult<Value>;
pub type TransferPublisher<'a> = &'a dyn Fn(&str, &str, &str, &str) -> PolicyResult<()>;

#[derive(Debug, Clone)]
pub struct StagedTransfer {
    pub scope: crate::ci_scope::PrCiScope,
    pub reference: String,
    pub intent: TransferIntent,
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
