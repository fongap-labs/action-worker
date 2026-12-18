//! Mergeability preflight.
//!
//! Expensive CI must not start for a PR that is closed, replaced, conflicting,
//! or sourced from a managed/reserved branch. Unknown mergeability is retried,
//! never treated as clean.

use serde_json::Value;

use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergePreflightResult {
    Ready,
    Retry,
    Refresh,
}

/// GitHub computes mergeability asynchronously. A brand-new head can stay unknown for
/// tens of seconds; waiting briefly is cheaper than a failed governance cycle.
pub const MERGEABILITY_RETRY_DELAYS_MS: [u64; 6] = [2_000, 3_000, 5_000, 5_000, 10_000, 10_000];

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn object<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&Value::Null)
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn is_reserved_merge_source_ref(
    reference: &str,
    repository: &str,
    branch_policy: &Value,
) -> bool {
    let policy = match parse_branch_policy(branch_policy) {
        Ok(policy) => policy,
        Err(_) => return true,
    };
    policy.is_governed(repository, reference)
        || reference == "aw-transfer"
        || reference.starts_with("aw-transfer/")
        || reference == "gh-readonly-queue"
        || reference.starts_with("gh-readonly-queue/")
}

pub fn classify_pr_mergeability(
    pull: &Value,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    base_sha: &str,
    target_branch: &str,
    branch_policy: &Value,
) -> PolicyResult<MergePreflightResult> {
    let policy = parse_branch_policy(branch_policy)?;
    let record = policy.get(repository, target_branch);
    if record.is_none()
        || !crate::is_repository_name(repository)
        || pr_number < 1
        || !is_sha(head_sha)
        || !is_sha(base_sha)
    {
        return Err(PolicyError::new(
            "::error::Invalid PR mergeability preflight identity.",
            64,
        ));
    }
    if !pull.is_object()
        || text(pull, "state") != "open"
        || pull.get("number").and_then(Value::as_f64) != Some(pr_number as f64)
    {
        return Err(PolicyError::new(
            "::error::PR closed or replaced before mergeability preflight.",
            75,
        ));
    }
    let head = object(pull, "head");
    let base = object(pull, "base");
    if text(head, "sha") != head_sha
        || text(base, "sha") != base_sha
        || text(base, "ref") != target_branch
    {
        return Err(PolicyError::new(
            "::error::PR head or target branch changed before CI; resolve the new snapshot.",
            75,
        ));
    }
    if is_reserved_merge_source_ref(text(head, "ref"), repository, branch_policy) {
        return Err(PolicyError::new(
            "::error::Managed branch transfer requires separate human authorization.",
            75,
        ));
    }
    if pull.get("draft").and_then(Value::as_bool) == Some(true) {
        return Ok(MergePreflightResult::Ready);
    }
    let mergeable = pull.get("mergeable");
    let mergeable_state = text(pull, "mergeable_state");
    if mergeable.and_then(Value::as_bool) == Some(false) || mergeable_state == "dirty" {
        return Err(PolicyError::new(
            format!(
                "::error::PR has merge conflicts with {target_branch}. Resolve conflicts before expensive CI."
            ),
            75,
        ));
    }
    if mergeable.and_then(Value::as_bool) != Some(true)
        || mergeable_state == "unknown"
        || mergeable_state.is_empty()
    {
        return Ok(MergePreflightResult::Retry);
    }
    if mergeable_state == "behind" {
        // Development and beta branches use the native merge queue, which
        // validates the combined candidate commit. A behind PR is ready for
        // that path, not a governance failure or a reason to rewrite its head.
        if !record.is_some_and(|record| record.is_default()) {
            return Ok(MergePreflightResult::Ready);
        }
        let head_repository = text(object(head, "repo"), "full_name");
        let base_repository = text(object(base, "repo"), "full_name");
        if head_repository != repository || base_repository != repository {
            return Err(PolicyError::new(
                "::error::PR branch is behind main but cannot be refreshed by the central same-repo updater.",
                75,
            ));
        }
        return Ok(MergePreflightResult::Refresh);
    }
    Ok(MergePreflightResult::Ready)
}

/// GitHub may leave mergeability unknown while its background calculation is
/// backlogged. An immutable comparison can prove ancestry for preflight only.
/// Diverged branches must still pass GitHub's guarded update and fresh CI.
pub fn classify_unknown_with_comparison(
    pull: &Value,
    comparison: &Value,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    base_sha: &str,
    target_branch: &str,
    branch_policy: &Value,
) -> PolicyResult<MergePreflightResult> {
    let result = classify_pr_mergeability(
        pull, repository, pr_number, head_sha, base_sha, target_branch, branch_policy,
    )?;
    if result != MergePreflightResult::Retry {
        return Ok(result);
    }
    let head = object(pull, "head");
    let base = object(pull, "base");
    if !parse_branch_policy(branch_policy)?.is_default(repository, target_branch)
        || text(object(head, "repo"), "full_name") != repository
        || text(object(base, "repo"), "full_name") != repository
        || text(object(comparison, "base_commit"), "sha") != base_sha
    {
        return Ok(MergePreflightResult::Retry);
    }
    let ancestor = text(object(comparison, "merge_base_commit"), "sha");
    if !is_sha(ancestor) {
        return Ok(MergePreflightResult::Retry);
    }
    Ok(match text(comparison, "status") {
        "identical" if head_sha == base_sha && ancestor == base_sha => MergePreflightResult::Ready,
        "ahead" if head_sha != base_sha && ancestor == base_sha => MergePreflightResult::Ready,
        "behind" if head_sha != base_sha && ancestor == head_sha => MergePreflightResult::Refresh,
        "diverged" if ancestor != head_sha && ancestor != base_sha => MergePreflightResult::Refresh,
        _ => MergePreflightResult::Retry,
    })
}

pub const CONTROL_PATHS: [&str; 5] = [
    ".github/execution-manifest.json",
    ".github/scripts/central-ci.sh",
    ".github/scripts/central-ci.ps1",
    ".github/scripts/server-edge-ci.sh",
    ".github/test-pack.json",
];

pub const TRUSTED_ASSOCIATIONS: [&str; 3] = ["OWNER", "MEMBER", "COLLABORATOR"];

fn is_managed_branch(branch: &str, repository: &str, branch_policy: &Value) -> bool {
    parse_branch_policy(branch_policy)
        .map(|policy| policy.is_governed(repository, branch))
        .unwrap_or(false)
}

pub fn is_managed_transfer_direction(
    pull: &Value,
    repository: &str,
    branch_policy: &Value,
) -> bool {
    if !pull.is_object() {
        return false;
    }
    let base = object(pull, "base");
    let head = object(pull, "head");
    let source = text(head, "ref");
    let target = text(base, "ref");
    is_managed_branch(source, repository, branch_policy)
        && is_managed_branch(target, repository, branch_policy)
        && source != target
        && text(object(head, "repo"), "full_name") == repository
        && text(object(base, "repo"), "full_name") == repository
}

pub fn is_staged_transfer_direction(pull: &Value, repository: &str, branch_policy: &Value) -> bool {
    if !pull.is_object() {
        return false;
    }
    let base = object(pull, "base");
    let head = object(pull, "head");
    let source =
        crate::provenance::staged_transfer_source(text(head, "ref"), repository, branch_policy);
    let target = text(base, "ref");
    source.is_some()
        && is_managed_branch(target, repository, branch_policy)
        && source.as_deref() != Some(target)
        && text(object(head, "repo"), "full_name") == repository
        && text(object(base, "repo"), "full_name") == repository
}

pub fn is_governed_pull_direction(
    pull: &Value,
    target_branch: &str,
    branch_policy: &Value,
) -> bool {
    if !pull.is_object() {
        return false;
    }
    let base = object(pull, "base");
    let head = object(pull, "head");
    // The pull carries its own repository identity, so the caller does not
    // have to thread one through this direction check.
    let repository = text(object(base, "repo"), "full_name");
    let policy = match parse_branch_policy(branch_policy) {
        Ok(policy) => policy,
        Err(_) => return false,
    };
    if repository.is_empty() || !policy.is_governed(repository, target_branch) {
        return false;
    }
    let head_ref = text(head, "ref");
    text(base, "ref") == target_branch
        && !head_ref.is_empty()
        && !is_reserved_merge_source_ref(head_ref, repository, branch_policy)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlDecision {
    pub candidate_control: bool,
    pub control_changed: bool,
    pub control_ref: String,
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_ci_control_decision(
    repository: &str,
    expected_head_sha: &str,
    pull: &Value,
    changed_files: &[String],
    target_branch: &str,
    is_transfer: bool,
    branch_policy: &Value,
) -> PolicyResult<ControlDecision> {
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new(
            format!("Invalid repository: {repository}."),
            64,
        ));
    }
    if !is_sha(expected_head_sha) {
        return Err(PolicyError::new(
            "Expected head SHA must be a full commit SHA.",
            64,
        ));
    }
    if !pull.is_object() || text(pull, "state") != "open" {
        return Err(PolicyError::new("Target PR is not open.", 65));
    }
    let base = object(pull, "base");
    let head = object(pull, "head");
    let head_repo = text(object(head, "repo"), "full_name");
    let base_ref = text(base, "ref");
    let head_sha = text(head, "sha");
    let association = text(pull, "author_association").to_ascii_uppercase();
    if base_ref.is_empty()
        || !base_ref.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'/' | b'-')
        })
        || base_ref.contains("..")
    {
        return Err(PolicyError::new("PR base ref is invalid.", 65));
    }
    if !is_sha(head_sha) || head_sha != expected_head_sha {
        return Err(PolicyError::new(
            "PR head changed before CI control resolution.",
            75,
        ));
    }
    let direction_ok = if is_transfer {
        base_ref == target_branch && is_managed_transfer_direction(pull, repository, branch_policy)
    } else {
        is_governed_pull_direction(pull, target_branch, branch_policy)
    };
    if !direction_ok {
        return Err(PolicyError::new(
            "PR is outside the admitted main CI branch direction.",
            75,
        ));
    }
    let is_default = parse_branch_policy(branch_policy)?.is_default(repository, target_branch);
    if !is_default && head_repo != repository {
        return Err(PolicyError::new(
            "Managed non-default CI requires a same-repository task branch.",
            75,
        ));
    }
    let base_sha = text(base, "sha");
    if !is_sha(base_sha) {
        return Err(PolicyError::new(
            "PR CI requires an immutable base SHA.",
            75,
        ));
    }
    let control_changed = changed_files
        .iter()
        .any(|path| CONTROL_PATHS.contains(&path.as_str()));
    if !control_changed {
        return Ok(ControlDecision {
            candidate_control: false,
            control_changed: false,
            control_ref: base_sha.to_string(),
        });
    }
    if head_repo != repository || !TRUSTED_ASSOCIATIONS.contains(&association.as_str()) {
        return Err(PolicyError::new(
            "CI control changes require a trusted same-repository maintainer PR.",
            65,
        ));
    }
    Ok(ControlDecision {
        candidate_control: true,
        control_changed: true,
        control_ref: head_sha.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const BASE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const REPOSITORY: &str = "fongap-labs/action-worker";
    const PR: u64 = 21;

    fn policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                REPOSITORY: {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Preflight action-worker main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Preflight action-worker next", "template": "protected-branch"}}
                    }
                },
                "fongap-labs/example": {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Preflight example main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Preflight example next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    fn pull(overrides: Value) -> Value {
        let mut value = json!({
            "state": "open",
            "number": PR,
            "merged": false,
            "draft": false,
            "mergeable": true,
            "mergeable_state": "clean",
            "head": {"sha": HEAD, "repo": {"full_name": REPOSITORY}},
            "base": {"sha": BASE, "ref": "main", "repo": {"full_name": REPOSITORY}}
        });
        if let (Some(target), Some(extra)) = (value.as_object_mut(), overrides.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        value
    }

    fn classify(candidate: &Value) -> PolicyResult<MergePreflightResult> {
        classify_pr_mergeability(candidate, REPOSITORY, PR, HEAD, BASE, "main", &policy())
    }

    #[test]
    fn clean_or_gate_blocked_pr_proceeds_to_real_ci() {
        assert_eq!(classify(&pull(json!({}))).unwrap(), MergePreflightResult::Ready);
        assert_eq!(
            classify(&pull(json!({"mergeable_state": "blocked"}))).unwrap(),
            MergePreflightResult::Ready
        );
        assert_eq!(
            classify(&pull(json!({"mergeable_state": "unstable"}))).unwrap(),
            MergePreflightResult::Ready
        );
    }

    #[test]
    fn merge_conflicts_fail_before_expensive_ci() {
        for overrides in [
            json!({"mergeable": false, "mergeable_state": "dirty"}),
            json!({"mergeable_state": "dirty"}),
            json!({"mergeable": false, "mergeable_state": "unknown"}),
        ] {
            assert_eq!(classify(&pull(overrides)).unwrap_err().code, 75);
        }
    }

    #[test]
    fn managed_branch_heads_cannot_enter_ordinary_preflight() {
        for reference in ["main", "next"] {
            for state in ["clean", "behind"] {
                let candidate = pull(json!({
                    "head": {"sha": HEAD, "ref": reference, "repo": {"full_name": REPOSITORY}},
                    "mergeable_state": state
                }));
                assert!(classify(&candidate).unwrap_err().message.contains("human authorization"));
            }
        }
    }

    #[test]
    fn unknown_mergeability_is_never_clean() {
        for overrides in [
            json!({"mergeable": null, "mergeable_state": "unknown"}),
            json!({"mergeable_state": "unknown"}),
            json!({"mergeable": null, "mergeable_state": "clean"}),
        ] {
            assert_eq!(classify(&pull(overrides)).unwrap(), MergePreflightResult::Retry);
        }
    }

    #[test]
    fn unknown_mergeability_uses_only_exact_same_repository_ancestry() {
        let unknown = pull(json!({"mergeable": null, "mergeable_state": "unknown"}));
        let compare = |status: &str, base: &str, ancestor: &str| {
            json!({"status": status, "base_commit": {"sha": base},
                "merge_base_commit": {"sha": ancestor}})
        };
        let decide = |candidate: &Value, comparison: Value| {
            classify_unknown_with_comparison(candidate, &comparison, REPOSITORY, PR, HEAD, BASE, "main", &policy()).unwrap()
        };
        assert_eq!(decide(&unknown, compare("ahead", BASE, BASE)), MergePreflightResult::Ready);
        assert_eq!(decide(&unknown, compare("behind", BASE, HEAD)), MergePreflightResult::Refresh);
        assert_eq!(decide(&unknown, compare("diverged", BASE, "cccccccccccccccccccccccccccccccccccccccc")), MergePreflightResult::Refresh);
        assert_eq!(decide(&unknown, compare("ahead", HEAD, BASE)), MergePreflightResult::Retry);
        assert_eq!(decide(&unknown, compare("ahead", BASE, HEAD)), MergePreflightResult::Retry);
        let fork = pull(json!({"mergeable": null, "mergeable_state": "unknown",
            "head": {"sha": HEAD, "repo": {"full_name": "someone/fork"}}}));
        assert_eq!(decide(&fork, compare("behind", BASE, HEAD)), MergePreflightResult::Retry);
        let conflict = pull(json!({"mergeable": false, "mergeable_state": "dirty"}));
        assert!(classify_unknown_with_comparison(&conflict, &compare("ahead", BASE, BASE), REPOSITORY, PR, HEAD, BASE, "main", &policy()).is_err());
    }

    #[test]
    fn only_same_repository_behind_branches_refresh() {
        assert_eq!(
            classify(&pull(json!({"mergeable_state": "behind"}))).unwrap(),
            MergePreflightResult::Refresh
        );
        let fork = pull(json!({
            "mergeable_state": "behind",
            "head": {"sha": HEAD, "repo": {"full_name": "untrusted/fork"}}
        }));
        assert_eq!(classify(&fork).unwrap_err().code, 75);
        assert_eq!(
            classify(&pull(json!({"draft": true, "mergeable_state": "behind"}))).unwrap(),
            MergePreflightResult::Ready
        );
    }

    #[test]
    fn beta_behind_prs_proceed_to_merge_queue_ci() {
        for branch in ["next"] {
            let behind = pull(json!({
                "mergeable_state": "behind",
                "base": {"sha": BASE, "ref": branch, "repo": {"full_name": REPOSITORY}},
                "head": {"sha": HEAD, "ref": "feat/example", "repo": {"full_name": REPOSITORY}}
            }));
            assert_eq!(
                classify_pr_mergeability(&behind, REPOSITORY, PR, HEAD, BASE, branch, &policy())
                    .unwrap(),
                MergePreflightResult::Ready
            );
        }
    }

    fn control_pull(overrides: Value) -> Value {
        let mut value = json!({
            "state": "open",
            "author_association": "MEMBER",
            "base": {"ref": "main", "sha": "b".repeat(40), "repo": {"full_name": "fongap-labs/example"}},
            "head": {"sha": HEAD, "ref": "fix/example", "repo": {"full_name": "fongap-labs/example"}}
        });
        if let (Some(target), Some(extra)) = (value.as_object_mut(), overrides.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        value
    }

    fn control(pull: &Value, files: &[&str], target: &str) -> PolicyResult<ControlDecision> {
        resolve_ci_control_decision(
            "fongap-labs/example",
            HEAD,
            pull,
            &files.iter().map(|item| item.to_string()).collect::<Vec<_>>(),
            target,
            false,
            &policy(),
        )
    }

    #[test]
    fn staged_transfer_direction_is_distinct_and_same_repository() {
        let policy = policy();
        let repository = "fongap-labs/example";
        let staged = json!({
            "base": {"ref": "next", "repo": {"full_name": repository}},
            "head": {"ref": "aw-transfer/main/12/1", "repo": {"full_name": repository}}
        });
        assert!(is_staged_transfer_direction(&staged, repository, &policy));
        let mut wrong_source = staged.clone();
        wrong_source["head"]["ref"] = json!("aw-transfer/next/12/1");
        assert!(!is_staged_transfer_direction(&wrong_source, repository, &policy));
        let mut same = staged.clone();
        same["base"]["ref"] = json!("main");
        same["head"]["ref"] = json!("main");
        assert!(!is_staged_transfer_direction(&same, repository, &policy));
        let mut fork = staged;
        fork["head"]["repo"]["full_name"] = json!("outside/fork");
        assert!(!is_staged_transfer_direction(&fork, repository, &policy));
    }

    #[test]
    fn normal_prs_pin_ci_control_to_the_immutable_base() {
        let decision = control(&control_pull(json!({})), &["src/index.ts"], "main").unwrap();
        assert_eq!(
            decision,
            ControlDecision {
                candidate_control: false,
                control_changed: false,
                control_ref: "b".repeat(40)
            }
        );
        for base_sha in ["main", "", "abc"] {
            let pull = control_pull(json!({"base": {"ref": "main", "sha": base_sha}}));
            assert!(control(&pull, &[], "main").is_err());
        }
    }

    #[test]
    fn trusted_same_repository_control_changes_self_validate_at_head() {
        for path in CONTROL_PATHS {
            let pull = control_pull(json!({"author_association": "COLLABORATOR"}));
            let decision = control(&pull, &[path], "main").unwrap();
            assert!(decision.candidate_control);
            assert!(decision.control_changed);
            assert_eq!(decision.control_ref, HEAD);
        }
    }

    #[test]
    fn untrusted_or_fork_control_changes_fail_closed() {
        let fork = control_pull(json!({"head": {"sha": HEAD, "ref": "x", "repo": {"full_name": "outside/fork"}}}));
        assert!(control(&fork, &[".github/scripts/central-ci.sh"], "main").is_err());
        let contributor = control_pull(json!({"author_association": "CONTRIBUTOR"}));
        assert!(control(&contributor, &[".github/execution-manifest.json"], "main").is_err());
        let stale = control_pull(json!({"head": {"sha": "c".repeat(40), "ref": "x"}}));
        assert!(control(&stale, &[".github/scripts/central-ci.sh"], "main").is_err());
    }

    #[test]
    fn unadmitted_directions_cannot_select_control() {
        for overrides in [
            json!({"base": {"ref": "next", "sha": "b".repeat(40)}}),
            json!({"head": {"sha": HEAD, "ref": "next"}}),
            json!({"head": {"sha": HEAD, "ref": "main"}}),
        ] {
            assert!(control(&control_pull(overrides), &[], "main").is_err());
        }
        let next = control_pull(json!({"base": {"ref": "next", "sha": "b".repeat(40), "repo": {"full_name": "fongap-labs/example"}}}));
        assert_eq!(control(&next, &[], "next").unwrap().control_ref, "b".repeat(40));
        for overrides in [
            json!({"base": {"ref": "main", "sha": "b".repeat(40)}}),
            json!({"base": {"ref": "next", "sha": "b".repeat(40)}, "head": {"sha": HEAD, "ref": "main"}}),
            json!({"base": {"ref": "next", "sha": "b".repeat(40)}, "head": {"sha": HEAD, "ref": "next"}}),
            json!({"base": {"ref": "next", "sha": "b".repeat(40)}, "head": {"sha": HEAD, "ref": "x", "repo": {"full_name": "outside/fork"}}}),
        ] {
            assert!(control(&control_pull(overrides), &[], "next").is_err());
        }
    }

    #[test]
    fn stale_and_malformed_pr_facts_fail_closed() {
        for candidate in [
            pull(json!({"head": {"sha": "c".repeat(40)}})),
            pull(json!({"base": {"sha": "c".repeat(40), "ref": "main"}})),
            pull(json!({"base": {"sha": BASE, "ref": "other"}})),
            pull(json!({"state": "closed"})),
            pull(json!({"number": 22})),
        ] {
            assert!(classify(&candidate).is_err());
        }
    }

    #[test]
    fn mergeability_retry_budget_is_bounded_and_meaningful() {
        let total: u64 = MERGEABILITY_RETRY_DELAYS_MS.iter().sum();
        assert!(MERGEABILITY_RETRY_DELAYS_MS.iter().all(|delay| *delay > 0));
        assert_eq!(total, 35_000);
    }
}
