//! Rust implementation of the central task dispatch payload gate.
//!
//! Validates and normalizes organization task dispatch payloads before any
//! source credentials are admitted.

use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidationError {
    pub message: String,
    pub exit_code: i32,
}

impl ValidationError {
    fn new(message: &str, exit_code: i32) -> Self {
        Self {
            message: message.to_string(),
            exit_code,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchFields {
    pub agent_domain: String,
    pub operation: String,
    pub target_branch: String,
}

const REQUIRED_KEYS: [&str; 5] = [
    "schema_version",
    "request_id",
    "project",
    "bootstrap_ref",
    "repository",
];
const OPTIONAL_KEYS: [&str; 4] = ["agent_domain", "operation", "target_branch", "global_control_receipt"];
const REPOSITORY_PATTERN: &str = r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$";
const CAPABILITIES: [&str; 6] = [
    "pr",
    "task",
    "merge-queue",
    "release-source",
    "release-target",
    "deploy",
];

fn is_match(pattern: &str, value: &str) -> bool {
    Regex::new(pattern)
        .expect("validation regex")
        .is_match(value)
}

fn as_str(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str)
}

/// Validates the payload fields and the managed target branch role.
pub fn validate_dispatch(value: &Value) -> Result<DispatchFields, ValidationError> {
    let object = value
        .as_object()
        .ok_or_else(|| ValidationError::new("::error::client_payload must be a JSON object.", 64))?;

    let missing: Vec<&str> = REQUIRED_KEYS
        .iter()
        .copied()
        .filter(|key| !object.contains_key(*key))
        .collect();
    if !missing.is_empty() {
        return Err(ValidationError::new(
            &format!("::error::Missing required fields: {}.", missing.join(", ")),
            64,
        ));
    }
    let invalid: Vec<&str> = REQUIRED_KEYS
        .iter()
        .copied()
        .filter(|key| !object[*key].is_string())
        .collect();
    if !invalid.is_empty() {
        return Err(ValidationError::new(
            &format!("::error::Fields must be strings: {}.", invalid.join(", ")),
            64,
        ));
    }
    let empty: Vec<&str> = REQUIRED_KEYS
        .iter()
        .copied()
        .filter(|key| as_str(object.get(*key)) == Some(""))
        .collect();
    if !empty.is_empty() {
        return Err(ValidationError::new(
            &format!("::error::Fields cannot be empty: {}.", empty.join(", ")),
            64,
        ));
    }

    let schema_version = as_str(object.get("schema_version")).unwrap_or("");
    if schema_version != "1" {
        return Err(ValidationError::new(
            &format!(
                "::error::Unsupported schema_version={schema_version}; only version 1 is supported."
            ),
            65,
        ));
    }
    let request_id = as_str(object.get("request_id")).unwrap_or("");
    if !is_match(r"^[A-Za-z0-9_.-]{1,128}$", request_id) {
        return Err(ValidationError::new(
            "::error::request_id has an invalid format.",
            64,
        ));
    }
    let project = as_str(object.get("project")).unwrap_or("");
    if !is_match(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$", project) {
        return Err(ValidationError::new(
            "::error::project has an invalid format.",
            64,
        ));
    }
    let bootstrap_ref = as_str(object.get("bootstrap_ref")).unwrap_or("");
    if !is_match(r"^[0-9a-fA-F]{40}$", bootstrap_ref) {
        return Err(ValidationError::new(
            "::error::bootstrap_ref must be a full 40-character commit SHA.",
            64,
        ));
    }
    let repository = as_str(object.get("repository")).unwrap_or("");
    if !is_match(REPOSITORY_PATTERN, repository) {
        return Err(ValidationError::new(
            "::error::repository must use owner/name format.",
            64,
        ));
    }

    let unknown: Vec<&str> = object
        .keys()
        .map(String::as_str)
        .filter(|key| !REQUIRED_KEYS.contains(key) && !OPTIONAL_KEYS.contains(key))
        .collect();
    if !unknown.is_empty() {
        return Err(ValidationError::new(
            &format!("::error::Unsupported fields: {}.", unknown.join(", ")),
            64,
        ));
    }

    if object.get("global_control_receipt").is_some_and(|receipt| {
        !receipt.as_str().is_some_and(|value| is_match(r"^[A-Za-z0-9_-]{1,1024}$", value))
    }) {
        return Err(ValidationError::new("::error::global_control_receipt is invalid.", 64));
    }

    let agent_domain = as_str(object.get("agent_domain")).unwrap_or("coding");
    if !is_match(r"^[a-z][a-z0-9-]*$", agent_domain) {
        return Err(ValidationError::new(
            "::error::agent_domain must be lower-kebab-case.",
            64,
        ));
    }
    let operation = as_str(object.get("operation")).unwrap_or("task");
    let valid_operations = ["ci", "review", "build", "release", "deploy", "task", "scheduled"];
    if !valid_operations.contains(&operation) {
        return Err(ValidationError::new(
            &format!("::error::Unknown operation: {operation}."),
            64,
        ));
    }
    let default_branch = crate::default_branch(repository).unwrap_or_default();
    let target_branch = as_str(object.get("target_branch")).unwrap_or(default_branch);
    if !crate::is_governed_branch(repository, target_branch) {
        return Err(ValidationError::new(
            "::error::Task target_branch must be a governed branch of the repository.",
            64,
        ));
    }

    Ok(DispatchFields {
        agent_domain: agent_domain.to_string(),
        operation: operation.to_string(),
        target_branch: target_branch.to_string(),
    })
}

/// Returns an opaque task key, separating beta work from stable work.
pub fn task_concurrency_group(
    repository: &str,
    project: &str,
    target_branch: &str,
) -> Result<String, ValidationError> {
    if !is_match(REPOSITORY_PATTERN, repository)
        || !is_match(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$", project)
    {
        return Err(ValidationError::new(
            "::error::Task concurrency identity is invalid.",
            64,
        ));
    }
    let Some(record) = crate::governed_branch(repository, target_branch) else {
        return Err(ValidationError::new(
            "::error::Task concurrency target branch is invalid.",
            64,
        ));
    };
    let mut identity = vec![repository.to_lowercase(), project.to_string()];
    if !record.is_default() {
        identity.push(target_branch.to_string());
    }
    let encoded = serde_json::to_string(&identity).unwrap_or_default();
    Ok(format!("{:x}", Sha256::digest(encoded.as_bytes()))
        .chars()
        .take(32)
        .collect())
}

/// Enforces the task execution mode policy before source credentials are admitted.
pub fn assert_task_execution_allowed(
    policy: &Value,
    repository: &str,
    project: &str,
) -> Result<(), ValidationError> {
    let product_key_pattern =
        r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$";
    let invalid_policy = || {
        ValidationError::new("::error::Task execution modes policy is invalid.", 65)
    };
    let object = policy.as_object().ok_or_else(invalid_policy)?;
    let schema_version = object.get("schema_version").and_then(Value::as_i64);
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let deploy_only = object.get("deploy_only").and_then(Value::as_array);
    let valid = schema_version == Some(1)
        && keys.join(",") == "deploy_only,schema_version"
        && deploy_only.is_some_and(|items| {
            items.iter().all(|item| {
                item.as_str().is_some_and(|key| is_match(product_key_pattern, key))
            })
        })
        && deploy_only.is_some_and(|items| {
            let mut seen = std::collections::HashSet::new();
            items.iter().all(|item| seen.insert(item.as_str()))
        });
    if !valid {
        return Err(invalid_policy());
    }
    let deploy_only = deploy_only.expect("validated above");
    let key = format!("{repository}/{project}");
    if deploy_only
        .iter()
        .any(|item| item.as_str() == Some(key.as_str()))
    {
        return Err(ValidationError::new(
            "::error::This product uses the protected deployment pipeline; generic Task Dispatch is disabled.",
            77,
        ));
    }
    Ok(())
}

fn parse_repository_policy(value: &Value) -> Result<Vec<(String, Vec<String>)>, ValidationError> {
    let object = value.as_object().filter(|entries| !entries.is_empty()).ok_or_else(|| {
        ValidationError::new(
            "::error::AW_REPOSITORY_POLICY must be a non-empty repository policy JSON object.",
            65,
        )
    })?;
    let mut policy = Vec::new();
    for (repository, raw_capabilities) in object {
        if !is_match(REPOSITORY_PATTERN, repository) {
            return Err(ValidationError::new(
                &format!(
                    "::error::Invalid repository in AW_REPOSITORY_POLICY: {repository}."
                ),
                65,
            ));
        }
        let capabilities = raw_capabilities.as_array().ok_or_else(|| {
            ValidationError::new(
                &format!(
                    "::error::Invalid capabilities for repository in AW_REPOSITORY_POLICY: {repository}."
                ),
                65,
            )
        })?;
        let valid = !capabilities.is_empty()
            && capabilities.iter().all(|item| {
                item.as_str()
                    .is_some_and(|capability| CAPABILITIES.contains(&capability))
            })
            && {
                let mut seen = std::collections::HashSet::new();
                capabilities.iter().all(|item| seen.insert(item.as_str()))
            };
        if !valid {
            return Err(ValidationError::new(
                &format!(
                    "::error::Invalid capabilities for repository in AW_REPOSITORY_POLICY: {repository}."
                ),
                65,
            ));
        }
        policy.push((
            repository.clone(),
            capabilities
                .iter()
                .map(|item| item.as_str().unwrap_or("").to_string())
                .collect(),
        ));
    }
    Ok(policy)
}

/// Mirrors `validateRepositoryCapability`.
pub fn validate_repository_capability(
    repository: &str,
    value: &Value,
    capability: &str,
) -> Result<(), ValidationError> {
    if !is_match(REPOSITORY_PATTERN, repository) {
        return Err(ValidationError::new(
            "::error::Invalid repository. Enter it as owner/name.",
            64,
        ));
    }
    let policy = parse_repository_policy(value)?;
    let granted = policy
        .iter()
        .find(|(name, _)| name == repository)
        .is_some_and(|(_, capabilities)| capabilities.iter().any(|item| item == capability));
    if !granted {
        return Err(ValidationError::new(
            &format!("::error::Repository is not allowed for {capability}."),
            77,
        ));
    }
    Ok(())
}
