//! Branch CI request admission.

use serde_json::Value;

use crate::ci_decision::{
    should_run_main_ref_ci, wait_for_signed_intake_completion,
};
use crate::ci_evidence::GateContract;
use crate::github::GithubRead;
use crate::policy::{
    branch_names, has_repository_capability, PolicyError, PolicyResult,
};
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

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub fn is_dev_enabled(
    branch_policy: &Value,
    repository: &str,
    grants: &Value,
) -> PolicyResult<bool> {
    let mode = branch_policy.get("dev_merge_mode").and_then(Value::as_str);
    if !matches!(mode, Some("automatic" | "closed"))
        || branch_policy.get("dev_disabled_repositories").is_some()
    {
        return Err(PolicyError::new(
            "Invalid development authorization policy.",
            65,
        ));
    }
    let is_managed = repository
        .strip_prefix("fongap-labs/")
        .is_some_and(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        });
    if !is_managed {
        return Ok(false);
    }
    Ok(mode == Some("automatic") && has_repository_capability(grants, repository, "dev"))
}

#[allow(clippy::too_many_arguments)]
pub fn should_run_central_ci(
    reader: &dyn GithubRead,
    repository: &str,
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
        branch_policy,
        authority,
        wait,
        18,
    )? {
        response = read(reader, &status_path)?;
    }
    should_run_main_ref_ci(
        &response,
        reader,
        control_repository,
        repository,
        sha,
        &control_head,
        current_time_ms(),
        true,
        contract,
        branch_policy,
        authority,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedBranchSnapshot {
    pub branch: String,
    pub sha: String,
    pub tree: String,
}

fn branch_snapshot(value: &Value, branch: &str) -> PolicyResult<ManagedBranchSnapshot> {
    let commit = value.get("commit").unwrap_or(&Value::Null);
    let sha = text(commit, "sha");
    let tree = commit
        .get("commit")
        .and_then(|details| details.get("tree"))
        .and_then(|tree| tree.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !value.is_object()
        || text(value, "name") != branch
        || !commit.is_object()
        || !is_sha(sha)
        || !is_sha(tree)
    {
        return Err(PolicyError::new(
            "Managed branch snapshot is invalid.",
            75,
        ));
    }
    Ok(ManagedBranchSnapshot {
        branch: branch.to_string(),
        sha: sha.to_string(),
        tree: tree.to_string(),
    })
}

pub fn resolve_ordinary_development_branch(
    reader: &dyn GithubRead,
    repository: &str,
    branch_policy: &Value,
    grants: &Value,
) -> PolicyResult<ManagedBranchSnapshot> {
    let is_enabled = is_dev_enabled(branch_policy, repository, grants)?;
    let names = branch_names(branch_policy)?;
    let stable = read(reader, &format!("repos/{repository}/branches/{}", names.stable))
        .map_err(|_| PolicyError::new("Managed branch snapshot is unavailable.", 75))?;
    let development = get_optional(
        reader,
        &format!("repos/{repository}/branches/{}", names.development),
    )?;
    let stable_snapshot = branch_snapshot(&stable, &names.stable)?;
    let Some(development) = development else {
        return Ok(stable_snapshot);
    };
    if !is_enabled {
        return Err(PolicyError::new(
            "Existing development branch is disabled; resolve branch policy first.",
            77,
        ));
    }
    branch_snapshot(&development, &names.development)
}

pub fn assert_ordinary_development_target(
    reader: &dyn GithubRead,
    repository: &str,
    target_branch: &str,
    branch_policy: &Value,
    grants: &Value,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    let role = names.role_of(target_branch);
    if role == Some("beta") {
        let metadata = read(reader, &format!("repos/{repository}"))?;
        let beta = get_optional(
            reader,
            &format!("repos/{repository}/branches/{target_branch}"),
        )?;
        let valid = metadata.get("full_name").and_then(Value::as_str) == Some(repository)
            && metadata.get("private").and_then(Value::as_bool) == Some(false)
            && beta.as_ref().is_some_and(|beta| {
                beta.get("name").and_then(Value::as_str) == Some(target_branch)
                    && beta
                        .get("commit")
                        .and_then(|commit| commit.get("sha"))
                        .and_then(Value::as_str)
                        .is_some_and(is_sha)
            });
        if !valid {
            return Err(PolicyError::new(
                "Beta CI requires an existing public beta branch.",
                75,
            ));
        }
        return Ok(());
    }
    if role != Some("stable") && role != Some("development") {
        return Err(PolicyError::new(
            "Ordinary PR target branch is invalid.",
            65,
        ));
    }
    let target = resolve_ordinary_development_branch(reader, repository, branch_policy, grants)?;
    if target.branch != target_branch {
        return Err(PolicyError::new(
            format!(
                "Ordinary PR must target {}; stable requires an authorized development transfer.",
                target.branch
            ),
            77,
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_branch_ci_ref_facts(
    reader: &dyn GithubRead,
    repository: &str,
    requested_sha: &str,
    requested_branch: &str,
    branch_policy: &Value,
    grants: &Value,
    contract: &GateContract,
    authority: &StatusAuthority,
    is_revalidation: bool,
    control_repository: &str,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<BranchCiFacts> {
    if !crate::is_repository_name(repository) || !is_sha(requested_sha) {
        return Err(PolicyError::new("Branch CI identity is invalid.", 64));
    }
    let names = branch_names(branch_policy)?;
    // The native merge queue pushes a temporary copy of its base branch. That ref is
    // the base branch's CI, not an unmanaged branch, so resolve the role from the
    // first segment after the queue prefix while still reading the queue ref itself.
    let role_branch = requested_branch
        .strip_prefix("gh-readonly-queue/")
        .and_then(|rest| rest.split('/').next())
        .unwrap_or(requested_branch);
    let Some(role) = names.role_of(role_branch) else {
        return Ok(BranchCiFacts::skipped(
            repository,
            "unmanaged",
            "unmanaged",
            requested_sha,
        ));
    };
    // A queued combined commit is validated by the merge-group request, whose evidence is bound
    // to the queue scope. Running branch CI on the same commit duplicates the full test run and
    // publishes branch-scoped statuses that no queue gate can consume.
    if requested_branch.starts_with("gh-readonly-queue/") {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            role,
            requested_sha,
        ));
    }
    if is_revalidation && role != "stable" {
        return Err(PolicyError::new(
            "Historical CI revalidation is available only for the stable branch.",
            64,
        ));
    }
    let metadata = read(reader, &format!("repos/{repository}"))?;
    if text(&metadata, "full_name") != repository {
        return Err(PolicyError::new(
            "Branch CI repository identity could not be verified.",
            75,
        ));
    }
    if role == "stable" && text(&metadata, "default_branch") != names.stable {
        return Err(PolicyError::new(
            "Formal CI requires the repository's stable default branch.",
            75,
        ));
    }
    if role == "development" && !is_dev_enabled(branch_policy, repository, grants)? {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            role,
            requested_sha,
        ));
    }
    if role == "beta" && metadata.get("private").and_then(Value::as_bool) != Some(false) {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            role,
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
            role,
            requested_sha,
        ));
    };
    if text(&reference, "name") != requested_branch {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            role,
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
    if role != "stable" && current_sha != requested_sha {
        return Ok(BranchCiFacts::skipped(
            repository,
            requested_branch,
            role,
            requested_sha,
        ));
    }
    if role == "stable" && current_sha != requested_sha && !is_revalidation {
        return Err(PolicyError::new(
            "Stable branch CI request is stale; the branch has moved.",
            75,
        ));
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
    // Development evidence is only consumed with an explicit PR or merge-group
    // scope. A branch push carries neither, so it never starts CI.
    let mut should_run = role != "development";
    if role == "stable" {
        should_run = should_run_central_ci(
            reader,
            repository,
            requested_sha,
            control_repository,
            contract,
            branch_policy,
            authority,
            wait,
        )?;
    }
    Ok(BranchCiFacts {
        repository: repository.to_string(),
        branch: requested_branch.to_string(),
        role: role.to_string(),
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

pub fn assert_dev_ci_dispatch_source(
    reader: &dyn GithubRead,
    scope: &crate::ci_scope::PrCiScope,
    branch_policy: &Value,
    security_policy: &Value,
    bridge_template: &str,
) -> PolicyResult<()> {
    let source = reader
        .get(&format!("repos/{}", scope.repository))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    if !source.is_object()
        || !source.get("private").is_some_and(Value::is_boolean)
        || source.get("full_name").and_then(Value::as_str) != Some(scope.repository.as_str())
    {
        return Err(PolicyError::new(
            "Dev CI dispatch requires a verified repository with known visibility.",
            75,
        ));
    }
    if source.get("private").and_then(Value::as_bool) == Some(true)
        && !crate::private_ci::has_admitted_private_dev_ci(
            reader,
            &scope.repository,
            scope.pr_number,
            &scope.base_sha,
            &scope.head_sha,
            branch_policy,
            security_policy,
            bridge_template,
        )
    {
        return Err(PolicyError::new(
            "Private dev CI dispatch requires an approved source-owned CI caller.",
            75,
        ));
    }
    Ok(())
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
        json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}, "dev_merge_mode": "automatic"})
    }

    fn contract() -> GateContract {
        let mut contexts = BTreeMap::new();
        for role in ["stable", "development", "beta"] {
            contexts.insert(
                role.to_string(),
                [
                    ("ci_evidence".to_string(), format!("{role} CI Evidence")),
                    ("pr_governance".to_string(), format!("{role} PR Governance")),
                    ("merge_validation".to_string(), format!("{role} validate-merge")),
                ]
                .into_iter()
                .collect(),
            );
        }
        GateContract {
            contexts,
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
        let grants = json!({"fongap-labs/example": ["pr"]});
        let reader = FakeReader(BTreeMap::new());
        let facts = resolve_branch_ci_ref_facts(
            &reader,
            "fongap-labs/example",
            &"a".repeat(40),
            "feature/x",
            &policy,
            &grants,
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
        ]))
    }

    #[test]
    fn development_pushes_do_not_start_unpublishable_ci_but_beta_pushes_do() {
        let policy = branch_policy();
        let grants = json!({"fongap-labs/delta": ["dev"]});
        let sha = "a".repeat(40);
        let dev = resolve_branch_ci_ref_facts(
            &push_reader("dev"),
            "fongap-labs/delta",
            &sha,
            "dev",
            &policy,
            &grants,
            &contract(),
            &authority(),
            false,
            "fongap-labs/action-worker",
            &mut |_| {},
        )
        .unwrap();
        assert_eq!(dev.role, "development");
        assert!(!dev.should_run);
        let beta = resolve_branch_ci_ref_facts(
            &push_reader("next"),
            "fongap-labs/delta",
            &sha,
            "next",
            &policy,
            &grants,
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
    fn merge_queue_refs_take_the_base_branch_role() {
        let policy = branch_policy();
        let grants = json!({"fongap-labs/delta": ["pr"]});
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
                &grants,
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

    #[test]
    fn ordinary_targets_resolve_the_live_development_branch() {
        let repository = "fongap-labs/example";
        let stable_sha = "a".repeat(40);
        let dev_sha = "b".repeat(40);
        let tree = "c".repeat(40);
        let stable = json!({"name": "main", "commit": {"sha": stable_sha, "commit": {"tree": {"sha": tree}}}});
        let development = json!({"name": "dev", "commit": {"sha": dev_sha, "commit": {"tree": {"sha": tree}}}});
        let policy = branch_policy();
        let stable_only = FakeReader(BTreeMap::from([(
            format!("repos/{repository}/branches/main"),
            stable.clone(),
        )]));
        let grants = json!({repository: ["pr"]});
        assert_eq!(
            resolve_ordinary_development_branch(&stable_only, repository, &policy, &grants)
                .unwrap()
                .branch,
            "main"
        );
        let both = FakeReader(BTreeMap::from([
            (format!("repos/{repository}/branches/main"), stable),
            (format!("repos/{repository}/branches/dev"), development),
        ]));
        assert_eq!(
            resolve_ordinary_development_branch(&both, repository, &policy, &json!({repository: ["dev"]}))
                .unwrap()
                .branch,
            "dev"
        );
        assert!(resolve_ordinary_development_branch(&both, repository, &policy, &grants).is_err());
        let beta = FakeReader(BTreeMap::from([
            (format!("repos/{repository}"), json!({"full_name": repository, "private": true})),
            (format!("repos/{repository}/branches/next"), json!({"name": "next", "commit": {"sha": stable_sha}})),
        ]));
        assert!(assert_ordinary_development_target(&beta, repository, "next", &policy, &grants).is_err());
    }

    #[test]
    fn dev_is_disabled_without_its_capability() {
        assert!(is_dev_enabled(&branch_policy(), "fongap-labs/example", &json!({"fongap-labs/example": ["pr"]})).unwrap() == false);
        assert!(is_dev_enabled(&branch_policy(), "fongap-labs/example", &json!({"fongap-labs/example": ["dev"]})).unwrap());
        assert!(is_dev_enabled(&json!({"branch_roles": {}, "dev_merge_mode": "maybe"}), "fongap-labs/example", &json!({})).is_err());
    }
}
