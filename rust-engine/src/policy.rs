//! Deterministic policy resolution shared by the production CLI.
//!
//! These functions replace the former TypeScript policy scripts. They are pure:
//! callers read files and environment variables, then pass plain values in.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde_json::Value;
use sha2::{Digest, Sha256};

pub const REPOSITORY_CAPABILITIES: [&str; 6] = [
    "pr",
    "task",
    "merge-queue",
    "release-source",
    "release-target",
    "deploy",
];

/// Release channel roles are semantics, never branch names. Additional managed
/// branches are declared in policy and resolved without code changes.
pub const RELEASE_ROLES: [&str; 2] = ["stable", "beta"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyError {
    pub message: String,
    pub code: u8,
}

impl PolicyError {
    pub fn new(message: impl Into<String>, code: u8) -> Self {
        Self {
            message: message.into(),
            code,
        }
    }

    fn contract(message: impl Into<String>) -> Self {
        Self::new(message, 65)
    }

    fn usage(message: impl Into<String>) -> Self {
        Self::new(message, 64)
    }

    #[allow(dead_code)]
    fn retry(message: impl Into<String>) -> Self {
        Self::new(message, 75)
    }

    fn permission(message: impl Into<String>) -> Self {
        Self::new(message, 77)
    }
}

impl fmt::Display for PolicyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

pub type PolicyResult<T> = Result<T, PolicyError>;

fn is_object(value: &Value) -> bool {
    value.is_object()
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn is_repository(value: &str) -> bool {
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

fn is_owner(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn belongs_to_owner(repository: &str, owner: &str) -> bool {
    repository
        .split('/')
        .next()
        .is_some_and(|value| value.eq_ignore_ascii_case(owner))
}

fn is_capability(value: &str) -> bool {
    REPOSITORY_CAPABILITIES.contains(&value)
}

// ---------------------------------------------------------------------------
// Branch policy
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchNames {
    entries: Vec<(String, String)>,
}

fn valid_role_name(role: &str) -> bool {
    !role.is_empty()
        && role.as_bytes()[0].is_ascii_lowercase()
        && role
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn valid_branch_name(branch: &str) -> bool {
    !branch.is_empty()
        && branch
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

impl BranchNames {
    pub fn for_role(&self, role: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(name, _)| name == role)
            .map(|(_, branch)| branch.as_str())
    }

    pub fn role_of(&self, branch: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(_, value)| value == branch)
            .map(|(role, _)| role.as_str())
    }

    pub fn all(&self) -> Vec<&str> {
        self.entries.iter().map(|(_, branch)| branch.as_str()).collect()
    }

    pub fn roles(&self) -> Vec<&str> {
        self.entries.iter().map(|(role, _)| role.as_str()).collect()
    }

    pub fn stable(&self) -> &str {
        self.for_role("stable").unwrap_or("")
    }

    pub fn beta(&self) -> &str {
        self.for_role("beta").unwrap_or("")
    }

    pub fn is_release_role(role: &str) -> bool {
        RELEASE_ROLES.contains(&role)
    }
}

pub fn branch_names(policy: &Value) -> PolicyResult<BranchNames> {
    let roles = policy
        .get("branch_roles")
        .and_then(Value::as_object)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| PolicyError::contract("Managed branch role policy is invalid."))?;
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut seen = BTreeSet::new();
    for (role, value) in roles {
        let branch = value.as_str().unwrap_or("");
        // Older policy documents carry the frozen-prefix declaration beside roles.
        // It is not a managed branch role and is ignored after validation.
        if role == "legacy_prefix" {
            let prefix = branch.strip_suffix('/').unwrap_or("");
            if !prefix.is_empty()
                && !prefix.starts_with('/')
                && !prefix.contains("//")
                && prefix
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
            {
                continue;
            }
            return Err(PolicyError::contract(
                "Managed branch role policy is invalid.",
            ));
        }
        if !valid_role_name(role) || !valid_branch_name(branch) || !seen.insert(branch.to_string()) {
            return Err(PolicyError::contract(
                "Managed branch role policy is invalid.",
            ));
        }
        entries.push((role.clone(), branch.to_string()));
    }
    // Release defaults require a stable role; additional managed branches and
    // beta are optional so a single-branch repository stays valid.
    if !entries.iter().any(|(role, _)| role == "stable") {
        return Err(PolicyError::contract(
            "Managed branch role policy is invalid.",
        ));
    }
    entries.sort_by(|left, right| {
        let rank = |role: &str| match role {
            "stable" => 0,
            "beta" => 1,
            _ => 2,
        };
        (rank(&left.0), &left.0).cmp(&(rank(&right.0), &right.0))
    });
    Ok(BranchNames { entries })
}

pub fn branch_name_for_role(policy: &Value, role: &str) -> PolicyResult<String> {
    branch_names(policy)?
        .for_role(role)
        .map(str::to_string)
        .ok_or_else(|| PolicyError::contract("Managed branch role policy is invalid."))
}

fn safe_context(value: Option<&Value>) -> Option<&str> {
    let value = value?.as_str()?;
    let has_control = value.chars().any(|character| {
        let code = character as u32;
        code < 32 || code == 127
    });
    (value.trim() == value && !value.is_empty() && value.len() <= 100 && !has_control)
        .then_some(value)
}

/// Resolves `resolve-branch-policy` output lines from the branch policy and
/// gate contract. When `role_branch` is supplied only `TARGET_ROLE` is emitted.
pub fn resolve_branch_policy_output(
    policy: &Value,
    contract: &Value,
    role_branch: Option<&str>,
) -> PolicyResult<Vec<String>> {
    let names = branch_names(policy)?;
    if let Some(branch) = role_branch {
        return Ok(vec![format!(
            "TARGET_ROLE={}",
            names.role_of(branch).unwrap_or("unmanaged")
        )]);
    }
    if contract.get("schema_version").and_then(Value::as_i64) != Some(1) {
        return Err(PolicyError::contract(
            "Invalid gate contract schema version.",
        ));
    }
    let contexts = contract
        .get("branch_status_contexts")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            PolicyError::contract("Invalid gate contract: branch_status_contexts.")
        })?;
    let declared_roles: BTreeSet<&str> = names.roles().into_iter().collect();
    for role in contexts.keys() {
        if !declared_roles.contains(role.as_str()) {
            return Err(PolicyError::contract(format!(
                "Invalid gate contract: branch_status_contexts.{role} is not declared."
            )));
        }
    }
    let mut output = Vec::new();
    let mut seen = BTreeSet::new();
    for role in names.roles() {
        let entry = contexts.get(role).and_then(Value::as_object).ok_or_else(|| {
            PolicyError::contract(format!("Invalid gate contract: branch_status_contexts.{role}"))
        })?;
        if entry.len() != 3 {
            return Err(PolicyError::contract(format!(
                "Invalid gate contract: branch_status_contexts.{role} has missing or unsupported keys."
            )));
        }
        let gate = |key: &str| -> PolicyResult<&str> {
            safe_context(entry.get(key)).ok_or_else(|| {
                PolicyError::contract(format!(
                    "Invalid gate contract: branch_status_contexts.{role}.{key}"
                ))
            })
        };
        let pr_governance = gate("pr_governance")?;
        let ci_evidence = gate("ci_evidence")?;
        let merge_validation = gate("merge_validation")?;
        for context in [pr_governance, ci_evidence, merge_validation] {
            if !seen.insert(context.to_ascii_lowercase()) {
                return Err(PolicyError::contract(
                    "Invalid gate contract: status contexts must be unique.",
                ));
            }
        }
        let prefix = role.to_ascii_uppercase();
        let branch = names.for_role(role).unwrap_or("");
        output.push(format!("{prefix}_BRANCH={branch}"));
        output.push(format!("{prefix}_PR_GOVERNANCE={pr_governance}"));
        output.push(format!("{prefix}_CI_EVIDENCE={ci_evidence}"));
        output.push(format!("{prefix}_MERGE_GATE={merge_validation}"));
    }
    let managed = names
        .all()
        .iter()
        .map(|value| format!("\"{value}\""))
        .collect::<Vec<String>>()
        .join(",");
    output.push(format!("MANAGED_BRANCHES=[{managed}]"));
    Ok(output)
}

// ---------------------------------------------------------------------------
// Repository policy
// ---------------------------------------------------------------------------

pub type RepositoryGrants = BTreeMap<String, Vec<String>>;

fn parse_capability_list(repository: &str, value: &Value) -> PolicyResult<Vec<String>> {
    let list = value.as_array().ok_or_else(|| {
        PolicyError::contract(format!(
            "::error::Invalid capabilities for repository in AW_REPOSITORY_POLICY: {repository}."
        ))
    })?;
    let mut seen = BTreeSet::new();
    let mut capabilities = Vec::new();
    for item in list {
        let capability = item.as_str().unwrap_or("");
        if !is_capability(capability) || !seen.insert(capability) {
            return Err(PolicyError::contract(format!(
                "::error::Invalid capabilities for repository in AW_REPOSITORY_POLICY: {repository}."
            )));
        }
        capabilities.push(capability.to_string());
    }
    if capabilities.is_empty() {
        return Err(PolicyError::contract(format!(
            "::error::Invalid capabilities for repository in AW_REPOSITORY_POLICY: {repository}."
        )));
    }
    Ok(capabilities)
}

pub fn parse_repository_policy(value: &Value) -> PolicyResult<RepositoryGrants> {
    let object = value.as_object().ok_or_else(|| {
        PolicyError::contract(
            "::error::AW_REPOSITORY_POLICY must be a non-empty repository policy JSON object.",
        )
    })?;
    if object.is_empty() {
        return Err(PolicyError::contract(
            "::error::AW_REPOSITORY_POLICY must be a non-empty repository policy JSON object.",
        ));
    }
    let mut policy = RepositoryGrants::new();
    for (repository, capabilities) in object {
        if !is_repository(repository) {
            return Err(PolicyError::contract(format!(
                "::error::Invalid repository in AW_REPOSITORY_POLICY: {repository}."
            )));
        }
        policy.insert(
            repository.clone(),
            parse_capability_list(repository, capabilities)?,
        );
    }
    Ok(policy)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionedRepositoryPolicy {
    pub grants: RepositoryGrants,
    pub excluded_repositories: Vec<String>,
}

pub fn parse_versioned_repository_policy(
    value: &Value,
    owner: &str,
) -> PolicyResult<VersionedRepositoryPolicy> {
    if !is_owner(owner)
        || !is_object(value)
        || value.get("schema_version").and_then(Value::as_i64) != Some(1)
        || !text(value, "organization")
            .is_some_and(|organization| organization.eq_ignore_ascii_case(owner))
        || !value.get("grants").is_some_and(Value::is_object)
        || !value.get("excluded_repositories").is_some_and(Value::is_array)
    {
        return Err(PolicyError::contract(
            "::error::Repository access policy schema is invalid.",
        ));
    }
    let grants_value = value.get("grants").cloned().unwrap_or(Value::Null);
    let grants = parse_repository_policy(&grants_value).map_err(|_| {
        PolicyError::contract("::error::Repository access policy schema is invalid.")
    })?;
    if grants.keys().any(|name| !belongs_to_owner(name, owner)) {
        return Err(PolicyError::contract(
            "::error::Repository access policy contains an outside organization.",
        ));
    }
    let empty = Vec::new();
    let mut excluded = Vec::new();
    for item in value
        .get("excluded_repositories")
        .and_then(Value::as_array)
        .unwrap_or(&empty)
    {
        let name = item.as_str().unwrap_or("");
        if !is_repository(name) || !belongs_to_owner(name, owner) || excluded.contains(&name.to_string()) {
            return Err(PolicyError::contract(
                "::error::Repository access policy exclusions are invalid.",
            ));
        }
        excluded.push(name.to_string());
    }
    Ok(VersionedRepositoryPolicy {
        grants,
        excluded_repositories: excluded,
    })
}

fn normalized_grants(value: &Value) -> PolicyResult<RepositoryGrants> {
    let mut policy = parse_repository_policy(value)?;
    for capabilities in policy.values_mut() {
        capabilities.sort();
    }
    Ok(policy)
}

pub fn assert_repository_policies_match(configured: &Value, versioned: &Value) -> PolicyResult<()> {
    if normalized_grants(configured)? == normalized_grants(versioned)? {
        Ok(())
    } else {
        Err(PolicyError::contract(
            "::error::AW_REPOSITORY_POLICY differs from the versioned migration fallback.",
        ))
    }
}

pub fn read_configured_repository_policy(
    raw: &str,
    owner: &str,
) -> PolicyResult<Option<RepositoryGrants>> {
    if raw.trim().is_empty() {
        return Ok(None);
    }
    if !is_owner(owner) {
        return Err(PolicyError::contract(
            "::error::GitHub repository owner context is invalid.",
        ));
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| {
        PolicyError::contract("::error::AW_REPOSITORY_POLICY is invalid JSON.")
    })?;
    let policy = parse_repository_policy(&value)
        .map_err(|_| PolicyError::contract("::error::AW_REPOSITORY_POLICY has an invalid schema."))?;
    if policy.keys().any(|repository| !belongs_to_owner(repository, owner)) {
        return Err(PolicyError::contract(
            "::error::AW_REPOSITORY_POLICY contains a repository outside the authorized owner.",
        ));
    }
    Ok(Some(policy))
}

/// Resolves the effective grants from the runtime policy and the versioned
/// migration fallback. Split policy state is rejected.
pub fn effective_repository_grants(
    raw_configured: &str,
    versioned: &Value,
    owner: &str,
    is_actions_runtime: bool,
) -> PolicyResult<(RepositoryGrants, Vec<String>)> {
    if is_actions_runtime && raw_configured.trim().is_empty() {
        return Err(PolicyError::contract(
            "::error::AW_REPOSITORY_POLICY is required in GitHub Actions.",
        ));
    }
    let versioned = parse_versioned_repository_policy(versioned, owner)?;
    let configured = read_configured_repository_policy(raw_configured, owner)?;
    if let Some(configured) = &configured {
        let configured_value = serde_json::to_value(configured).unwrap_or(Value::Null);
        let versioned_value = serde_json::to_value(&versioned.grants).unwrap_or(Value::Null);
        assert_repository_policies_match(&configured_value, &versioned_value)?;
    }
    Ok((
        configured.unwrap_or(versioned.grants),
        versioned.excluded_repositories,
    ))
}

pub fn resolve_repository_owner(repository: &str, owner_value: Option<&str>) -> PolicyResult<String> {
    let repository_owner = repository.split('/').next().unwrap_or("");
    let valid_repository = repository.trim().is_empty() || is_repository(repository);
    let configured_owner = owner_value.unwrap_or("").trim();
    if !valid_repository
        || (!configured_owner.is_empty() && !is_owner(configured_owner))
        || (!repository_owner.is_empty()
            && !configured_owner.is_empty()
            && !repository_owner.eq_ignore_ascii_case(configured_owner))
    {
        return Err(PolicyError::contract(
            "::error::GitHub repository owner context is invalid.",
        ));
    }
    let owner = if repository_owner.is_empty() {
        configured_owner
    } else {
        repository_owner
    };
    if !is_owner(owner) {
        return Err(PolicyError::contract(
            "::error::GitHub repository owner context is unavailable.",
        ));
    }
    Ok(owner.to_string())
}

pub fn assert_stable_publication_branch(
    branch_policy: &Value,
    branch: &str,
) -> PolicyResult<()> {
    if branch_names(branch_policy)?.role_of(branch) != Some("stable") {
        return Err(PolicyError::new(
            "Publication requires the stable branch.",
            75,
        ));
    }
    Ok(())
}

/// Artifact names are scoped to their managed branch channel.
pub fn branch_release_artifact_name(
    branch_policy: &Value,
    branch: &str,
    name: &str,
) -> PolicyResult<String> {
    let names = branch_names(branch_policy)?;
    let role = names.role_of(branch);
    let valid_name = {
        let bytes = name.as_bytes();
        !bytes.is_empty()
            && bytes[0].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    if !valid_name
        || names
            .all()
            .into_iter()
            .any(|managed| name.starts_with(&format!("{managed}-beta-")))
    {
        return Err(PolicyError::new(
            "Release artifact name is invalid or reserved.",
            65,
        ));
    }
    let result = match role {
        Some("stable") => name.to_string(),
        Some("beta") => format!("{branch}-beta-{name}"),
        _ => {
            return Err(PolicyError::new(
                "Release artifact channel or name length is invalid.",
                65,
            ))
        }
    };
    if result.len() > 128 {
        return Err(PolicyError::new(
            "Release artifact channel or name length is invalid.",
            65,
        ));
    }
    Ok(result)
}

pub fn is_product_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub fn assert_branch_release_version(
    branch_policy: &Value,
    branch: &str,
    version: &str,
    is_prerelease: bool,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    let normalized = version.strip_prefix('v').unwrap_or(version);
    let pattern = regex::Regex::new(crate::release::RELEASE_VERSION_PATTERN).expect("release version");
    let release_branch = names
        .role_of(branch)
        .is_some_and(BranchNames::is_release_role);
    if release_branch
        && pattern.is_match(normalized)
        && normalized.contains("-beta.") == is_prerelease
    {
        return Ok(());
    }
    Err(PolicyError::new(
        "Release version or channel does not match the requested publication.",
        65,
    ))
}

/// Route bounds are supplied by the organization per release channel.
/// A repository without routes may publish from stable only; every other
/// managed role needs an explicit range. Channel ranges never overlap.
pub fn assert_release_route_version(
    policy: &Value,
    repository: &str,
    branch: &str,
    version: &str,
) -> PolicyResult<()> {
    let invalid =
        || PolicyError::new("Release route version bounds are not configured or are invalid.", 65);
    let names = branch_names(policy)?;
    let role = names
        .role_of(branch)
        .ok_or_else(|| PolicyError::new("Release route branch is not managed.", 65))?;
    let routes = policy
        .get("release_routes")
        .and_then(|value| value.get(repository));
    let Some(routes) = routes else {
        if role == "stable" {
            return Ok(());
        }
        return Err(PolicyError::new(
            "This repository has no configured release route for the branch role.",
            65,
        ));
    };
    let routes = routes.as_object().ok_or_else(invalid)?;
    let parse = |value: &str| -> Option<Vec<String>> {
        let parts: Vec<String> = value.split('.').map(str::to_string).collect();
        (parts.len() == 3 && parts.iter().all(|p| !p.is_empty()
            && p.bytes().all(|b| b.is_ascii_digit())
            && (p.len() == 1 || !p.starts_with('0')))).then_some(parts)
    };
    let compare = |a: &[String], b: &[String]| {
        a.iter().zip(b).map(|(x,y)| x.len().cmp(&y.len()).then_with(|| x.cmp(y)))
            .find(|order| !order.is_eq()).unwrap_or(std::cmp::Ordering::Equal)
    };
    // Role keys are the current contract. Branch-name keys remain readable
    // only while the previously distributed engine is being replaced.
    let bounds = |role: &str| -> PolicyResult<(Vec<String>, Vec<String>)> {
        let configured = routes.get(role).or_else(|| {
            names
                .for_role(role)
                .and_then(|branch| routes.get(branch))
        });
        let range = configured.and_then(Value::as_object).ok_or_else(invalid)?;
        if range.len() != 2 { return Err(invalid()); }
        let min = range.get("min_inclusive").and_then(Value::as_str).and_then(parse).ok_or_else(invalid)?;
        let max = range.get("max_exclusive").and_then(Value::as_str).and_then(parse).ok_or_else(invalid)?;
        if !compare(&min, &max).is_lt() { return Err(invalid()); }
        Ok((min, max))
    };
    let mut ranges = Vec::new();
    for candidate in names.roles() {
        if BranchNames::is_release_role(candidate) {
            ranges.push((candidate, bounds(candidate)?));
        }
    }
    for left in 0..ranges.len() {
        for right in left + 1..ranges.len() {
            let (_, (left_min, left_max)) = &ranges[left];
            let (_, (right_min, right_max)) = &ranges[right];
            if compare(left_max, right_min).is_gt() && compare(right_max, left_min).is_gt() {
                return Err(invalid());
            }
        }
    }
    let (_, (min, max)) = ranges
        .iter()
        .find(|(name, _)| *name == role)
        .ok_or_else(|| PolicyError::new("Release route requires a declared release channel role.", 65))?;
    let base = version.strip_prefix('v').unwrap_or(version).split("-beta.").next().unwrap_or("");
    let current = parse(base).ok_or_else(invalid)?;
    if compare(&current, min).is_lt() || !compare(&current, max).is_lt() {
        return Err(PolicyError::new("Release version is outside the configured route range.", 65));
    }
    Ok(())
}

/// Validate the actual Git tag, not just the manifest's claimed version or channel.
pub fn assert_branch_release_tag(
    branch_policy: &Value,
    branch: &str,
    release_key: &str,
    version: &str,
    is_prerelease: bool,
    tag: &str,
) -> PolicyResult<()> {
    assert_branch_release_version(branch_policy, branch, version, is_prerelease)?;
    let key_ok = !release_key.is_empty()
        && release_key.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        });
    let channel_ok = if is_prerelease {
        let (base, prerelease) = version.split_once("-beta.").unwrap_or(("", ""));
        let parts: Vec<&str> = base.split('.').collect();
        (3..=4).contains(&parts.len())
            && parts
                .iter()
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
            && !prerelease.is_empty()
            && !prerelease.starts_with('0')
            && prerelease.bytes().all(|b| b.is_ascii_digit())
    } else {
        let parts: Vec<&str> = version.split('.').collect();
        (3..=4).contains(&parts.len())
            && parts
                .iter()
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    };
    if !key_ok || tag != format!("v{version}") || !channel_ok {
        return Err(PolicyError::new(
            "Release tag does not match the verified branch and version.",
            65,
        ));
    }
    Ok(())
}

pub fn scoped_release_repositories(
    policy: &Value,
    control_repository: &str,
) -> PolicyResult<Vec<String>> {
    let (_, control_name) = control_repository
        .split_once('/')
        .filter(|(owner, name)| !owner.is_empty() && !name.is_empty())
        .ok_or_else(|| PolicyError::usage("::error::A valid control repository is required."))?;
    let mut names = BTreeSet::new();
    names.insert(control_name.to_string());
    for capability in ["release-source", "release-target"] {
        for repository in repositories_for_capability(policy, capability)? {
            let scope = resolve_github_api_scope(
                &repository,
                control_repository,
                policy,
                capability,
            )?;
            names.insert(scope.repository_name);
        }
    }
    Ok(names.into_iter().collect())
}

pub fn repositories_for_capability(value: &Value, capability: &str) -> PolicyResult<Vec<String>> {
    let policy = parse_repository_policy(value)?;
    let mut repositories: Vec<String> = policy
        .into_iter()
        .filter(|(_, capabilities)| capabilities.iter().any(|item| item == capability))
        .map(|(repository, _)| repository)
        .collect();
    repositories.sort();
    Ok(repositories)
}

pub fn should_run_intake_capability(
    value: &Value,
    capability: &str,
    requested: &str,
) -> PolicyResult<bool> {
    let policy = parse_repository_policy(value)?;
    if requested.is_empty() || !policy.contains_key(requested) {
        return Ok(true);
    }
    Ok(policy
        .get(requested)
        .is_some_and(|capabilities| capabilities.iter().any(|item| item == capability)))
}

pub fn has_repository_capability(value: &Value, repository: &str, capability: &str) -> bool {
    parse_repository_policy(value)
        .ok()
        .and_then(|policy| policy.get(repository).cloned())
        .is_some_and(|capabilities| capabilities.iter().any(|item| item == capability))
}

pub fn validate_repository_capability(
    repository: &str,
    value: &Value,
    capability: &str,
) -> PolicyResult<()> {
    if !is_repository(repository) {
        return Err(PolicyError::usage(
            "::error::Invalid repository. Enter it as owner/name.",
        ));
    }
    let policy = parse_repository_policy(value)?;
    if policy
        .get(repository)
        .is_some_and(|capabilities| capabilities.iter().any(|item| item == capability))
    {
        Ok(())
    } else {
        Err(PolicyError::permission(format!(
            "::error::Repository is not allowed for {capability}."
        )))
    }
}

pub fn intake_read_repository_names(
    control_repository: &str,
    policy_repository_names: &[String],
) -> PolicyResult<String> {
    if !is_repository(control_repository) {
        return Err(PolicyError::contract(
            "::error::Intake control repository must be owner/repository.",
        ));
    }
    let control_name = control_repository.split('/').nth(1).unwrap_or("");
    if policy_repository_names
        .iter()
        .any(|name| !is_owner(name) || name == "." || name == "..")
    {
        return Err(PolicyError::contract(
            "::error::Intake scope contains invalid repository names.",
        ));
    }
    let mut names = vec![control_name.to_string()];
    for name in policy_repository_names {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    Ok(names.join(","))
}

// ---------------------------------------------------------------------------
// GitHub API scope
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubApiScope {
    pub owner: String,
    pub repository_name: String,
    pub is_control_repository: bool,
}

pub fn resolve_github_api_scope(
    target_repository: &str,
    control_repository: &str,
    policy: &Value,
    capability: &str,
) -> PolicyResult<GithubApiScope> {
    if !is_repository(control_repository) {
        return Err(PolicyError::usage(
            "::error::GITHUB_REPOSITORY must be owner/repository.",
        ));
    }
    if capability == "managed" {
        if !parse_repository_policy(policy)?.contains_key(target_repository) {
            return Err(PolicyError::permission(format!(
                "::error::Repository is not managed by this control plane: {target_repository}."
            )));
        }
    } else {
        validate_repository_capability(target_repository, policy, capability)?;
    }
    let control_owner = control_repository.split('/').next().unwrap_or("");
    let target_owner = target_repository.split('/').next().unwrap_or("");
    let target_name = target_repository.split('/').nth(1).unwrap_or("");
    if !control_owner.eq_ignore_ascii_case(target_owner) {
        return Err(PolicyError::permission(format!(
            "::error::GitHub App API scope requires a managed repository in {control_owner}: {target_repository}. Cross-owner access requires a separate reviewed installation policy."
        )));
    }
    Ok(GithubApiScope {
        owner: control_owner.to_string(),
        repository_name: target_name.to_string(),
        is_control_repository: control_repository.eq_ignore_ascii_case(target_repository),
    })
}

// ---------------------------------------------------------------------------
// PR payload, CI jobs, fingerprint
// ---------------------------------------------------------------------------

fn is_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn validate_pr_payload(
    value: &Value,
    branch_policy: &Value,
    allow_target_branch: bool,
    allow_next_ci: bool,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    let object = value.as_object().ok_or_else(|| {
        PolicyError::usage("::error::PR dispatch payload does not match contracts/pr-task.json.")
    })?;
    let invalid = || {
        PolicyError::usage("::error::PR dispatch payload does not match contracts/pr-task.json.")
    };
    let required = ["pr_number", "repository", "request_id", "schema_version"];
    let mut allowed: BTreeSet<&str> = required.into_iter().collect();
    allowed.insert("head_sha");
    if allow_target_branch {
        allowed.insert("target_branch");
    }
    if object.keys().any(|key| !allowed.contains(key.as_str()))
        || required.iter().any(|key| !object.contains_key(*key))
    {
        return Err(invalid());
    }
    if object.get("schema_version").and_then(Value::as_str) != Some("1") {
        return Err(invalid());
    }
    let target_branch = object
        .get("target_branch")
        .and_then(Value::as_str)
        .unwrap_or("");
    let target_role = names.role_of(target_branch);
    if object.contains_key("target_branch")
        && (!allow_target_branch
            || !(target_role == Some("stable")
                || (allow_next_ci && target_role == Some("beta")))
            || object.get("head_sha").and_then(Value::as_str).is_none())
    {
        return Err(invalid());
    }
    let request_id = object.get("request_id").and_then(Value::as_str).unwrap_or("");
    if !is_request_id(request_id) {
        return Err(invalid());
    }
    if !object
        .get("repository")
        .and_then(Value::as_str)
        .is_some_and(is_repository)
    {
        return Err(invalid());
    }
    if !object
        .get("pr_number")
        .and_then(Value::as_f64)
        .is_some_and(|number| number >= 1.0 && number.fract() == 0.0 && number <= 9_007_199_254_740_991.0)
    {
        return Err(invalid());
    }
    if object.contains_key("head_sha")
        && !object.get("head_sha").and_then(Value::as_str).is_some_and(is_sha)
    {
        return Err(invalid());
    }
    Ok(())
}

pub fn required_ci_jobs_passed(
    linux: &str,
    security: &str,
    windows: &str,
    has_windows: &str,
    full_ci_required: &str,
) -> bool {
    if security != "success" || !matches!(has_windows, "true" | "false") {
        return false;
    }
    if full_ci_required == "false" {
        return linux == "skipped" && windows == "skipped";
    }
    if full_ci_required != "true" {
        return false;
    }
    linux == "success"
        && if has_windows == "true" {
            windows == "success"
        } else {
            windows == "skipped"
        }
}

pub fn pr_title_fingerprint(title: &str) -> String {
    let digest = Sha256::digest(title.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn branch_policy() -> Value {
        json!({"branch_roles": {"stable": "main", "beta": "next"}})
    }

    fn contract() -> Value {
        json!({
            "schema_version": 1,
            "branch_status_contexts": {
                "stable": {"pr_governance": "PR Governance", "ci_evidence": "CI Evidence", "merge_validation": "validate-merge"},
                "beta": {"pr_governance": "Next PR Governance", "ci_evidence": "Next CI Evidence", "merge_validation": "validate-merge-next"}
            }
        })
    }

    #[test]
    fn branch_policy_emits_every_role_context() {
        let lines = resolve_branch_policy_output(&branch_policy(), &contract(), None).unwrap();
        assert!(lines.contains(&"STABLE_BRANCH=main".to_string()));
        assert!(lines.contains(&"BETA_MERGE_GATE=validate-merge-next".to_string()));
        assert!(lines.contains(&"MANAGED_BRANCHES=[\"main\",\"next\"]".to_string()));
        assert_eq!(
            resolve_branch_policy_output(&branch_policy(), &contract(), Some("next")).unwrap(),
            vec!["TARGET_ROLE=beta".to_string()]
        );
        assert_eq!(
            resolve_branch_policy_output(&branch_policy(), &contract(), Some("feature")).unwrap(),
            vec!["TARGET_ROLE=unmanaged".to_string()]
        );
    }

    #[test]
    fn branch_policy_rejects_duplicates_and_bad_contexts() {
        let duplicate = json!({"branch_roles": {"stable": "main", "beta": "main"}});
        assert!(branch_names(&duplicate).is_err());
        assert!(branch_names(&json!({"branch_roles": {"beta": "next"}})).is_err());
        assert!(branch_names(&json!({"branch_roles": {}})).is_err());
        assert!(branch_names(&json!({"branch_roles": {"stable": "bad/branch"}})).is_err());
        let with_prefix = json!({"branch_roles": {"stable": "main", "beta": "next", "legacy_prefix": "legacy/"}});
        assert_eq!(branch_names(&with_prefix).unwrap().roles(), vec!["stable", "beta"]);
        assert!(branch_names(&json!({"branch_roles": {"stable": "main", "legacy_prefix": "../legacy"}})).is_err());
        let mut bad = contract();
        bad["branch_status_contexts"]["beta"]["merge_validation"] = json!("validate-merge");
        assert!(resolve_branch_policy_output(&branch_policy(), &bad, None).is_err());
        let mut extra_context = contract();
        extra_context["branch_status_contexts"]["retired"] = contract()["branch_status_contexts"]["beta"].clone();
        extra_context["branch_status_contexts"]["retired"]["merge_validation"] = json!("validate-retired");
        assert!(resolve_branch_policy_output(&branch_policy(), &extra_context, None).is_err());
    }

    #[test]
    fn branch_roles_are_declarative_and_need_no_fixed_count_or_names() {
        let single = json!({"branch_roles": {"stable": "trunk"}});
        let single_contract = json!({
            "schema_version": 1,
            "branch_status_contexts": {
                "stable": {"pr_governance": "PR Governance", "ci_evidence": "CI Evidence", "merge_validation": "validate-merge"}
            }
        });
        let lines = resolve_branch_policy_output(&single, &single_contract, None).unwrap();
        assert!(lines.contains(&"STABLE_BRANCH=trunk".to_string()));
        assert!(lines.contains(&"MANAGED_BRANCHES=[\"trunk\"]".to_string()));
        assert!(!lines.iter().any(|line| line.starts_with("BETA_")));

        let multi = json!({"branch_roles": {"stable": "trunk", "preview": "preview-deploy", "canary": "release/canary"}});
        assert!(branch_names(&multi).is_err(), "unsafe branch names are rejected");
        let multi = json!({"branch_roles": {"stable": "trunk", "canary": "release-canary", "preview": "preview-deploy"}});
        let multi_contract = json!({
            "schema_version": 1,
            "branch_status_contexts": {
                "stable": {"pr_governance": "PR Governance", "ci_evidence": "CI Evidence", "merge_validation": "validate-merge"},
                "preview": {"pr_governance": "Preview PR Governance", "ci_evidence": "Preview CI Evidence", "merge_validation": "validate-preview"},
                "canary": {"pr_governance": "Canary PR Governance", "ci_evidence": "Canary CI Evidence", "merge_validation": "validate-canary"}
            }
        });
        let lines = resolve_branch_policy_output(&multi, &multi_contract, None).unwrap();
        assert!(lines.contains(&"STABLE_BRANCH=trunk".to_string()));
        assert!(lines.contains(&"PREVIEW_BRANCH=preview-deploy".to_string()));
        assert!(lines.contains(&"CANARY_MERGE_GATE=validate-canary".to_string()));
        assert!(lines.contains(&"MANAGED_BRANCHES=[\"trunk\",\"release-canary\",\"preview-deploy\"]".to_string()));
        assert_eq!(
            resolve_branch_policy_output(&multi, &multi_contract, Some("release-canary")).unwrap(),
            vec!["TARGET_ROLE=canary".to_string()]
        );
        let mut missing = multi_contract.clone();
        missing["branch_status_contexts"].as_object_mut().unwrap().remove("canary");
        assert!(resolve_branch_policy_output(&multi, &missing, None).is_err());
    }

    #[test]
    fn release_tags_bind_the_branch_key_and_version() {
        let policy = json!({"branch_roles": {"stable": "main", "beta": "next"}});
        assert!(assert_branch_release_tag(&policy, "main", "example", "1.2.3", false, "v1.2.3").is_ok());
        assert!(assert_branch_release_tag(&policy, "next", "example", "1.2.3-beta.1", true, "v1.2.3-beta.1").is_ok());
        assert!(assert_branch_release_tag(&policy, "main", "example", "1.2.3", false, "other-v1.2.3").is_err());
        assert!(assert_branch_release_tag(&policy, "main", "example", "1.2.3-beta.1", true, "v1.2.3-beta.1").is_ok());
        assert!(assert_branch_release_tag(&policy, "next", "example", "1.2.3", false, "v1.2.3").is_ok());
        assert!(assert_branch_release_tag(&policy, "main", "example", "1.2.3.4", false, "example-v1.2.3.4").is_err());
        assert!(assert_branch_release_tag(&policy, "main", "Example", "1.2.3", false, "Example-v1.2.3").is_err());
    }

    #[test]
    fn release_routes_require_explicit_disjoint_bounds() {
        let policy = json!({
            "branch_roles": {"stable": "main", "beta": "next"},
            "release_routes": {"fongap-labs/delta": {
                "stable": {"min_inclusive": "1.0.0", "max_exclusive": "2.0.0"},
                "beta": {"min_inclusive": "2.0.0", "max_exclusive": "3.0.0"}
            }}
        });
        assert!(assert_release_route_version(&policy, "fongap-labs/delta", "main", "1.999999999999999999999.0").is_ok());
        assert!(assert_release_route_version(&policy, "fongap-labs/delta", "next", "2.0.0-beta.1").is_ok());
        assert!(assert_release_route_version(&policy, "fongap-labs/delta", "main", "2.0.0").is_err());
        let mut overlap = policy.clone();
        overlap["release_routes"]["fongap-labs/delta"]["beta"]["min_inclusive"] = json!("1.5.0");
        assert!(assert_release_route_version(&overlap, "fongap-labs/delta", "main", "1.0.0").is_err());
        let no_routes = json!({"branch_roles": {"stable": "main", "beta": "next"}});
        assert!(assert_release_route_version(&no_routes, "fongap-labs/delta", "main", "1.0.0").is_ok());
        assert!(assert_release_route_version(&no_routes, "fongap-labs/delta", "next", "2.0.0-beta.1").is_err());
        assert!(assert_release_route_version(&json!({}), "fongap-labs/delta", "main", "1.0.0").is_err());
        // Branch-name route keys still validate during the engine rollout window.
        let legacy_routes = json!({
            "branch_roles": {"stable": "trunk", "beta": "preview"},
            "release_routes": {"fongap-labs/delta": {
                "trunk": {"min_inclusive": "1.0.0", "max_exclusive": "2.0.0"},
                "preview": {"min_inclusive": "2.0.0", "max_exclusive": "3.0.0"}
            }}
        });
        assert!(assert_release_route_version(&legacy_routes, "fongap-labs/delta", "trunk", "1.2.3").is_ok());
        assert!(assert_release_route_version(&legacy_routes, "fongap-labs/delta", "preview", "2.0.0-beta.1").is_ok());
        let extra_role = json!({
            "branch_roles": {"stable": "main", "beta": "next", "canary": "canary"},
            "release_routes": {"fongap-labs/delta": {
                "stable": {"min_inclusive": "1.0.0", "max_exclusive": "2.0.0"},
                "beta": {"min_inclusive": "2.0.0", "max_exclusive": "3.0.0"}
            }}
        });
        assert!(assert_release_route_version(&extra_role, "fongap-labs/delta", "canary", "1.0.0").is_err());
    }

    #[test]
    fn repository_policy_validates_capabilities() {
        let policy = json!({"fongap-labs/action-worker": ["pr", "task"]});
        assert!(validate_repository_capability("fongap-labs/action-worker", &policy, "pr").is_ok());
        assert_eq!(
            validate_repository_capability("fongap-labs/action-worker", &policy, "deploy")
                .unwrap_err()
                .code,
            77
        );
        assert!(parse_repository_policy(&json!({"bad": ["pr"]})).is_err());
        assert!(parse_repository_policy(&json!({"a/b": ["pr", "pr"]})).is_err());
        assert!(parse_repository_policy(&json!({"a/b": ["unknown"]})).is_err());
    }

    #[test]
    fn release_scope_is_the_sorted_union_of_source_and_target_names() {
        let policy = json!({
            "fongap-labs/action-worker": ["pr"],
            "fongap-labs/internal-vault": ["release-source"],
            "fongap-labs/external-vault": ["release-target"],
            "fongap-labs/delta": ["pr"]
        });
        assert_eq!(
            scoped_release_repositories(&policy, "fongap-labs/action-worker").unwrap(),
            ["action-worker", "external-vault", "internal-vault"]
        );
        assert!(scoped_release_repositories(&policy, "invalid").is_err());
    }

    #[test]
    fn split_repository_policy_state_is_rejected() {
        let versioned = json!({
            "schema_version": 1,
            "organization": "fongap-labs",
            "grants": {"fongap-labs/action-worker": ["pr"]},
            "excluded_repositories": []
        });
        let configured = r#"{"fongap-labs/action-worker": ["task"]}"#;
        assert!(effective_repository_grants(configured, &versioned, "fongap-labs", true).is_err());
        let matching = r#"{"fongap-labs/action-worker": ["pr"]}"#;
        let (grants, _) =
            effective_repository_grants(matching, &versioned, "fongap-labs", true).unwrap();
        assert_eq!(grants["fongap-labs/action-worker"], vec!["pr".to_string()]);
        assert!(effective_repository_grants("", &versioned, "fongap-labs", true).is_err());
    }

    #[test]
    fn intake_scope_keeps_control_repository_and_deduplicates() {
        assert_eq!(
            intake_read_repository_names(
                "fongap-labs/action-worker",
                &["action-worker".to_string(), "delta".to_string()]
            )
            .unwrap(),
            "action-worker,delta"
        );
        assert!(intake_read_repository_names(
            "fongap-labs/action-worker",
            &["../escape".to_string()]
        )
        .is_err());
    }

    #[test]
    fn api_scope_stays_inside_the_control_owner() {
        let policy = json!({"fongap-labs/delta": ["pr"]});
        let scope =
            resolve_github_api_scope("fongap-labs/delta", "fongap-labs/action-worker", &policy, "pr")
                .unwrap();
        assert_eq!(scope.owner, "fongap-labs");
        assert_eq!(scope.repository_name, "delta");
        assert!(!scope.is_control_repository);
        assert!(resolve_github_api_scope(
            "other/delta",
            "fongap-labs/action-worker",
            &json!({"other/delta": ["pr"]}),
            "pr"
        )
        .is_err());
    }

    #[test]
    fn pr_payload_contract_matches_the_authority() {
        let base = json!({
            "schema_version": "1",
            "request_id": "req-1",
            "repository": "fongap-labs/action-worker",
            "pr_number": 7
        });
        assert!(validate_pr_payload(&base, &branch_policy(), false, false).is_ok());
        let mut target_only = base.clone();
        target_only["target_branch"] = json!("next");
        assert!(validate_pr_payload(&target_only, &branch_policy(), false, false).is_err());
        let mut with_head = base.clone();
        with_head["target_branch"] = json!("next");
        with_head["head_sha"] = json!("0123456789abcdef0123456789abcdef01234567");
        assert!(validate_pr_payload(&with_head, &branch_policy(), true, true).is_ok());
        assert!(validate_pr_payload(&with_head, &branch_policy(), true, false).is_err());
        let mut main_target = with_head.clone();
        main_target["target_branch"] = json!("main");
        assert!(validate_pr_payload(&main_target, &branch_policy(), true, false).is_ok());
        assert!(validate_pr_payload(&json!({"schema_version": "1"}), &branch_policy(), false, false).is_err());
    }

    #[test]
    fn required_ci_jobs_follow_the_full_ci_contract() {
        assert!(required_ci_jobs_passed("success", "success", "success", "true", "true"));
        assert!(required_ci_jobs_passed("success", "success", "skipped", "false", "true"));
        assert!(required_ci_jobs_passed("skipped", "success", "skipped", "false", "false"));
        assert!(!required_ci_jobs_passed("success", "failure", "success", "true", "true"));
        assert!(!required_ci_jobs_passed("skipped", "success", "skipped", "false", "true"));
        assert!(!required_ci_jobs_passed("success", "success", "skipped", "true", "true"));
    }

    #[test]
    fn fingerprint_is_stable_sha256() {
        assert_eq!(
            pr_title_fingerprint(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            pr_title_fingerprint("x"),
            "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"
        );
        assert_ne!(pr_title_fingerprint("x"), pr_title_fingerprint("y"));
    }
}
