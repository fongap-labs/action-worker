//! Immutable CI scope receipts.
//!
//! The complete snapshot is represented by a fixed-length digest inside the
//! signed GitHub status description, so even the maximum signing key ID fits.

use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::policy::{branch_names, PolicyError, PolicyResult};
use crate::parse_queue_head;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrCiScope {
    pub repository: String,
    pub pr_number: u64,
    pub target_branch: String,
    pub base_sha: String,
    pub head_sha: String,
    pub merge_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeGroupCiScope {
    pub repository: String,
    pub target_branch: String,
    pub head_ref: String,
    pub base_sha: String,
    pub head_sha: String,
}

fn invalid(message: &str) -> PolicyError {
    PolicyError::new(message, 65)
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_fingerprint(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn digest(value: &Value) -> String {
    let text = serde_json::to_string(value).unwrap_or_default();
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(text.as_bytes()))
}

pub fn pr_ci_scope_description(
    scope: &PrCiScope,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let names = branch_names(branch_policy)?;
    if !crate::is_repository_name(&scope.repository)
        || scope.pr_number < 1
        || names.role_of(&scope.target_branch).is_none()
        || ![&scope.base_sha, &scope.head_sha, &scope.merge_sha]
            .iter()
            .all(|sha| is_sha(sha))
    {
        return Err(invalid("Invalid PR CI snapshot scope."));
    }
    Ok(format!(
        "scope-v1={}",
        digest(&json!([
            "action-worker-pr-ci-scope-v1",
            scope.repository.to_lowercase(),
            scope.pr_number,
            scope.target_branch,
            scope.base_sha,
            scope.head_sha,
            scope.merge_sha
        ]))
    ))
}

pub fn dev_governance_receipt(
    scope: &PrCiScope,
    title_fingerprint: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let names = branch_names(branch_policy)?;
    if names.role_of(&scope.target_branch) != Some("development")
        || !is_fingerprint(title_fingerprint)
    {
        return Err(invalid("Invalid dev governance receipt scope."));
    }
    Ok(format!(
        "dev-v1={}",
        digest(&json!([
            "dev-governance-v1",
            pr_ci_scope_description(scope, branch_policy)?,
            title_fingerprint
        ]))
    ))
}

pub fn next_governance_receipt(
    scope: &PrCiScope,
    title_fingerprint: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    let names = branch_names(branch_policy)?;
    if names.role_of(&scope.target_branch) != Some("beta") || !is_fingerprint(title_fingerprint) {
        return Err(invalid("Invalid next governance receipt scope."));
    }
    Ok(format!(
        "next-v1={}",
        digest(&json!([
            "next-governance-v1",
            pr_ci_scope_description(scope, branch_policy)?,
            title_fingerprint
        ]))
    ))
}

pub fn merge_group_ci_scope_description(scope: &MergeGroupCiScope) -> PolicyResult<String> {
    if !crate::is_repository_name(&scope.repository)
        || parse_queue_head(&scope.head_ref).map(|queue| queue.target_branch)
            != Some(scope.target_branch.as_str())
        || !is_sha(&scope.base_sha)
        || !is_sha(&scope.head_sha)
        || scope.base_sha == scope.head_sha
    {
        return Err(invalid("Invalid merge group CI scope."));
    }
    Ok(format!(
        "queue-v1={}",
        digest(&json!([
            "action-worker-merge-group-ci-scope-v1",
            scope.repository.to_lowercase(),
            scope.target_branch,
            scope.head_ref,
            scope.base_sha,
            scope.head_sha
        ]))
    ))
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

fn get_optional(
    reader: &dyn crate::github::GithubRead,
    path: &str,
) -> PolicyResult<Option<Value>> {
    match reader.get(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is_missing() => Ok(None),
        Err(error) => Err(PolicyError::new(error.message, 65)),
    }
}

fn get_required(reader: &dyn crate::github::GithubRead, path: &str) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| PolicyError::new(error.message, 65))
}

#[allow(clippy::too_many_arguments)]
pub fn read_pr_snapshot(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    is_direction_allowed: &dyn Fn(&Value) -> bool,
    is_transfer: bool,
) -> PolicyResult<Option<PrCiScope>> {
    if !crate::is_repository_name(repository) || pr_number < 1 || !is_sha(head_sha) {
        return Err(invalid("Invalid PR CI scope request."));
    }
    let pull = get_required(reader, &format!("repos/{repository}/pulls/{pr_number}"))?;
    let base = pull.get("base").unwrap_or(&Value::Null);
    let head = pull.get("head").unwrap_or(&Value::Null);
    let mismatched = pull.get("state").and_then(Value::as_str) != Some("open")
        || !is_direction_allowed(&pull)
        || head.get("sha").and_then(Value::as_str) != Some(head_sha)
        || !base.is_object()
        || base
            .get("repo")
            .and_then(|repo| repo.get("full_name"))
            .and_then(Value::as_str)
            != Some(repository);
    if mismatched {
        return Err(PolicyError::new(
            "PR CI scope no longer matches the admitted pull request.",
            75,
        ));
    }
    let target_branch = base.get("ref").and_then(Value::as_str).unwrap_or("");
    if is_transfer {
        let source = head.get("ref").and_then(Value::as_str).unwrap_or("");
        let source_branch = get_required(
            reader,
            &format!("repos/{repository}/branches/{}", encode_component(source)),
        )?;
        if source_branch
            .get("commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            != Some(head_sha)
        {
            return Ok(None);
        }
    }
    let branch = get_required(
        reader,
        &format!("repos/{repository}/branches/{target_branch}"),
    )?;
    let base_sha = branch
        .get("commit")
        .and_then(|commit| commit.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let merge_ref = get_optional(
        reader,
        &format!("repos/{repository}/git/ref/pull/{pr_number}/merge"),
    )?;
    let merge_sha = merge_ref
        .as_ref()
        .and_then(|reference| reference.get("object"))
        .and_then(|object| object.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(base_sha) || !is_sha(merge_sha) {
        return Ok(None);
    }
    let merge = get_optional(
        reader,
        &format!("repos/{repository}/git/commits/{merge_sha}"),
    )?;
    let merge = match merge {
        Some(merge) => merge,
        None => return Ok(None),
    };
    let parents = merge.get("parents").and_then(Value::as_array);
    let valid = merge.get("sha").and_then(Value::as_str) == Some(merge_sha)
        && parents.is_some_and(|items| items.len() == 2)
        && parents
            .and_then(|items| items.first())
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            == Some(base_sha)
        && parents
            .and_then(|items| items.get(1))
            .and_then(|parent| parent.get("sha"))
            .and_then(Value::as_str)
            == Some(head_sha);
    if !valid {
        return Ok(None);
    }
    Ok(Some(PrCiScope {
        repository: repository.to_string(),
        pr_number,
        target_branch: target_branch.to_string(),
        base_sha: base_sha.to_string(),
        head_sha: head_sha.to_string(),
        merge_sha: merge_sha.to_string(),
    }))
}

pub fn read_current_pr_ci_scope(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    target_branch: &str,
    branch_policy: &Value,
) -> PolicyResult<Option<PrCiScope>> {
    let names = branch_names(branch_policy)?;
    let role = names.role_of(target_branch).map(str::to_string);
    read_pr_snapshot(
        reader,
        repository,
        pr_number,
        head_sha,
        &|pull| {
            if !crate::pr_preflight::is_governed_pull_direction(
                pull,
                target_branch,
                branch_policy,
            ) {
                return false;
            }
            if role.as_deref() == Some("stable") {
                return true;
            }
            pull.get("head")
                .and_then(|head| head.get("repo"))
                .and_then(|repo| repo.get("full_name"))
                .and_then(Value::as_str)
                == Some(repository)
        },
        false,
    )
}

pub fn read_current_transfer_scope(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    branch_policy: &Value,
) -> PolicyResult<Option<PrCiScope>> {
    read_pr_snapshot(
        reader,
        repository,
        pr_number,
        head_sha,
        &|pull| {
            let head = pull.get("head").unwrap_or(&Value::Null);
            let base = pull.get("base").unwrap_or(&Value::Null);
            let source = text(head, "ref");
            let target = text(base, "ref");
            is_managed_branch(source, branch_policy)
                && is_managed_branch(target, branch_policy)
                && source != target
                && head.get("repo").and_then(|repo| repo.get("full_name")).and_then(Value::as_str)
                    == Some(repository)
        },
        true,
    )
}

pub fn read_current_staged_transfer_scope(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    reference: &str,
    branch_policy: &Value,
) -> PolicyResult<Option<PrCiScope>> {
    read_pr_snapshot(
        reader,
        repository,
        pr_number,
        head_sha,
        &|pull| {
            crate::pr_preflight::is_staged_transfer_direction(pull, repository, branch_policy)
                && pull
                    .get("head")
                    .and_then(|head| head.get("ref"))
                    .and_then(Value::as_str)
                    == Some(reference)
        },
        true,
    )
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_managed_branch(branch: &str, branch_policy: &Value) -> bool {
    branch_names(branch_policy)
        .map(|names| matches!(names.role_of(branch), Some("stable" | "development")))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn branch_policy() -> Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/rulesets.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn scope() -> PrCiScope {
        PrCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            pr_number: 7,
            target_branch: "main".to_string(),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            merge_sha: "c".repeat(40),
        }
    }

    #[test]
    fn receipts_match_the_typescript_authority() {
        let policy = branch_policy();
        assert_eq!(
            pr_ci_scope_description(&scope(), &policy).unwrap(),
            "scope-v1=R1d6xdBtCHhpd6iDVP7lUpFPvWDKRaC1fk_X_PvgPiA"
        );
        assert_eq!(
            dev_governance_receipt(
                &PrCiScope {
                    target_branch: "dev".to_string(),
                    ..scope()
                },
                &"d".repeat(64),
                &policy
            )
            .unwrap(),
            "dev-v1=7KW_LRfm2jzyaQLr5PNN_IJ0KwsJl-gkzwvBl8dQbNk"
        );
        assert_eq!(
            next_governance_receipt(
                &PrCiScope {
                    target_branch: "next".to_string(),
                    ..scope()
                },
                &"e".repeat(64),
                &policy
            )
            .unwrap(),
            "next-v1=ykNIeEJ_505olbFMG6kpCK7RFhKaJrT1FUI57lwP3ZM"
        );
        assert_eq!(
            merge_group_ci_scope_description(&MergeGroupCiScope {
                repository: "fongap-labs/action-worker".to_string(),
                target_branch: "dev".to_string(),
                head_ref: format!("refs/heads/gh-readonly-queue/dev/pr-7-{}", "b".repeat(40)),
                base_sha: "a".repeat(40),
                head_sha: "b".repeat(40),
            })
            .unwrap(),
            "queue-v1=4jgMv2_1uHsQq9P0k1EME23Ka5aUS0D48T0B9f44fPU"
        );
    }

    struct FakeReader(std::collections::BTreeMap<String, Value>);

    impl crate::github::GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            self.0.get(path).cloned().ok_or_else(|| crate::github::GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn snapshot_reader() -> FakeReader {
        let repository = "fongap-labs/action-worker";
        let base = "a".repeat(40);
        let head = "b".repeat(40);
        let merge = "c".repeat(40);
        let mut responses = std::collections::BTreeMap::new();
        responses.insert(
            format!("repos/{repository}/pulls/7"),
            json!({"state": "open", "base": {"ref": "main", "repo": {"full_name": repository}}, "head": {"ref": "feat/x", "sha": head}}),
        );
        responses.insert(
            format!("repos/{repository}/branches/main"),
            json!({"commit": {"sha": base}}),
        );
        responses.insert(
            format!("repos/{repository}/git/ref/pull/7/merge"),
            json!({"object": {"sha": merge}}),
        );
        responses.insert(
            format!("repos/{repository}/git/commits/{merge}"),
            json!({"sha": merge, "parents": [{"sha": base}, {"sha": head}]}),
        );
        FakeReader(responses)
    }

    #[test]
    fn live_pr_snapshot_requires_the_exact_merge_parents() {
        let policy = branch_policy();
        let reader = snapshot_reader();
        let scope = read_current_pr_ci_scope(
            &reader,
            "fongap-labs/action-worker",
            7,
            &"b".repeat(40),
            "main",
            &policy,
        )
        .unwrap()
        .unwrap();
        assert_eq!(scope.base_sha, "a".repeat(40));
        assert_eq!(scope.merge_sha, "c".repeat(40));
        assert!(read_current_pr_ci_scope(
            &reader,
            "fongap-labs/action-worker",
            7,
            &"d".repeat(40),
            "main",
            &policy
        )
        .is_err());
        let mut responses = snapshot_reader().0;
        responses.remove(&format!(
            "repos/fongap-labs/action-worker/git/ref/pull/7/merge"
        ));
        assert!(read_current_pr_ci_scope(
            &FakeReader(responses),
            "fongap-labs/action-worker",
            7,
            &"b".repeat(40),
            "main",
            &policy
        )
        .unwrap()
        .is_none());
    }

    #[test]
    fn malformed_scopes_are_rejected() {
        let policy = branch_policy();
        assert!(pr_ci_scope_description(
            &PrCiScope {
                pr_number: 0,
                ..scope()
            },
            &policy
        )
        .is_err());
        assert!(pr_ci_scope_description(
            &PrCiScope {
                target_branch: "feature".to_string(),
                ..scope()
            },
            &policy
        )
        .is_err());
        assert!(dev_governance_receipt(&scope(), &"d".repeat(64), &policy).is_err());
        assert!(next_governance_receipt(
            &PrCiScope {
                target_branch: "dev".to_string(),
                ..scope()
            },
            &"e".repeat(64),
            &policy
        )
        .is_err());
        assert!(merge_group_ci_scope_description(&MergeGroupCiScope {
            repository: "fongap-labs/action-worker".to_string(),
            target_branch: "main".to_string(),
            head_ref: format!("refs/heads/gh-readonly-queue/dev/pr-7-{}", "b".repeat(40)),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
        })
        .is_err());
    }
}
