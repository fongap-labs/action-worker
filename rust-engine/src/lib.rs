//! Shared production primitives for the central Rust engine.

use serde_json::Value;

#[cfg(windows)]
pub mod private_windows_ci;

#[path = "artifact-manifest-builder.rs"]
pub mod artifact_manifest;
#[path = "change-record-validator.rs"]
pub mod change_record_validator;
#[path = "ci-context-planner.rs"]
pub mod ci_context;
#[path = "dispatch-payload-gate.rs"]
pub mod dispatch_payload_gate;
#[path = "ci-diagnostics-gate.rs"]
pub mod ci_diagnostics_gate;
#[path = "ci-contract-compatibility.rs"]
pub mod ci_contract_compatibility;
#[path = "ci-event-normalizer.rs"]
pub mod ci_event_normalizer;
#[path = "change-record-gate.rs"]
pub mod change_record_gate;
#[path = "dependency-drift-gate.rs"]
pub mod dependency_gate;
#[path = "downstream-compat-gate.rs"]
pub mod downstream_compat_gate;
#[path = "runner-policy-gate.rs"]
pub mod runner_policy_gate;
#[path = "security-policy-gate.rs"]
pub mod security_gate;
#[path = "pre-push-security.rs"]
pub mod pre_push_security;
#[path = "runtime-version-resolver.rs"]
pub mod runtime_version_resolver;
#[path = "pr-plan.rs"]
pub mod pr_plan;
#[path = "policy.rs"]
pub mod policy;
#[path = "enrollment.rs"]
pub mod enrollment;
#[path = "lockfile.rs"]
pub mod lockfile;
#[path = "task_keys.rs"]
pub mod task_keys;
#[path = "review.rs"]
pub mod review;
#[path = "ocr.rs"]
pub mod ocr;
#[path = "pr-preflight.rs"]
pub mod pr_preflight;
#[path = "execution.rs"]
pub mod execution;
#[path = "ai.rs"]
pub mod ai;
#[path = "merge-group.rs"]
pub mod merge_group;
#[path = "deploy.rs"]
pub mod deploy;
#[path = "secret-scan.rs"]
pub mod secret_scan;
#[path = "github.rs"]
pub mod github;
#[path = "onboarding.rs"]
pub mod onboarding;
#[path = "central-ci.rs"]
pub mod central_ci;
#[path = "evidence.rs"]
pub mod evidence;
#[path = "triage.rs"]
pub mod triage;
#[path = "ocr-review.rs"]
pub mod ocr_review;
#[path = "status.rs"]
pub mod status;
#[path = "deploy-gap.rs"]
pub mod deploy_gap;
#[path = "variables.rs"]
pub mod variables;
#[path = "review-models.rs"]
pub mod review_models;
#[path = "pr-scope.rs"]
pub mod pr_scope;
#[path = "signing.rs"]
pub mod signing;
#[path = "review-target.rs"]
pub mod review_target;
#[path = "control-access.rs"]
pub mod control_access;
#[path = "protection.rs"]
pub mod protection;
#[path = "dispatch.rs"]
pub mod dispatch;
#[path = "release.rs"]
pub mod release;
#[path = "product.rs"]
pub mod product;
#[path = "follow.rs"]
pub mod follow;
#[path = "beta.rs"]
pub mod beta;
#[path = "attestations.rs"]
pub mod attestations;
#[path = "business.rs"]
pub mod business;
#[path = "cron.rs"]
pub mod cron;
#[path = "deploy-manifest.rs"]
pub mod deploy_manifest;
#[path = "package-release.rs"]
pub mod package_release;
#[path = "release-ingress.rs"]
pub mod release_ingress;
#[path = "release-target.rs"]
pub mod release_target;
#[path = "secret-scope.rs"]
pub mod secret_scope;
#[path = "task-admission.rs"]
pub mod task_admission;
#[path = "packaging-tools.rs"]
pub mod packaging_tools;
#[path = "failure.rs"]
pub mod failure;
#[path = "failure-budget.rs"]
pub mod failure_budget;
#[path = "ci-decision.rs"]
pub mod ci_decision;
#[path = "branch-ci.rs"]
pub mod branch_ci;
#[path = "incidents.rs"]
pub mod incidents;
#[path = "provenance.rs"]
pub mod provenance;
#[path = "clean-root.rs"]
pub mod clean_root;
#[path = "docs-bootstrap.rs"]
pub mod docs_bootstrap;
#[path = "transfer-intent.rs"]
pub mod transfer_intent;
#[path = "bootstrap.rs"]
pub mod bootstrap;
#[path = "main-write.rs"]
pub mod main_write;
#[path = "task-source.rs"]
pub mod task_source;
#[path = "task_ops.rs"]
pub mod task_ops;
#[path = "packaging.rs"]
pub mod packaging;
#[path = "ci-scope.rs"]
pub mod ci_scope;
#[path = "ci-evidence.rs"]
pub mod ci_evidence;
#[path = "governance.rs"]
pub mod governance;
#[path = "ci-wait.rs"]
pub mod ci_wait;
#[path = "private-ci.rs"]
pub mod private_ci;
#[path = "pr-review.rs"]
pub mod pr_review;
#[path = "asset-verify.rs"]
pub mod asset_verify;
#[path = "privacy.rs"]
pub mod privacy;

const HEAD_REF_PREFIX: &str = "refs/heads/gh-readonly-queue/";
const SHA_LENGTH: usize = 40;
const MAX_SAFE_PR_NUMBER: u64 = 9_007_199_254_740_991;
/// Governed branch records are read from the runtime policy file so branch
/// configuration changes never require rebuilding the engine.
fn runtime_branch_policy() -> Option<&'static crate::policy::BranchPolicy> {
    static POLICY: std::sync::OnceLock<Option<crate::policy::BranchPolicy>> =
        std::sync::OnceLock::new();
    POLICY
        .get_or_init(|| {
            let candidates = [
                std::path::PathBuf::from("policies/rulesets.json"),
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("../policies/rulesets.json"),
            ];
            for path in candidates {
                let Ok(raw) = std::fs::read_to_string(path) else {
                    continue;
                };
                let Ok(value) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                if let Ok(policy) = crate::policy::parse_branch_policy(&value) {
                    return Some(policy);
                }
            }
            None
        })
        .as_ref()
}

pub fn governed_branch(repository: &str, branch: &str) -> Option<&'static crate::policy::GovernedBranch> {
    runtime_branch_policy()?.get(repository, branch)
}

pub fn is_governed_branch(repository: &str, branch: &str) -> bool {
    governed_branch(repository, branch).is_some()
}

/// CI-only lines are never admitted to the native merge queue.
pub fn is_queue_branch(repository: &str, branch: &str) -> bool {
    governed_branch(repository, branch).is_some_and(|record| !record.ci_only)
}

fn is_queue_branch_name(branch: &str) -> bool {
    runtime_branch_policy().is_some_and(|policy|
        policy.entries().iter().any(|record| record.branch == branch && !record.ci_only))
}

pub fn default_branch(repository: &str) -> Option<&'static str> {
    runtime_branch_policy()?.default_branch(repository)
}

pub fn governed_branch_names() -> Vec<&'static str> {
    runtime_branch_policy()
        .map(|policy| policy.managed_names())
        .unwrap_or_default()
}

#[derive(Debug, PartialEq, Eq)]
pub struct QueueHead<'a> {
    pub target_branch: &'a str,
    pub pr_number: u64,
    pub head_ref: &'a str,
}

/// Parses a managed merge-queue head ref.
///
/// Returns `None` for any ref the TypeScript authority rejects, so callers can
/// treat "not a queue ref" and "malformed queue ref" uniformly.
pub fn parse_queue_head(head_ref: &str) -> Option<QueueHead<'_>> {
    let queue = head_ref.strip_prefix(HEAD_REF_PREFIX)?;
    let mut parts = queue.split('/');
    let target_branch = parts.next()?;
    let queue_part = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if !is_queue_branch_name(target_branch) {
        return None;
    }

    let mut fields = queue_part.split('-');
    if fields.next()? != "pr" {
        return None;
    }
    let digits = fields.next()?;
    let head_sha = fields.next()?;
    if fields.next().is_some() {
        return None;
    }

    let first_digit = *digits.as_bytes().first()?;
    if !(b'1'..=b'9').contains(&first_digit) {
        return None;
    }
    if !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    if head_sha.len() != SHA_LENGTH {
        return None;
    }
    if !head_sha
        .bytes()
        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }

    // The authority rejects unsafe integers, so numbers above 2^53 - 1 must
    // be rejected here as well, not only values that overflow `u64`.
    let pr_number = digits.parse::<u64>().ok()?;
    if pr_number > MAX_SAFE_PR_NUMBER {
        return None;
    }
    Some(QueueHead {
        target_branch,
        pr_number,
        head_ref,
    })
}

pub fn is_full_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn is_active_branch(value: &str) -> bool {
    runtime_branch_policy().is_some_and(|policy| policy.is_governed_name(value))
}

pub fn is_repository_name(value: &str) -> bool {
    let mut parts = value.split('/');
    let owner = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    parts.next().is_none()
        && !owner.is_empty()
        && !name.is_empty()
        && [owner, name].iter().all(|part| {
            part.bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        })
}

pub fn is_safe_relative_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    let has_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    !value.is_empty()
        && value.encode_utf16().count() <= 512
        && !value.starts_with('/')
        && !value.starts_with('\\')
        && !has_drive
        && !value.split(['/', '\\']).any(|part| part == "..")
}

#[derive(Debug, PartialEq, Eq)]
pub struct ChangeEntry {
    pub path: String,
    pub status: char,
}

/// Parses NUL-separated `git diff --name-status -z` output.
///
/// Only single-letter statuses and non-empty paths are accepted; malformed
/// fields are skipped so an unexpected git output cannot forge an entry.
pub fn parse_change_set(raw: &str) -> Vec<ChangeEntry> {
    let mut fields: Vec<&str> = raw.split('\0').collect();
    if fields.last() == Some(&"") {
        fields.pop();
    }
    let mut entries = Vec::new();
    for pair in fields.as_chunks::<2>().0 {
        let status = pair[0];
        let path = pair[1];
        if status.len() != 1
            || !matches!(
                status.as_bytes()[0],
                b'A' | b'C' | b'D' | b'M' | b'R' | b'T'
            )
        {
            continue;
        }
        if path.is_empty() {
            continue;
        }
        entries.push(ChangeEntry {
            path: path.to_string(),
            status: status.as_bytes()[0] as char,
        });
    }
    entries
}

#[cfg(test)]
mod tests {
    use super::{governed_branch_names, is_queue_branch_name, parse_queue_head};

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    #[test]
    fn accepts_governed_queue_branches() {
        let names = governed_branch_names();
        assert!(!names.is_empty());
        for target in names {
            let head_ref = format!("refs/heads/gh-readonly-queue/{target}/pr-7-{SHA}");
            if !is_queue_branch_name(target) {
                assert_eq!(parse_queue_head(&head_ref), None);
                continue;
            }
            let parsed = parse_queue_head(&head_ref).expect("governed branch queue ref");
            assert_eq!(parsed.target_branch, target);
            assert_eq!(parsed.pr_number, 7);
            assert_eq!(parsed.head_ref, head_ref);
        }
    }

    #[test]
    fn rejects_unmanaged_queue_branches() {
        for target in ["legacy", "release", "feature", "Main", ""] {
            let head_ref = format!("refs/heads/gh-readonly-queue/{target}/pr-7-{SHA}");
            assert_eq!(parse_queue_head(&head_ref), None);
        }
    }

    #[test]
    fn rejects_malformed_pull_request_numbers() {
        for pr in [
            "pr-0",
            "pr-01",
            "pr-",
            "pr-abc",
            "pr-1a",
            "pr-1-2",
            "9007199254740992",
            "18446744073709551616",
        ] {
            let head_ref = format!("refs/heads/gh-readonly-queue/main/{pr}-{SHA}");
            assert_eq!(parse_queue_head(&head_ref), None);
        }
    }

    #[test]
    fn rejects_malformed_combined_commit_shas() {
        let short = &SHA[..39];
        let long = format!("{SHA}a");
        let upper = SHA.to_uppercase();
        let non_hex = format!("g{SHA}");
        for sha in [short, &long, &upper, &non_hex] {
            let head_ref = format!("refs/heads/gh-readonly-queue/main/pr-7-{sha}");
            assert_eq!(parse_queue_head(&head_ref), None);
        }
    }

    #[test]
    fn rejects_wrong_ref_shapes() {
        let bare = format!("gh-readonly-queue/main/pr-7-{SHA}");
        let extra = format!("refs/heads/gh-readonly-queue/main/pr-7-{SHA}/extra");
        let missing_sha = "refs/heads/gh-readonly-queue/main/pr-7";
        let missing_pr = format!("refs/heads/gh-readonly-queue/main/{SHA}");
        for head_ref in [bare.as_str(), &extra, missing_sha, &missing_pr, ""] {
            assert_eq!(parse_queue_head(head_ref), None);
        }
    }
}
