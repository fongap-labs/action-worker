//! Managed branch merge attribution.
//!
//! Only proves merge attribution. Callers must independently enforce
//! branch-specific CI and authorization.

use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};
use crate::pr_preflight::is_reserved_merge_source_ref;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeAttribution {
    pub pr_number: u64,
    pub pr_head_sha: String,
    pub managed_source: Option<String>,
}

pub fn managed_branch_label(
    branch: &str,
    repository: &str,
    branch_policy: &Value,
) -> PolicyResult<&'static str> {
    if parse_branch_policy(branch_policy)?.is_governed(repository, branch) {
        Ok("Main")
    } else {
        Err(PolicyError::new("Invalid managed branch.", 65))
    }
}

pub fn managed_branch_write_context(
    branch: &str,
    repository: &str,
    branch_policy: &Value,
) -> PolicyResult<String> {
    Ok(format!(
        "{} Write Guard",
        managed_branch_label(branch, repository, branch_policy)?
    ))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn base_ref(value: &Value) -> &str {
    value
        .get("base")
        .map(|base| text(base, "ref"))
        .unwrap_or("")
}

fn head_sha(value: &Value) -> &str {
    value
        .get("head")
        .map(|head| text(head, "sha"))
        .unwrap_or("")
}

fn commit_tree(value: &Value) -> &str {
    value
        .get("commit")
        .and_then(|commit| commit.get("tree"))
        .map(|tree| text(tree, "sha"))
        .unwrap_or("")
}

fn commit_parent(value: &Value) -> &str {
    value
        .get("parents")
        .and_then(Value::as_array)
        .and_then(|parents| parents.first())
        .map(|parent| text(parent, "sha"))
        .unwrap_or("")
}

fn merged_pr_number_hint(commit: &Value) -> Option<u64> {
    let details = commit.get("commit")?;
    let subject = text(details, "message")
        .split('\n')
        .next()
        .unwrap_or("");
    let pattern = regex::Regex::new(r"\(#([1-9][0-9]*)\)$").ok()?;
    let captures = pattern.captures(subject)?;
    captures.get(1)?.as_str().parse().ok()
}

fn is_merged_pull(value: &Value, pr_number: u64, target_branch: &str) -> bool {
    value.is_object()
        && !text(value, "merged_at").is_empty()
        && crate::is_full_sha(text(value, "merge_commit_sha"))
        && base_ref(value) == target_branch
        && number(value, "number") == pr_number as f64
}

/// A merge queue may replay a merged pull request onto a newer base, so the
/// commit on the branch is not the pull request's recorded merge SHA. Accept
/// the rewrite only when the tree transition is identical: the write and its
/// parent have the same trees as the recorded merge and its parent. That proves
/// the write introduced exactly the merged change and did not roll anything back.
fn rewritten_merge_matches(
    reader: &dyn GithubRead,
    repository: &str,
    write_commit: &Value,
    merged_commit: &Value,
) -> PolicyResult<bool> {
    let write_tree = commit_tree(write_commit);
    if write_tree.is_empty() || write_tree != commit_tree(merged_commit) {
        return Ok(false);
    }
    let has_one_parent = |value: &Value| {
        value
            .get("parents")
            .and_then(Value::as_array)
            .is_some_and(|parents| parents.len() == 1)
    };
    if !has_one_parent(write_commit) || !has_one_parent(merged_commit) {
        return Ok(false);
    }
    let write_parent = commit_parent(write_commit);
    let merged_parent = commit_parent(merged_commit);
    if !crate::is_full_sha(write_parent) || !crate::is_full_sha(merged_parent) {
        return Ok(false);
    }
    let read_tree = |sha: &str| -> PolicyResult<String> {
        let commit = reader
            .get(&format!("repos/{repository}/commits/{sha}"))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        Ok(commit_tree(&commit).to_string())
    };
    let write_parent_tree = read_tree(write_parent)?;
    Ok(!write_parent_tree.is_empty() && write_parent_tree == read_tree(merged_parent)?)
}

/// Parses an `aw-transfer/<source>/<pr>/<attempt>` staging ref.
pub fn staged_transfer_source(
    reference: &str,
    repository: &str,
    branch_policy: &Value,
) -> Option<String> {
    let parsed = parse_branch_policy(branch_policy).ok()?;
    let mut parts = reference.split('/');
    let namespace = parts.next()?;
    let source = parts.next()?;
    let pr_number = parts.next()?;
    let attempt = parts.next()?;
    let extra = parts.next();
    let default_source = parsed.is_default(repository, source);
    let positive = |value: &str| {
        !value.is_empty()
            && !value.starts_with('0')
            && value.bytes().all(|byte| byte.is_ascii_digit())
    };
    if namespace == "aw-transfer"
        && default_source
        && positive(pr_number)
        && positive(attempt)
        && extra.is_none()
    {
        Some(source.to_string())
    } else {
        None
    }
}

pub fn resolve_managed_branch_merge(
    reader: &dyn GithubRead,
    repository: &str,
    target_branch: &str,
    write_sha: &str,
    commit: &Value,
    branch_policy: &Value,
) -> PolicyResult<MergeAttribution> {
    let parsed = parse_branch_policy(branch_policy)?;
    if !crate::is_repository_name(repository)
        || !parsed.is_governed(repository, target_branch)
        || !crate::is_full_sha(write_sha)
        || commit.get("sha").and_then(Value::as_str) != Some(write_sha)
    {
        return Err(PolicyError::new(
            "::error::Invalid managed branch merge attribution input.",
            65,
        ));
    }
    let associated = reader
        .get(&format!(
            "repos/{repository}/commits/{write_sha}/pulls?per_page=100"
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let associated = associated.as_array().ok_or_else(|| {
        PolicyError::new("GitHub API returned an invalid response.", 65)
    })?;
    let is_exact_merge = |value: &Value| {
        value.is_object()
            && !text(value, "merged_at").is_empty()
            && text(value, "merge_commit_sha") == write_sha
            && base_ref(value) == target_branch
            && number(value, "number") > 0.0
    };
    let mut candidates: Vec<Value> = associated
        .iter()
        .filter(|value| is_exact_merge(value))
        .cloned()
        .collect();
    let mut fallback: Option<Value> = None;
    let mut is_rewritten_merge = false;
    if candidates.is_empty() {
        if let Some(hint) = merged_pr_number_hint(commit) {
            let pull = reader
                .get(&format!("repos/{repository}/pulls/{hint}"))
                .map_err(|error| PolicyError::new(error.message, 65))?;
            if is_exact_merge(&pull) && number(&pull, "number") == hint as f64 {
                candidates.push(pull.clone());
                fallback = Some(pull);
            } else if is_merged_pull(&pull, hint, target_branch) {
                let merged_sha = text(&pull, "merge_commit_sha");
                let merged_commit = reader
                    .get(&format!("repos/{repository}/commits/{merged_sha}"))
                    .map_err(|error| PolicyError::new(error.message, 65))?;
                if rewritten_merge_matches(reader, repository, commit, &merged_commit)? {
                    candidates.push(pull.clone());
                    fallback = Some(pull);
                    is_rewritten_merge = true;
                }
            }
        }
    }
    if candidates.len() != 1 {
        return Err(PolicyError::new(
            format!(
                "::error::{} SHA is not uniquely attributable to a merged pull request: {repository}@{write_sha}.",
                managed_branch_label(target_branch, repository, branch_policy)?
            ),
            65,
        ));
    }
    let associated_pr = candidates.remove(0);
    let pr_number = number(&associated_pr, "number") as u64;
    let pull = match fallback {
        Some(fallback) => fallback,
        None if crate::is_full_sha(head_sha(&associated_pr)) => associated_pr,
        None => reader
            .get(&format!("repos/{repository}/pulls/{pr_number}"))
            .map_err(|error| PolicyError::new(error.message, 65))?,
    };
    let pull_head = head_sha(&pull).to_string();
    if number(&pull, "number") as u64 != pr_number
        || text(&pull, "merged_at").is_empty()
        || (!is_rewritten_merge && text(&pull, "merge_commit_sha") != write_sha)
        || base_ref(&pull) != target_branch
        || !crate::is_full_sha(&pull_head)
    {
        return Err(PolicyError::new(
            format!("::error::Merged pull request facts do not match the {target_branch} write."),
            65,
        ));
    }
    let source = pull
        .get("head")
        .map(|head| text(head, "ref"))
        .unwrap_or("");
    let managed_source = if parsed
        .get(repository, source)
        .is_some_and(|entry| entry.supports("stable"))
    {
        Some(source.to_string())
    } else {
        staged_transfer_source(source, repository, branch_policy)
    };
    if is_reserved_merge_source_ref(source, repository, branch_policy) && managed_source.is_none() {
        return Err(PolicyError::new(
            "Invalid reserved transfer source; ordinary write attribution is forbidden.",
            65,
        ));
    }
    Ok(MergeAttribution {
        pr_number,
        pr_head_sha: pull_head,
        managed_source,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    const REPOSITORY: &str = "fongap-labs/action-worker";

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                REPOSITORY: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Provenance main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Provenance next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    struct FakeReader(BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    #[test]
    fn labels_and_staged_transfer_sources_are_policy_driven() {
        let policy = branch_policy();
        assert_eq!(
            managed_branch_label("main", REPOSITORY, &policy).unwrap(),
            "Main"
        );
        assert!(managed_branch_label("dev", REPOSITORY, &policy).is_err());
        assert_eq!(
            managed_branch_label("next", REPOSITORY, &policy).unwrap(),
            "Main"
        );
        assert_eq!(
            managed_branch_write_context("main", REPOSITORY, &policy).unwrap(),
            "Main Write Guard"
        );
        assert_eq!(
            managed_branch_write_context("next", REPOSITORY, &policy).unwrap(),
            "Main Write Guard"
        );
        assert_eq!(
            staged_transfer_source("aw-transfer/main/12/1", REPOSITORY, &policy),
            Some("main".to_string())
        );
        for invalid in ["aw-transfer/next/12/1", "aw-transfer/dev/12/1", "aw-transfer/main/0/1", "aw-transfer/main/12/1/x"] {
            assert_eq!(
                staged_transfer_source(invalid, REPOSITORY, &policy),
                None,
                "{invalid}"
            );
        }
    }

    #[test]
    fn merge_attribution_requires_exact_pull_facts() {
        let policy = branch_policy();
        let write = "a".repeat(40);
        let head = "b".repeat(40);
        let repository = "fongap-labs/action-worker";
        let pull = json!({
            "number": 7,
            "merged_at": "2026-01-01T00:00:00Z",
            "merge_commit_sha": write,
            "base": {"ref": "main"},
            "head": {"sha": head, "ref": "feat/x"}
        });
        let reader = FakeReader(BTreeMap::from([(
            format!("repos/{repository}/commits/{write}/pulls?per_page=100"),
            json!([pull]),
        )]));
        let commit = json!({"sha": write, "commit": {"message": "feat: x (#7)"}});
        let attribution =
            resolve_managed_branch_merge(&reader, repository, "main", &write, &commit, &policy)
                .unwrap();
        assert_eq!(attribution.pr_number, 7);
        assert_eq!(attribution.pr_head_sha, head);
        assert_eq!(attribution.managed_source, None);
        let empty = FakeReader(BTreeMap::new());
        assert!(resolve_managed_branch_merge(&empty, repository, "main", &write, &commit, &policy).is_err());
    }

    #[test]
    fn rewritten_merge_is_attributed_only_when_the_tree_transition_matches() {
        let policy = branch_policy();
        let write = "a".repeat(40);
        let write_parent = "b".repeat(40);
        let merged = "c".repeat(40);
        let merged_parent = "d".repeat(40);
        let head = "e".repeat(40);
        let tree = "1".repeat(40);
        let parent_tree = "2".repeat(40);
        let pull = json!({
            "number": 7,
            "state": "closed",
            "merged_at": "2026-01-01T00:00:00Z",
            "merge_commit_sha": merged,
            "base": {"ref": "main"},
            "head": {"sha": head, "ref": "feat/x"}
        });
        let commit = json!({
            "sha": write,
            "commit": {"message": "feat: x (#7)", "tree": {"sha": tree}},
            "parents": [{"sha": write_parent}]
        });
        let mut paths = BTreeMap::from([
            (
                format!("repos/{REPOSITORY}/commits/{write}/pulls?per_page=100"),
                json!([]),
            ),
            (format!("repos/{REPOSITORY}/pulls/7"), pull),
            (
                format!("repos/{REPOSITORY}/commits/{merged}"),
                json!({
                    "sha": merged,
                    "commit": {"tree": {"sha": tree}},
                    "parents": [{"sha": merged_parent}]
                }),
            ),
            (
                format!("repos/{REPOSITORY}/commits/{write_parent}"),
                json!({"sha": write_parent, "commit": {"tree": {"sha": parent_tree}}}),
            ),
            (
                format!("repos/{REPOSITORY}/commits/{merged_parent}"),
                json!({"sha": merged_parent, "commit": {"tree": {"sha": parent_tree}}}),
            ),
        ]);
        let attribution = resolve_managed_branch_merge(
            &FakeReader(paths.clone()),
            REPOSITORY,
            "main",
            &write,
            &commit,
            &policy,
        )
        .unwrap();
        assert_eq!(attribution.pr_number, 7);
        assert_eq!(attribution.pr_head_sha, head);

        paths.insert(
            format!("repos/{REPOSITORY}/commits/{merged_parent}"),
            json!({"sha": merged_parent, "commit": {"tree": {"sha": "3".repeat(40)}}}),
        );
        assert!(resolve_managed_branch_merge(
            &FakeReader(paths),
            REPOSITORY,
            "main",
            &write,
            &commit,
            &policy,
        )
        .is_err());
    }
}
