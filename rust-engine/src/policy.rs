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

/// Release channels are capabilities of a governed branch, never branch identities.
pub const RELEASE_CHANNELS: [&str; 2] = ["stable", "beta"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GovernedBranch {
    pub repository: String,
    pub branch: String,
    pub release_key: String,
    pub default_branch: String,
    pub line_id: String,
    pub release_id: String,
    pub channels: Vec<String>,
    pub ci_only: bool,
    pub ruleset_name: String,
    pub ruleset_template: String,
    /// Explicit reviewed bootstrap: keep the native queue even before one is live.
    pub merge_queue: bool,
}

impl GovernedBranch {
    pub fn is_default(&self) -> bool {
        self.branch == self.default_branch
    }

    pub fn supports(&self, channel: &str) -> bool {
        self.channels.iter().any(|item| item == channel)
    }

    pub fn is_beta_only(&self) -> bool {
        !self.supports("stable") && self.supports("beta")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct BranchPolicy {
    entries: Vec<GovernedBranch>,
}

impl BranchPolicy {
    pub fn get(&self, repository: &str, branch: &str) -> Option<&GovernedBranch> {
        self.entries.iter().find(|entry| {
            entry.repository.eq_ignore_ascii_case(repository) && entry.branch == branch
        })
    }

    pub fn repository_branches(&self, repository: &str) -> Vec<&GovernedBranch> {
        self.entries
            .iter()
            .filter(|entry| entry.repository.eq_ignore_ascii_case(repository))
            .collect()
    }

    pub fn default_branch(&self, repository: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|entry| entry.repository.eq_ignore_ascii_case(repository) && entry.is_default())
            .map(|entry| entry.branch.as_str())
    }

    pub fn is_governed(&self, repository: &str, branch: &str) -> bool {
        self.get(repository, branch).is_some()
    }

    pub fn is_default(&self, repository: &str, branch: &str) -> bool {
        self.get(repository, branch)
            .is_some_and(GovernedBranch::is_default)
    }

    /// Union of every governed branch name; used where no repository is known yet.
    pub fn is_governed_name(&self, branch: &str) -> bool {
        self.entries.iter().any(|entry| entry.branch == branch)
    }

    pub fn managed_names(&self) -> Vec<&str> {
        let mut names = Vec::new();
        for entry in &self.entries {
            if !names.contains(&entry.branch.as_str()) {
                names.push(entry.branch.as_str());
            }
        }
        names
    }

    pub fn repositories(&self) -> Vec<&str> {
        let mut names = Vec::new();
        for entry in &self.entries {
            if !names.contains(&entry.repository.as_str()) {
                names.push(entry.repository.as_str());
            }
        }
        names
    }

    pub fn entries(&self) -> &[GovernedBranch] {
        &self.entries
    }

    /// A line keeps the unprefixed stable artifact namespace only when it owns
    /// the repository's frozen unprefixed release identity. Repositories without
    /// per-line release identities retain the historical default behavior.
    pub fn uses_plain_stable_namespace(&self, record: &GovernedBranch) -> bool {
        let has_release_ids = self
            .entries
            .iter()
            .any(|entry| entry.repository.eq_ignore_ascii_case(&record.repository) && !entry.release_id.is_empty());
        if has_release_ids {
            !record.release_key.is_empty() && record.release_id == record.release_key
        } else {
            record.is_default()
        }
    }
}

pub(crate) fn valid_branch_name(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= 255
        && !branch.contains("..")
        && branch.split('/').all(|segment| {
            segment.as_bytes().first().is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                && !segment.ends_with('.')
                && !segment.ends_with(".lock")
                && segment.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        })
}

/// Line identity defaults to the branch name at enrollment, then stays frozen in policy.
fn derived_line_id(branch: &str) -> String {
    let mut value = String::new();
    let mut separator = false;
    for byte in branch.bytes() {
        if byte.is_ascii_alphanumeric() {
            value.push(byte.to_ascii_lowercase() as char);
            separator = false;
        } else if !separator && !value.is_empty() {
            value.push('-');
            separator = true;
        }
    }
    let trimmed = value.trim_end_matches('-').to_string();
    if trimmed.is_empty() {
        "line".to_string()
    } else {
        trimmed
    }
}

/// A frozen release identity: lowercase alphanumeric segments joined by hyphens.
pub fn is_release_identity(value: &str) -> bool {
    !value.is_empty()
        && value.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

pub fn parse_branch_policy(policy: &Value) -> PolicyResult<BranchPolicy> {
    let invalid = || PolicyError::contract("Managed branch policy is invalid.");
    if policy.get("schema_version").and_then(Value::as_i64) != Some(2) {
        return Err(invalid());
    }
    let repositories = policy
        .get("repositories")
        .and_then(Value::as_object)
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let mut entries = Vec::new();
    for (repository, value) in repositories {
        if !is_repository(repository) || !value.is_object() {
            return Err(invalid());
        }
        let release_key = text(value, "release_key").unwrap_or("");
        if !release_key.is_empty() && !is_release_identity(release_key) {
            return Err(invalid());
        }
        let default_branch = text(value, "default_branch").unwrap_or("");
        if !valid_branch_name(default_branch) {
            return Err(invalid());
        }
        let governed = value
            .get("governed_branches")
            .and_then(Value::as_object)
            .filter(|value| !value.is_empty())
            .ok_or_else(invalid)?;
        let mut branches = BTreeSet::new();
        let mut line_ids = BTreeSet::new();
        let mut release_ids = BTreeSet::new();
        let mut ruleset_names = BTreeSet::new();
        for (branch, entry) in governed {
            if !valid_branch_name(branch) || !entry.is_object() || !branches.insert(branch.clone()) {
                return Err(invalid());
            }
            let line_id = match entry.get("line_id") {
                None => derived_line_id(branch),
                Some(Value::String(value)) if is_release_identity(value) => value.clone(),
                _ => return Err(invalid()),
            };
            let release_id = text(entry, "release_id").unwrap_or("");
            let channels = entry
                .get("channels")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            let mut parsed_channels: Vec<String> = Vec::new();
            for channel in channels {
                let channel = channel.as_str().unwrap_or("");
                if !RELEASE_CHANNELS.contains(&channel)
                    || parsed_channels.iter().any(|item| item == channel)
                {
                    return Err(invalid());
                }
                parsed_channels.push(channel.to_string());
            }
            let ci_only = match entry.get("ci_only") {
                None => false,
                Some(Value::Bool(value)) => *value,
                Some(_) => return Err(invalid()),
            };
            if (ci_only && (!parsed_channels.is_empty() || branch == default_branch || !release_id.is_empty()))
                || (!ci_only && parsed_channels.is_empty())
                || !is_release_identity(&line_id)
            {
                return Err(invalid());
            }
            // Release identity is frozen per governed line and independent of the
            // repository default branch. Switching the default branch must not
            // rename an existing tag or artifact namespace.
            let release_identity_valid = release_id.is_empty()
                || (!release_key.is_empty()
                    && (release_id == release_key
                        || release_id == format!("{release_key}-{line_id}")));
            if !release_identity_valid || !is_release_identity(&line_id) {
                return Err(invalid());
            }
            if !line_ids.insert(line_id.to_string())
                || (!release_id.is_empty() && !release_ids.insert(release_id.to_string()))
            {
                return Err(invalid());
            }
            let ruleset = entry
                .get("ruleset")
                .and_then(Value::as_object)
                .ok_or_else(invalid)?;
            let ruleset_name = ruleset.get("name").and_then(Value::as_str).unwrap_or("");
            let ruleset_template = ruleset.get("template").and_then(Value::as_str).unwrap_or("");
            if ruleset_name.is_empty()
                || ruleset_template.is_empty()
                || !ruleset_names.insert(ruleset_name.to_string())
            {
                return Err(invalid());
            }
            let merge_queue = match entry.get("merge_queue") {
                None => false,
                Some(Value::Bool(value)) => *value,
                Some(_) => return Err(invalid()),
            };
            if ci_only && merge_queue {
                return Err(invalid());
            }
            entries.push(GovernedBranch {
                repository: repository.clone(),
                branch: branch.clone(),
                release_key: release_key.to_string(),
                default_branch: default_branch.to_string(),
                line_id: line_id.to_string(),
                release_id: release_id.to_string(),
                channels: parsed_channels,
                ci_only,
                ruleset_name: ruleset_name.to_string(),
                ruleset_template: ruleset_template.to_string(),
                merge_queue,
            });
        }
        if !branches.contains(default_branch) {
            return Err(invalid());
        }
    }
    Ok(BranchPolicy { entries })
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

fn gate_context<'a>(
    contract: &'a Value,
    repository: &str,
    branch: &str,
    key: &str,
) -> PolicyResult<&'a str> {
    if contract.get("schema_version").and_then(Value::as_i64) != Some(2) {
        return Err(PolicyError::contract(
            "Invalid gate contract schema version.",
        ));
    }
    let entry = contract
        .get("branch_status_contexts")
        .and_then(Value::as_object)
        .and_then(|contexts| contexts.get(repository))
        .and_then(Value::as_object)
        .and_then(|branches| branches.get(branch))
        .and_then(Value::as_object)
        .ok_or_else(|| {
            PolicyError::contract(format!(
                "Invalid gate contract: branch_status_contexts.{repository}.{branch}"
            ))
        })?;
    if entry.len() != 3 {
        return Err(PolicyError::contract(format!(
            "Invalid gate contract: branch_status_contexts.{repository}.{branch} has missing or unsupported keys."
        )));
    }
    safe_context(entry.get(key)).ok_or_else(|| {
        PolicyError::contract(format!(
            "Invalid gate contract: branch_status_contexts.{repository}.{branch}.{key}"
        ))
    })
}

fn validate_gate_contract_coverage(policy: &BranchPolicy, contract: &Value) -> PolicyResult<()> {
    if contract.get("schema_version").and_then(Value::as_i64) != Some(2) {
        return Err(PolicyError::contract(
            "Invalid gate contract schema version.",
        ));
    }
    let contexts = contract
        .get("branch_status_contexts")
        .and_then(Value::as_object)
        .ok_or_else(|| PolicyError::contract("Invalid gate contract: branch_status_contexts."))?;
    let repositories: BTreeSet<&str> = policy.repositories().into_iter().collect();
    if contexts.keys().map(String::as_str).collect::<BTreeSet<_>>() != repositories {
        return Err(PolicyError::contract(
            "Invalid gate contract: branch_status_contexts must match the governed repositories.",
        ));
    }
    for repository in policy.repositories() {
        let branches = contexts
            .get(repository)
            .and_then(Value::as_object)
            .ok_or_else(|| {
                PolicyError::contract(format!(
                    "Invalid gate contract: branch_status_contexts.{repository}"
                ))
            })?;
        let governed: BTreeSet<&str> = policy
            .repository_branches(repository)
            .iter()
            .map(|record| record.branch.as_str())
            .collect();
        if branches.keys().map(String::as_str).collect::<BTreeSet<_>>() != governed {
            return Err(PolicyError::contract(format!(
                "Invalid gate contract: branch_status_contexts.{repository} must match the governed branches."
            )));
        }
        let mut seen = BTreeSet::new();
        for branch in governed {
            for key in ["pr_governance", "ci_evidence", "merge_validation"] {
                let context = gate_context(contract, repository, branch, key)?;
                if !seen.insert(context.to_ascii_lowercase()) {
                    return Err(PolicyError::contract(
                        "Invalid gate contract: status contexts must be unique.",
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Resolves `resolve-branch-policy` output lines from the branch policy and
/// gate contract. When `branch` is supplied the record facts are emitted.
pub fn resolve_branch_policy_output(
    policy_value: &Value,
    contract: &Value,
    branch: Option<&str>,
    repository: Option<&str>,
) -> PolicyResult<Vec<String>> {
    let policy = parse_branch_policy(policy_value)?;
    let repository = match repository {
        Some(name) if is_repository(name) => Some(name),
        Some(_) => {
            return Err(PolicyError::usage(
                "::error::Repository must use owner/name format.",
            ))
        }
        None => None,
    };
    if let Some(branch) = branch {
        let record = match repository {
            Some(repository) => policy.get(repository, branch).cloned(),
            None => {
                let matches: Vec<&GovernedBranch> = policy
                    .entries()
                    .iter()
                    .filter(|entry| entry.branch == branch)
                    .collect();
                if matches.len() == 1 {
                    matches.first().map(|entry| (*entry).clone())
                } else {
                    None
                }
            }
        }
        .ok_or_else(|| {
            PolicyError::contract("Branch is not governed by the repository policy.")
        })?;
        let context = |key: &str| gate_context(contract, &record.repository, &record.branch, key);
        return Ok(vec![
            format!("TARGET_REPOSITORY={}", record.repository),
            format!("TARGET_BRANCH={}", record.branch),
            format!("TARGET_LINE_ID={}", record.line_id),
            format!("TARGET_RELEASE_ID={}", record.release_id),
            format!("TARGET_CHANNELS={}", record.channels.join(",")),
            format!("TARGET_IS_DEFAULT={}", record.is_default()),
            format!("TARGET_RULESET={}", record.ruleset_name),
            format!("TARGET_PR_GOVERNANCE={}", context("pr_governance")?),
            format!("TARGET_CI_EVIDENCE={}", context("ci_evidence")?),
            format!("TARGET_MERGE_GATE={}", context("merge_validation")?),
        ]);
    }
    validate_gate_contract_coverage(&policy, contract)?;
    let records: Vec<&GovernedBranch> = match repository {
        Some(repository) => policy.repository_branches(repository),
        None => policy.entries().iter().collect(),
    };
    if repository.is_some() && records.is_empty() {
        return Err(PolicyError::contract(
            "Repository is not governed by the branch policy.",
        ));
    }
    let mut output = Vec::new();
    if let Some(repository) = repository {
        output.push(format!(
            "DEFAULT_BRANCH={}",
            policy.default_branch(repository).unwrap_or("")
        ));
    }
    let mut managed: Vec<&str> = Vec::new();
    for record in &records {
        if !managed.contains(&record.branch.as_str()) {
            managed.push(record.branch.as_str());
        }
    }
    output.push(format!(
        "MANAGED_BRANCHES=[{}]",
        managed
            .iter()
            .map(|value| format!("\"{value}\""))
            .collect::<Vec<String>>()
            .join(",")
    ));
    let mut branch_records = Vec::new();
    for record in records {
        let context = |key: &str| gate_context(contract, &record.repository, &record.branch, key);
        branch_records.push(serde_json::json!({
            "repository": record.repository,
            "branch": record.branch,
            "line_id": record.line_id,
            "release_id": record.release_id,
            "channels": record.channels,
            "default": record.is_default(),
            "ruleset": record.ruleset_name,
            "contexts": {
                "pr_governance": context("pr_governance")?,
                "ci_evidence": context("ci_evidence")?,
                "merge_validation": context("merge_validation")?,
            }
        }));
    }
    output.push(format!(
        "BRANCHES_JSON={}",
        serde_json::to_string(&branch_records).unwrap_or_default()
    ));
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

/// Reject split policy state while the versioned mapping remains a migration fallback.
/// The Actions Environment variable is synchronized after the policy commit lands, so it
/// briefly lags behind on the default branch. A lagging value only narrows access, which is
/// accepted; any grant absent from the versioned policy is still rejected.
pub fn assert_repository_policies_match(configured: &Value, versioned: &Value) -> PolicyResult<()> {
    let configured = normalized_grants(configured)?;
    let versioned = normalized_grants(versioned)?;
    let widened = configured.iter().any(|(repository, capabilities)| {
        capabilities.iter().any(|capability| {
            !versioned
                .get(repository)
                .is_some_and(|allowed| allowed.contains(capability))
        })
    });
    if widened {
        Err(PolicyError::contract(
            "::error::AW_REPOSITORY_POLICY differs from the versioned migration fallback.",
        ))
    } else {
        Ok(())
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

/// The live repository default branch must be one of its governed branches.
/// The declarative record does not need to change when GitHub switches the
/// default branch between governed candidate branches.
pub fn assert_default_publication_branch(
    branch_policy: &Value,
    repository: &str,
    branch: &str,
) -> PolicyResult<()> {
    if !parse_branch_policy(branch_policy)?
        .get(repository, branch)
        .is_some_and(|record| !record.ci_only)
    {
        return Err(PolicyError::new(
            "Publication requires a governed repository default branch.",
            75,
        ));
    }
    Ok(())
}

/// Artifact names are scoped to their governed line and channel.
pub fn release_artifact_name(
    branch_policy: &Value,
    repository: &str,
    branch: &str,
    channel: &str,
    name: &str,
) -> PolicyResult<String> {
    let parsed = parse_branch_policy(branch_policy)?;
    let record = parsed.get(repository, branch).ok_or_else(|| {
        PolicyError::new("Release branch is not governed.", 65)
    })?;
    let valid_name = {
        let bytes = name.as_bytes();
        !bytes.is_empty()
            && bytes[0].is_ascii_alphanumeric()
            && bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    let reserved = parsed.entries().iter().any(|entry| {
        entry.channels.iter().any(|item| {
            name.starts_with(&format!("{}-{item}-", entry.line_id))
        })
    });
    if !valid_name || reserved {
        return Err(PolicyError::new(
            "Release artifact name is invalid or reserved.",
            65,
        ));
    }
    if !record.supports(channel) {
        return Err(PolicyError::new(
            "Release artifact channel or name length is invalid.",
            65,
        ));
    }
    let result = if channel == "stable" && parsed.uses_plain_stable_namespace(record) {
        name.to_string()
    } else {
        format!("{}-{channel}-{name}", record.line_id)
    };
    if result.len() > 128 {
        return Err(PolicyError::new(
            "Release artifact channel or name length is invalid.",
            65,
        ));
    }
    Ok(result)
}

/// The formal tag of a release line: the frozen release id plus the version.
pub fn release_tag(
    branch_policy: &Value,
    repository: &str,
    branch: &str,
    version: &str,
) -> PolicyResult<String> {
    let parsed = parse_branch_policy(branch_policy)?;
    let record = parsed.get(repository, branch).ok_or_else(|| {
        PolicyError::new("Release branch is not governed.", 65)
    })?;
    let normalized = version.strip_prefix('v').unwrap_or(version);
    Ok(if record.release_id.is_empty() {
        format!("v{normalized}")
    } else {
        format!("{}-v{normalized}", record.release_id)
    })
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

/// The branch must declare the channel implied by the version, and the version must be valid.
pub fn assert_release_version(
    branch_policy: &Value,
    repository: &str,
    branch: &str,
    version: &str,
    is_prerelease: bool,
) -> PolicyResult<()> {
    let parsed = parse_branch_policy(branch_policy)?;
    let channel = if is_prerelease { "beta" } else { "stable" };
    let normalized = version.strip_prefix('v').unwrap_or(version);
    let pattern = regex::Regex::new(crate::release::RELEASE_VERSION_PATTERN).expect("release version");
    if parsed
        .get(repository, branch)
        .is_some_and(|record| record.supports(channel))
        && pattern.is_match(normalized)
        && normalized.contains("-beta.") == is_prerelease
    {
        return Ok(());
    }
    let message = if is_prerelease {
        "Release version or channel does not match the requested publication. Specify a source branch that declares the beta channel."
    } else {
        "Release version or channel does not match the requested publication."
    };
    Err(PolicyError::new(message, 65))
}

/// Route bounds are optional per release line and channel. A null or absent
/// bound is unbounded; channel ranges on one line never overlap.
pub fn assert_release_route_version(
    policy: &Value,
    repository: &str,
    branch: &str,
    version: &str,
) -> PolicyResult<()> {
    let invalid =
        || PolicyError::new("Release route version bounds are not configured or are invalid.", 65);
    let parsed = parse_branch_policy(policy)?;
    let record = parsed
        .get(repository, branch)
        .ok_or_else(|| PolicyError::new("Release route branch is not managed.", 65))?;
    let Some(routes) = policy
        .get("release_routes")
        .and_then(|value| value.get(repository))
    else {
        return Ok(());
    };
    let routes = routes.as_object().ok_or_else(invalid)?;
    if routes.keys().any(|line| {
        !parsed
            .repository_branches(repository)
            .iter()
            .any(|item| &item.line_id == line)
    }) {
        return Err(invalid());
    }
    let Some(line_routes) = routes.get(&record.line_id) else {
        return Ok(());
    };
    let line_routes = line_routes.as_object().ok_or_else(invalid)?;
    let parse = |value: &str| -> Option<Vec<String>> {
        let parts: Vec<String> = value.split('.').map(str::to_string).collect();
        (parts.len() == 3
            && parts.iter().all(|p| {
                !p.is_empty()
                    && p.bytes().all(|b| b.is_ascii_digit())
                    && (p.len() == 1 || !p.starts_with('0'))
            }))
        .then_some(parts)
    };
    let compare = |a: &[String], b: &[String]| {
        a.iter()
            .zip(b)
            .map(|(x, y)| x.len().cmp(&y.len()).then_with(|| x.cmp(y)))
            .find(|order| !order.is_eq())
            .unwrap_or(std::cmp::Ordering::Equal)
    };
    let bounds = |channel: &str| -> PolicyResult<Option<(Vec<String>, Vec<String>)>> {
        match line_routes.get(channel) {
            None | Some(Value::Null) => Ok(None),
            Some(range) => {
                let range = range.as_object().ok_or_else(invalid)?;
                if range.len() != 2 {
                    return Err(invalid());
                }
                let min = range
                    .get("min_inclusive")
                    .and_then(Value::as_str)
                    .and_then(parse)
                    .ok_or_else(invalid)?;
                let max = range
                    .get("max_exclusive")
                    .and_then(Value::as_str)
                    .and_then(parse)
                    .ok_or_else(invalid)?;
                if !compare(&min, &max).is_lt() {
                    return Err(invalid());
                }
                Ok(Some((min, max)))
            }
        }
    };
    let mut ranges = Vec::new();
    for channel in RELEASE_CHANNELS {
        if !record.supports(channel) {
            if line_routes.contains_key(channel) {
                return Err(invalid());
            }
            continue;
        }
        if let Some(range) = bounds(channel)? {
            ranges.push((channel, range));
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
    let normalized = version.strip_prefix('v').unwrap_or(version);
    let channel = if normalized.contains("-beta.") { "beta" } else { "stable" };
    let Some((min, max)) = ranges
        .iter()
        .find(|(name, _)| *name == channel)
        .map(|(_, range)| range)
    else {
        return Ok(());
    };
    let base = normalized.split("-beta.").next().unwrap_or("");
    let current = parse(base).ok_or_else(invalid)?;
    if compare(&current, min).is_lt() || !compare(&current, max).is_lt() {
        return Err(PolicyError::new(
            "Release version is outside the configured route range.",
            65,
        ));
    }
    Ok(())
}

/// Validate the actual Git tag, not just the manifest's claimed version or channel.
pub fn assert_release_tag(
    branch_policy: &Value,
    repository: &str,
    branch: &str,
    release_key: &str,
    version: &str,
    is_prerelease: bool,
    tag: &str,
) -> PolicyResult<()> {
    assert_release_version(branch_policy, repository, branch, version, is_prerelease)?;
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
    if !key_ok || tag != release_tag(branch_policy, repository, branch, version)? || !channel_ok {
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
    allow_non_default: bool,
) -> PolicyResult<()> {
    let parsed = parse_branch_policy(branch_policy)?;
    let object = value.as_object().ok_or_else(|| {
        PolicyError::usage("::error::PR dispatch payload does not match contracts/pr-task.json.")
    })?;
    let invalid = || {
        PolicyError::usage("::error::PR dispatch payload does not match contracts/pr-task.json.")
    };
    let required = ["pr_number", "repository", "request_id", "schema_version"];
    let mut allowed: BTreeSet<&str> = required.into_iter().collect();
    allowed.insert("head_sha");
    allowed.insert("base_sha");
    allowed.insert("source");
    allowed.insert("force");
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
    let target_repository = object
        .get("repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    if allow_target_branch && target_branch.is_empty() {
        // Callers must name the real task target. Never fall back to a static
        // default branch when resolving a PR or branch CI task.
        return Err(invalid());
    }
    let branch_request = object
        .get("pr_number")
        .and_then(Value::as_f64)
        .is_some_and(|number| number == 0.0)
        && allow_target_branch
        && object.contains_key("target_branch")
        && object.get("base_sha").and_then(Value::as_str).is_some_and(is_sha)
        && object.get("head_sha").and_then(Value::as_str).is_some_and(is_sha);
    let target = parsed.get(target_repository, target_branch);
    if object.contains_key("target_branch")
        && (!allow_target_branch
            || target.is_none()
            || (!target.is_some_and(GovernedBranch::is_default) && !allow_non_default)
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
    if !object.get("pr_number").and_then(Value::as_f64).is_some_and(|number| {
        (number >= 1.0 && number.fract() == 0.0 && number <= 9_007_199_254_740_991.0)
            || (branch_request && number == 0.0)
    }) {
        return Err(invalid());
    }
    if branch_request && object.get("source").and_then(Value::as_str).is_none() {
        return Err(invalid());
    }
    if object.contains_key("head_sha")
        && !object.get("head_sha").and_then(Value::as_str).is_some_and(is_sha)
    {
        return Err(invalid());
    }
    if object.contains_key("base_sha")
        && !object.get("base_sha").and_then(Value::as_str).is_some_and(is_sha)
    {
        return Err(invalid());
    }
    if object.contains_key("source")
        && !object
            .get("source")
            .and_then(Value::as_str)
            .is_some_and(|source| matches!(source, "event" | "poller" | "manual"))
    {
        return Err(invalid());
    }
    if object.contains_key("force") && !object.get("force").is_some_and(Value::is_boolean) {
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

    const CONTROL: &str = "fongap-labs/control";

    fn branch_policy_fixture() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                CONTROL: {
                    "release_key": "control",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "control", "channels": ["stable", "beta"], "ruleset": {"name": "Protect main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "control-next", "channels": ["beta"], "ruleset": {"name": "Protect next", "template": "protected"}}
                    }
                }
            }
        })
    }

    fn contract() -> Value {
        json!({
            "schema_version": 2,
            "branch_status_contexts": {
                CONTROL: {
                    "main": {"pr_governance": "main PR Governance", "ci_evidence": "main CI Evidence", "merge_validation": "main validate-merge"},
                    "next": {"pr_governance": "next PR Governance", "ci_evidence": "next CI Evidence", "merge_validation": "next validate-merge"}
                }
            }
        })
    }

    #[test]
    fn branch_policy_emits_record_facts_and_contexts() {
        let lines =
            resolve_branch_policy_output(&branch_policy_fixture(), &contract(), None, Some(CONTROL))
                .unwrap();
        assert!(lines.contains(&"DEFAULT_BRANCH=main".to_string()));
        assert!(lines.contains(&"MANAGED_BRANCHES=[\"main\",\"next\"]".to_string()));
        let branch_json = lines
            .iter()
            .find_map(|line| line.strip_prefix("BRANCHES_JSON="))
            .unwrap();
        let branches: Value = serde_json::from_str(branch_json).unwrap();
        assert_eq!(branches[0]["line_id"], json!("main"));
        assert_eq!(branches[0]["contexts"]["merge_validation"], json!("main validate-merge"));
        assert_eq!(branches[1]["channels"], json!(["beta"]));
        let target = resolve_branch_policy_output(
            &branch_policy_fixture(),
            &contract(),
            Some("next"),
            Some(CONTROL),
        )
        .unwrap();
        assert!(target.contains(&"TARGET_BRANCH=next".to_string()));
        assert!(target.contains(&"TARGET_CHANNELS=beta".to_string()));
        assert!(target.contains(&"TARGET_RELEASE_ID=control-next".to_string()));
        assert!(target.contains(&"TARGET_IS_DEFAULT=false".to_string()));
        assert!(target.contains(&"TARGET_MERGE_GATE=next validate-merge".to_string()));
        assert!(resolve_branch_policy_output(
            &branch_policy_fixture(),
            &contract(),
            Some("feature"),
            Some(CONTROL)
        )
        .is_err());
        // Without a repository an ambiguous branch name is never guessed.
        let ambiguous = json!({
            "schema_version": 2,
            "repositories": {
                "a/b": {"release_key": "b", "default_branch": "main", "governed_branches": {"main": {"line_id": "main", "release_id": "b", "channels": ["stable"], "ruleset": {"name": "a", "template": "p"}}}},
                "c/d": {"release_key": "d", "default_branch": "main", "governed_branches": {"main": {"line_id": "main", "release_id": "d", "channels": ["stable"], "ruleset": {"name": "c", "template": "p"}}}}
            }
        });
        let mut ambiguous_contract = contract();
        ambiguous_contract["branch_status_contexts"] = json!({
            "a/b": {"main": {"pr_governance": "a1", "ci_evidence": "a2", "merge_validation": "a3"}},
            "c/d": {"main": {"pr_governance": "c1", "ci_evidence": "c2", "merge_validation": "c3"}}
        });
        assert!(resolve_branch_policy_output(&ambiguous, &ambiguous_contract, Some("main"), None).is_err());
    }

    #[test]
    fn branch_policy_rejects_duplicates_and_bad_contexts() {
        let duplicate = json!({
            "schema_version": 2,
            "repositories": {CONTROL: {"release_key": "control", "default_branch": "main", "governed_branches": {
                "main": {"line_id": "main", "release_id": "control", "channels": ["stable"], "ruleset": {"name": "a", "template": "p"}},
                "next": {"line_id": "main", "release_id": "control-next", "channels": ["beta"], "ruleset": {"name": "b", "template": "p"}}
            }}}
        });
        assert!(parse_branch_policy(&duplicate).is_err());
        assert!(parse_branch_policy(&json!({"schema_version": 2, "repositories": {CONTROL: {"release_key": "control", "default_branch": "main", "governed_branches": {}}}})).is_err());
        assert!(parse_branch_policy(&json!({"schema_version": 2, "repositories": {CONTROL: {"release_key": "control", "default_branch": "missing", "governed_branches": {"main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "a", "template": "p"}}}}}})).is_err());
        let mut bad = contract();
        bad["branch_status_contexts"][CONTROL]["next"]["merge_validation"] = json!("main validate-merge");
        assert!(resolve_branch_policy_output(&branch_policy_fixture(), &bad, None, Some(CONTROL)).is_err());
        let mut extra_context = contract();
        extra_context["branch_status_contexts"][CONTROL]["retired"] =
            contract()["branch_status_contexts"][CONTROL]["next"].clone();
        assert!(resolve_branch_policy_output(&branch_policy_fixture(), &extra_context, None, Some(CONTROL)).is_err());
        let mut swapped = contract();
        swapped["branch_status_contexts"][CONTROL]["next"]["merge_validation"] = json!("main validate-merge");
        swapped["branch_status_contexts"][CONTROL]["main"]["merge_validation"] = json!("next validate-merge");
        assert!(resolve_branch_policy_output(&branch_policy_fixture(), &swapped, None, Some(CONTROL)).is_ok());
    }

    #[test]
    fn branch_records_declare_any_count_and_reject_unsafe_names() {
        let single = json!({
            "schema_version": 2,
            "repositories": {CONTROL: {"release_key": "control", "default_branch": "trunk", "governed_branches": {
                "trunk": {"line_id": "trunk", "release_id": "", "channels": ["stable"], "ruleset": {"name": "t", "template": "p"}}
            }}}
        });
        let single_contract = json!({
            "schema_version": 2,
            "branch_status_contexts": {CONTROL: {"trunk": {"pr_governance": "T1", "ci_evidence": "T2", "merge_validation": "T3"}}}
        });
        let lines = resolve_branch_policy_output(&single, &single_contract, None, Some(CONTROL)).unwrap();
        assert!(lines.contains(&"MANAGED_BRANCHES=[\"trunk\"]".to_string()));
        let derived = json!({
            "schema_version": 2,
            "repositories": {CONTROL: {"release_key": "control", "default_branch": "release-1.0", "governed_branches": {
                "release-1.0": {"release_id": "", "channels": ["stable"], "ruleset": {"name": "r", "template": "p"}}
            }}}
        });
        assert_eq!(
            parse_branch_policy(&derived).unwrap().get(CONTROL, "release-1.0").unwrap().line_id,
            "release-1-0"
        );
        let unsafe_name = json!({
            "schema_version": 2,
            "repositories": {CONTROL: {"release_key": "control", "default_branch": "main", "governed_branches": {
                "release/../canary": {"line_id": "canary", "release_id": "", "channels": ["stable"], "ruleset": {"name": "c", "template": "p"}}
            }}}
        });
        assert!(parse_branch_policy(&unsafe_name).is_err(), "unsafe branch names are rejected");
        let mut missing = single_contract.clone();
        missing["branch_status_contexts"].as_object_mut().unwrap().remove(CONTROL);
        assert!(resolve_branch_policy_output(&single, &missing, None, Some(CONTROL)).is_err());
    }

    #[test]
    fn ci_only_lines_admit_prs_without_publication_or_default_capability() {
        let mut policy = branch_policy_fixture();
        let mut gate = contract();
        let branch = "engine/research";
        let record = json!({
            "line_id": "research", "release_id": "", "ci_only": true, "channels": [],
            "ruleset": {"name": "Protect research", "template": "protected"}
        });
        policy["repositories"][CONTROL]["governed_branches"][branch] = record.clone();
        gate["branch_status_contexts"][CONTROL][branch] = json!({
            "pr_governance": "research PR Governance", "ci_evidence": "research CI Evidence", "merge_validation": "research validate-merge"
        });
        let parsed = parse_branch_policy(&policy).unwrap();
        let line = parsed.get(CONTROL, branch).unwrap();
        assert!(line.ci_only && !line.is_default() && !line.merge_queue);
        assert!(!line.supports("stable") && !line.supports("beta"));
        assert!(resolve_branch_policy_output(&policy, &gate, Some(branch), Some(CONTROL)).is_ok());
        gate["trusted_workflows"] = json!({
            "ci_evidence":[".github/workflows/central-ci-dispatch.yml"],
            "ci_failure":[".github/workflows/central-ci-dispatch.yml"],
            "pr_governance":[".github/workflows/handle-pr-dispatch.yml"],
            "main_write_guard":[".github/workflows/main-write-guard.yml"]
        });
        let parsed_gate = crate::ci_evidence::parse_gate_contract(&gate).unwrap();
        assert_eq!(parsed_gate.context(CONTROL, branch, "ci_evidence"), Some("research CI Evidence"));
        assert!(assert_release_version(&policy, CONTROL, branch, "1.0.0", false).is_err());
        assert!(assert_release_version(&policy, CONTROL, branch, "1.0.0-beta.1", true).is_err());
        assert!(assert_default_publication_branch(&policy, CONTROL, branch).is_err());
        let payload = json!({"schema_version":"1", "request_id":"ci-only-1", "repository":CONTROL,
            "pr_number":1, "head_sha":"a".repeat(40), "target_branch":branch});
        assert!(validate_pr_payload(&payload, &policy, true, true).is_ok());
        let mut unknown = payload.clone();
        unknown["target_branch"] = json!("engine/unknown");
        assert!(validate_pr_payload(&unknown, &policy, true, true).is_err());
        for (key, invalid) in [
            ("channels", json!(["beta"])), ("release_id", json!("control-research")),
            ("ci_only", json!(false)), ("merge_queue", json!(true))
        ] {
            let mut broken = policy.clone();
            broken["repositories"][CONTROL]["governed_branches"][branch][key] = invalid;
            assert!(parse_branch_policy(&broken).is_err());
        }
        policy["repositories"][CONTROL]["default_branch"] = json!(branch);
        assert!(parse_branch_policy(&policy).is_err());
        assert!(valid_branch_name("engine/research"));
        for invalid in ["/engine", "engine//research", "engine/../research", "engine/.hidden",
            "engine/research.lock", "engine/research.", "engine/research/", "engine/research\n", "-engine/research"] {
            assert!(!valid_branch_name(invalid));
        }
    }

    #[test]
    fn release_tags_bind_the_line_identity_and_version() {
        let policy = branch_policy_fixture();
        assert!(assert_release_tag(&policy, CONTROL, "main", "control", "1.2.3", false, "control-v1.2.3").is_ok());
        assert!(assert_release_tag(&policy, CONTROL, "main", "control", "1.2.3-beta.1", true, "control-v1.2.3-beta.1").is_ok());
        assert!(assert_release_tag(&policy, CONTROL, "next", "control", "1.2.3-beta.1", true, "control-next-v1.2.3-beta.1").is_ok());
        assert!(assert_release_tag(&policy, CONTROL, "main", "control", "1.2.3", false, "other-v1.2.3").is_err());
        assert!(assert_release_tag(&policy, CONTROL, "main", "control", "1.2.3", false, "v1.2.3").is_err());
        assert!(assert_release_tag(&policy, CONTROL, "next", "control", "1.2.3", false, "control-next-v1.2.3").is_err());
        assert!(assert_release_tag(&policy, CONTROL, "main", "control", "1.2.3.4", false, "control-v1.2.3.4").is_err());
        assert!(assert_release_tag(&policy, CONTROL, "main", "Control", "1.2.3", false, "control-v1.2.3").is_err());
    }

    #[test]
    fn release_routes_are_per_line_and_channel() {
        let mut policy = branch_policy_fixture();
        policy["release_routes"] = json!({CONTROL: {
            "main": {"stable": {"min_inclusive": "1.0.0", "max_exclusive": "2.0.0"}, "beta": {"min_inclusive": "2.0.0", "max_exclusive": "3.0.0"}},
            "next": {"beta": null}
        }});
        assert!(assert_release_route_version(&policy, CONTROL, "main", "1.999999999999999999999.0").is_ok());
        assert!(assert_release_route_version(&policy, CONTROL, "main", "2.0.0").is_err());
        assert!(assert_release_route_version(&policy, CONTROL, "main", "2.5.0-beta.1").is_ok());
        assert!(assert_release_route_version(&policy, CONTROL, "next", "9.9.9-beta.1").is_ok());
        let mut overlap = policy.clone();
        overlap["release_routes"][CONTROL]["main"]["beta"]["min_inclusive"] = json!("1.5.0");
        assert!(assert_release_route_version(&overlap, CONTROL, "main", "1.0.0").is_err());
        let mut ghost = policy.clone();
        ghost["release_routes"][CONTROL]["ghost"] = json!({});
        assert!(assert_release_route_version(&ghost, CONTROL, "main", "1.0.0").is_err());
        let no_routes = branch_policy_fixture();
        assert!(assert_release_route_version(&no_routes, CONTROL, "main", "1.0.0").is_ok());
        assert!(assert_release_route_version(&no_routes, CONTROL, "next", "2.0.0-beta.1").is_ok());
        assert!(assert_release_route_version(&json!({}), CONTROL, "main", "1.0.0").is_err());
    }

    #[test]
    fn artifact_names_are_scoped_by_line_and_channel() {
        let policy = branch_policy_fixture();
        assert_eq!(release_artifact_name(&policy, CONTROL, "main", "stable", "pkg").unwrap(), "pkg");
        assert_eq!(release_artifact_name(&policy, CONTROL, "main", "beta", "pkg").unwrap(), "main-beta-pkg");
        assert_eq!(release_artifact_name(&policy, CONTROL, "next", "beta", "pkg").unwrap(), "next-beta-pkg");
        assert!(release_artifact_name(&policy, CONTROL, "next", "stable", "pkg").is_err());
        assert!(release_artifact_name(&policy, CONTROL, "main", "stable", "next-beta-pkg").is_err());
    }

    #[test]
    fn switching_the_declared_default_branch_preserves_frozen_release_identity() {
        let mut policy = branch_policy_fixture();
        policy["repositories"][CONTROL]["default_branch"] = json!("next");
        policy["repositories"][CONTROL]["governed_branches"]["next"]["channels"] =
            json!(["stable", "beta"]);
        let parsed = parse_branch_policy(&policy).unwrap();
        assert_eq!(parsed.get(CONTROL, "main").unwrap().release_id, "control");
        assert_eq!(parsed.get(CONTROL, "next").unwrap().release_id, "control-next");
        assert_eq!(
            release_tag(&policy, CONTROL, "main", "1.2.3").unwrap(),
            "control-v1.2.3"
        );
        assert_eq!(
            release_tag(&policy, CONTROL, "next", "1.2.3-beta.1").unwrap(),
            "control-next-v1.2.3-beta.1"
        );
        assert_eq!(
            release_artifact_name(&policy, CONTROL, "main", "stable", "pkg").unwrap(),
            "pkg"
        );
        assert_eq!(
            release_artifact_name(&policy, CONTROL, "next", "stable", "pkg").unwrap(),
            "next-stable-pkg"
        );
        // Switching back must not rewrite either line's frozen identity or namespace.
        policy["repositories"][CONTROL]["default_branch"] = json!("main");
        assert_eq!(
            release_artifact_name(&policy, CONTROL, "next", "stable", "pkg").unwrap(),
            "next-stable-pkg"
        );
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
    fn lagging_repository_policy_is_accepted_until_synchronized() {
        let versioned = json!({
            "schema_version": 1,
            "organization": "fongap-labs",
            "grants": {
                "fongap-labs/action-worker": ["pr", "task"],
                "fongap-labs/new-repository": ["pr"]
            },
            "excluded_repositories": []
        });
        // The Environment variable still holds the previous grants while the commit adds a repository.
        let lagging = r#"{"fongap-labs/action-worker": ["task", "pr"]}"#;
        let (grants, _) =
            effective_repository_grants(lagging, &versioned, "fongap-labs", true).unwrap();
        assert_eq!(grants.len(), 1);
        // Grants that the versioned policy does not declare are still rejected.
        let widened = r#"{"fongap-labs/action-worker": ["pr", "task"], "fongap-labs/revoked-repository": ["pr"]}"#;
        assert!(effective_repository_grants(widened, &versioned, "fongap-labs", true).is_err());
        let extra_capability = r#"{"fongap-labs/action-worker": ["pr", "task", "deploy"]}"#;
        assert!(
            effective_repository_grants(extra_capability, &versioned, "fongap-labs", true).is_err()
        );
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
            "repository": CONTROL,
            "pr_number": 7
        });
        assert!(validate_pr_payload(&base, &branch_policy_fixture(), false, false).is_ok());
        let mut target_only = base.clone();
        target_only["target_branch"] = json!("next");
        assert!(validate_pr_payload(&target_only, &branch_policy_fixture(), false, false).is_err());
        let mut with_head = base.clone();
        with_head["target_branch"] = json!("next");
        with_head["head_sha"] = json!("0123456789abcdef0123456789abcdef01234567");
        assert!(validate_pr_payload(&with_head, &branch_policy_fixture(), true, true).is_ok());
        assert!(validate_pr_payload(&with_head, &branch_policy_fixture(), true, false).is_err());
        let mut main_target = with_head.clone();
        main_target["target_branch"] = json!("main");
        assert!(validate_pr_payload(&main_target, &branch_policy_fixture(), true, false).is_ok());
        assert!(validate_pr_payload(&json!({"schema_version": "1"}), &branch_policy_fixture(), false, false).is_err());
    }

    #[test]
    fn central_branch_payload_requires_complete_revision_identity() {
        let branch = json!({
            "schema_version": "1",
            "request_id": "central-ci-branch",
            "repository": CONTROL,
            "pr_number": 0,
            "base_sha": "a".repeat(40),
            "head_sha": "b".repeat(40),
            "target_branch": "main",
            "source": "poller"
        });
        assert!(validate_pr_payload(&branch, &branch_policy_fixture(), true, true).is_ok());

        let mut missing_source = branch.clone();
        missing_source.as_object_mut().unwrap().remove("source");
        assert!(validate_pr_payload(&missing_source, &branch_policy_fixture(), true, true).is_err());

        let mut missing_base = branch;
        missing_base.as_object_mut().unwrap().remove("base_sha");
        assert!(validate_pr_payload(&missing_base, &branch_policy_fixture(), true, true).is_err());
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
