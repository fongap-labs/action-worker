//! Branch CI request admission.

use serde_json::Value;

use crate::ci_decision::{should_run_ref_ci, wait_for_signed_intake_completion};
use crate::ci_evidence::GateContract;
use crate::github::GithubRead;
use crate::policy::{parse_branch_policy, GovernedBranch, PolicyError, PolicyResult};
use crate::status::StatusAuthority;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchCiFacts {
    pub repository: String,
    pub branch: String,
    pub role: String,
    pub requested_sha: String,
    pub base_sha: String,
    pub is_current: bool,
    pub should_run: bool,
    pub is_revalidation: bool,
    pub is_historical: bool,
}

impl BranchCiFacts {
    fn skipped(repository: &str, branch: &str, role: &str, sha: &str) -> Self {
        Self {
            repository: repository.to_string(),
            branch: branch.to_string(),
            role: role.to_string(),
            requested_sha: sha.to_string(),
            base_sha: sha.to_string(),
            is_current: false,
            should_run: false,
            is_revalidation: false,
            is_historical: false,
        }
    }

    pub fn output_lines(&self) -> Vec<String> {
        vec![
            format!("repository={}", self.repository),
            "pr_number=0".to_string(),
            format!("base_sha={}", self.base_sha),
            format!("head_sha={}", self.requested_sha),
            format!("control_ref={}", self.requested_sha),
            format!("should_run={}", self.should_run),
            format!("revalidation={}", self.is_revalidation),
            format!("historical={}", self.is_historical),
            format!("target_branch={}", self.branch),
            format!("branch_role={}", self.role),
        ]
    }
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

fn read(reader: &dyn GithubRead, path: &str) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| PolicyError::new(error.message, 65))
}

fn get_optional(reader: &dyn GithubRead, path: &str) -> PolicyResult<Option<Value>> {
    match reader.get(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.is_missing() => Ok(None),
        Err(error) => Err(PolicyError::new(error.message, 65)),
    }
}

/// True when `commit` is the branch head or one of its ancestors. Both sides are
/// commit SHAs, so the compare path never interpolates a branch name.
fn is_branch_ancestor(
    reader: &dyn GithubRead,
    repository: &str,
    commit: &str,
    branch_head: &str,
) -> PolicyResult<bool> {
    let path = format!("repos/{repository}/compare/{commit}...{branch_head}");
    let Some(comparison) = get_optional(reader, &path)? else {
        return Ok(false);
    };
    Ok(matches!(text(&comparison, "status"), "ahead" | "identical"))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Compatibility label for workflow outputs. Roles no longer exist in the
/// branch policy; the label is derived from the branch's channel capabilities,
/// never from its current default-branch status.
fn branch_label(record: &GovernedBranch) -> String {
    if record.supports("stable") {
        "stable".to_string()
    } else if record.supports("beta") {
        "beta".to_string()
    } else if record.ci_only {
        "ci-only".to_string()
    } else {
        "unmanaged".to_string()
    }
}

pub fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[allow(clippy::too_many_arguments)]
pub fn should_run_central_ci(
    reader: &dyn GithubRead,
    repository: &str,
    branch: &str,
    sha: &str,
    control_repository: &str,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<bool> {
    let status_path = format!("repos/{repository}/commits/{sha}/status");
    let mut response = read(reader, &status_path)?;
    let control_head = std::env::var("GITHUB_SHA").unwrap_or_default();
    if wait_for_signed_intake_completion(
        &response,
        reader,
        control_repository,
        repository,
        sha,
        &control_head,
        contract.context(repository, branch, "ci_evidence").unwrap_or(""),
        branch_policy,
        authority,
        wait,
        18,
    )? {
        response = read(reader, &status_path)?;
    }
    should_run_ref_ci(
        &response,
        reader,
        control_repository,
        repository,
        branch,
        sha,
        &control_head,
        current_time_ms(),
        true,
        contract,
        branch_policy,
        authority,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_branch_ci_ref_facts(
    reader: &dyn GithubRead,
    repository: &str,
    requested_sha: &str,
    requested_branch: &str,
    branch_policy: &Value,
    contract: &GateContract,
    authority: &StatusAuthority,
    is_revalidation: bool,
    control_repository: &str,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<BranchCiFacts> {
    if !crate::is_repository_name(repository) || !is_sha(requested_sha) {
        return Err(PolicyError::new("Branch CI identity is invalid.", 64));
    }
    if requested_branch.is_empty() {
        return Err(PolicyError::new(
            "Branch CI requires an explicit target branch.",
            64,
        ));
    }
    let branches = parse_branch_policy(branch_policy)?;
    // The native merge queue pushes a temporary copy of its base branch. That ref is
    // the base branch's CI, not an unmanaged branch, so resolve the record from the
    // first segment after the queue prefix while still reading the queue ref itself.
    let record_branch = requested_branch
        .strip_prefix("gh-readonly-queue/")
        .and_then(|rest| rest.split('/').next())
        .unwrap_or(requested_branch);
    let Some(record) = branches.get(repository, record_branch) else {
        return Ok(BranchCiFacts::skipped(
            repository,
            "unmanaged",
            "unmanaged",
            requested_sha,
        ));
    };
    let role = branch_label(record);
    // A queued combined commit is validated by the merge-group request, whose evidence is bound
    // to the queue scope. Running branch CI on the same commit duplicates the full test run and
    // publishes branch-scoped statuses that no queue gate can consume.
    if requested_branch.starts_with("gh-readonly-queue/") {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            &role,
            requested_sha,
        ));
    }
    let metadata = read(reader, &format!("repos/{repository}"))?;
    if text(&metadata, "full_name") != repository {
        return Err(PolicyError::new(
            "Branch CI repository identity could not be verified.",
            75,
        ));
    }
    // Default-branch status is a repository setting, not a CI capability. Every
    // governed branch runs central CI from the event's explicit target ref.
    if (record.is_beta_only() || record.ci_only) && metadata.get("private").and_then(Value::as_bool) != Some(false) {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            &role,
            requested_sha,
        ));
    }
    let reference = get_optional(
        reader,
        &format!("repos/{repository}/branches/{}", encode_component(requested_branch)),
    )?;
    let Some(reference) = reference else {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            &role,
            requested_sha,
        ));
    };
    if text(&reference, "name") != requested_branch {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            &role,
            requested_sha,
        ));
    }
    let current_sha = reference
        .get("commit")
        .and_then(|commit| commit.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(current_sha) {
        return Err(PolicyError::new("Branch CI head is invalid.", 75));
    }
    // Revalidation is a governed-branch capability, not a default-branch privilege:
    // any governed branch may re-run an exact historical commit while it remains in
    // the branch history. The receiver still re-verifies the original signed failure.
    if current_sha != requested_sha {
        if !is_revalidation {
            return Err(PolicyError::new(
                "Branch CI request is stale; the branch has moved.",
                75,
            ));
        }
        if !is_branch_ancestor(reader, repository, requested_sha, current_sha)? {
            return Err(PolicyError::new(
                "Historical CI revalidation must target a commit in the branch history.",
                75,
            ));
        }
    }
    let commit = read(reader, &format!("repos/{repository}/commits/{requested_sha}"))?;
    let parent = commit
        .get("parents")
        .and_then(Value::as_array)
        .and_then(|parents| parents.first())
        .and_then(|parent| parent.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let base_sha = if is_sha(parent) { parent } else { requested_sha };
    // Every governed branch shares one admission rule: reuse verified evidence
    // for this exact commit and branch context instead of running CI twice.
    let should_run = should_run_central_ci(
        reader,
        repository,
        requested_branch,
        requested_sha,
        control_repository,
        contract,
        branch_policy,
        authority,
        wait,
    )?;
    Ok(BranchCiFacts {
        repository: repository.to_string(),
        branch: requested_branch.to_string(),
        role,
        requested_sha: requested_sha.to_string(),
        base_sha: base_sha.to_string(),
        is_current: current_sha == requested_sha,
        should_run,
        is_revalidation,
        is_historical: is_revalidation && current_sha != requested_sha,
    })
}

pub fn is_private_ci_completion_wake(request_id: &str) -> bool {
    regex::Regex::new(r"^private-ci-completed-[1-9][0-9]*-[1-9][0-9]*-[1-9][0-9]*-[1-9][0-9]*$")
        .expect("private completion request")
        .is_match(request_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct FakeReader(BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/delta": {
                    "release_key": "delta",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "delta", "channels": ["stable", "beta"], "ruleset": {"name": "Protect main Branch", "template": "protected-branch"}},
                        "next": {"line_id": "next", "release_id": "delta-next", "channels": ["beta"], "ruleset": {"name": "Protect Beta Branch", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    fn contract() -> GateContract {
        let mut branches = BTreeMap::new();
        for (branch, ci, pull, merge) in [
            ("main", "main CI Evidence", "main PR Governance", "main validate-merge"),
            ("next", "next CI Evidence", "next PR Governance", "next validate-merge"),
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
        GateContract {
            contexts: BTreeMap::from([("fongap-labs/delta".to_string(), branches)]),
            trusted_workflows: BTreeMap::new(),
        }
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
    fn unmanaged_and_missing_branches_are_skipped() {
        let policy = branch_policy();
        let reader = FakeReader(BTreeMap::new());
        let facts = resolve_branch_ci_ref_facts(
            &reader,
            "fongap-labs/example",
            &"a".repeat(40),
            "feature/x",
            &policy,
            &contract(),
            &authority(),
            false,
            "fongap-labs/action-worker",
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(facts.role, "unmanaged");
        assert!(!facts.should_run);
    }

    fn push_reader(branch: &str) -> FakeReader {
        let repository = "fongap-labs/delta";
        let sha = "a".repeat(40);
        let parent = "b".repeat(40);
        FakeReader(BTreeMap::from([
            (
                format!("repos/{repository}"),
                json!({"full_name": repository, "private": false, "default_branch": "main"}),
            ),
            (
                format!("repos/{repository}/branches/{branch}"),
                json!({"name": branch, "commit": {"sha": sha}}),
            ),
            (
                format!("repos/{repository}/commits/{sha}"),
                json!({"sha": sha, "parents": [{"sha": parent}]}),
            ),
            (
                format!("repos/{repository}/commits/{sha}/status"),
                json!({"statuses": []}),
            ),
        ]))
    }

    #[test]
    fn beta_pushes_start_ci() {
        let policy = branch_policy();
        let sha = "a".repeat(40);
        let beta = resolve_branch_ci_ref_facts(
            &push_reader("next"),
            "fongap-labs/delta",
            &sha,
            "next",
            &policy,
            &contract(),
            &authority(),
            false,
            "fongap-labs/action-worker",
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(beta.role, "beta");
        assert!(beta.should_run);
    }

    #[test]
    fn merge_queue_refs_resolve_the_base_branch_record() {
        let policy = branch_policy();
        let sha = "a".repeat(40);
        let queue = |base: &str| format!("gh-readonly-queue/{base}/pr-257-{}", "c".repeat(40));
        for (base, expected_role) in [("main", "stable"), ("next", "beta")] {
            let branch = queue(base);
            let encoded = branch.replace('/', "%2F");
            let entries = BTreeMap::from([
                (
                    "repos/fongap-labs/delta".to_string(),
                    json!({"full_name": "fongap-labs/delta", "private": false, "default_branch": "main"}),
                ),
                (
                    format!("repos/fongap-labs/delta/branches/{encoded}"),
                    json!({"name": branch, "commit": {"sha": sha}}),
                ),
                (
                    format!("repos/fongap-labs/delta/commits/{sha}"),
                    json!({"sha": sha, "parents": [{"sha": "b".repeat(40)}]}),
                ),
                (
                    format!("repos/fongap-labs/delta/commits/{sha}/status"),
                    json!({"statuses": []}),
                ),
            ]);
            let facts = resolve_branch_ci_ref_facts(
                &FakeReader(entries),
                "fongap-labs/delta",
                &sha,
                &branch,
                &policy,
                &contract(),
                &authority(),
                false,
                "fongap-labs/action-worker",
                &mut |_| {},
            )
            .unwrap();
            assert_eq!(facts.role, expected_role, "{branch}");
            assert_eq!(facts.branch, branch);
            assert!(!facts.should_run, "merge-group request owns the queue commit: {branch}");
        }
    }

    #[test]
    fn private_completion_wakes_are_strict() {
        assert!(is_private_ci_completion_wake("private-ci-completed-1-2-3-4"));
        for invalid in [
            "private-ci-completed-0-2-3-4",
            "private-ci-completed-1-2-3",
            "private-ci-completed-a-2-3-4",
            "run-pr-governance",
        ] {
            assert!(!is_private_ci_completion_wake(invalid), "{invalid}");
        }
    }

    fn historical_reader(
        branch: &str,
        head: &str,
        requested: &str,
        compare: Option<&str>,
    ) -> FakeReader {
        let repository = "fongap-labs/delta";
        let mut entries = BTreeMap::from([
            (
                format!("repos/{repository}"),
                json!({"full_name": repository, "private": false, "default_branch": "main"}),
            ),
            (
                format!("repos/{repository}/branches/{branch}"),
                json!({"name": branch, "commit": {"sha": head}}),
            ),
            (
                format!("repos/{repository}/commits/{requested}"),
                json!({"sha": requested, "parents": [{"sha": "b".repeat(40)}]}),
            ),
            (
                format!("repos/{repository}/commits/{requested}/status"),
                json!({"statuses": []}),
            ),
        ]);
        if let Some(status) = compare {
            entries.insert(
                format!("repos/{repository}/compare/{requested}...{head}"),
                json!({"status": status}),
            );
        }
        FakeReader(entries)
    }

    #[test]
    fn historical_revalidation_is_admitted_on_a_managed_non_default_branch() {
        let head = "a".repeat(40);
        let requested = "c".repeat(40);
        let facts = resolve_branch_ci_ref_facts(
            &historical_reader("next", &head, &requested, Some("ahead")),
            "fongap-labs/delta",
            &requested,
            "next",
            &branch_policy(),
            &contract(),
            &authority(),
            true,
            "fongap-labs/action-worker",
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(facts.role, "beta");
        assert!(facts.is_revalidation);
        assert!(facts.is_historical);
        assert!(facts.should_run);
    }

    #[test]
    fn historical_revalidation_requires_the_commit_in_branch_history() {
        let head = "a".repeat(40);
        let requested = "c".repeat(40);
        for compare in [Some("diverged"), Some("behind"), None] {
            let error = resolve_branch_ci_ref_facts(
                &historical_reader("next", &head, &requested, compare),
                "fongap-labs/delta",
                &requested,
                "next",
                &branch_policy(),
                &contract(),
                &authority(),
                true,
                "fongap-labs/action-worker",
                &mut |_| {},
            )
            .unwrap_err();
            assert_eq!(error.code, 75, "{compare:?}");
        }
    }

    #[test]
    fn stale_branch_requests_are_rejected_uniformly() {
        let head = "a".repeat(40);
        let requested = "c".repeat(40);
        for branch in ["main", "next"] {
            let error = resolve_branch_ci_ref_facts(
                &historical_reader(branch, &head, &requested, None),
                "fongap-labs/delta",
                &requested,
                branch,
                &branch_policy(),
                &contract(),
                &authority(),
                false,
                "fongap-labs/action-worker",
                &mut |_| {},
            )
            .unwrap_err();
            assert_eq!(error.code, 75, "{branch}");
        }
    }

    #[test]
    fn ancestor_comparison_accepts_only_ahead_or_identical() {
        let base = "a".repeat(40);
        let head = "b".repeat(40);
        for (status, expected) in [
            ("ahead", true),
            ("identical", true),
            ("behind", false),
            ("diverged", false),
        ] {
            let reader = FakeReader(BTreeMap::from([(
                format!("repos/fongap-labs/delta/compare/{base}...{head}"),
                json!({"status": status}),
            )]));
            assert_eq!(
                is_branch_ancestor(&reader, "fongap-labs/delta", &base, &head).unwrap(),
                expected,
                "{status}"
            );
        }
    }
}
