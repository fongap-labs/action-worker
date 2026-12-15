//! Execution Manifest contract and Linux shard resolution.
//!
//! The manifest is the versioned boundary between a project's own CI recipe
//! and the central scheduler. Only jobs the central dispatcher can actually
//! schedule may be declared.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const EXECUTION_OPERATIONS: [&str; 7] =
    ["ci", "review", "build", "release", "deploy", "task", "scheduled"];
pub const UNSHARDED_LINUX_CI: &str = "all";
pub const MAX_LINUX_SHARDS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionArtifact {
    pub name: String,
    pub path: String,
    pub required: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutionJob {
    pub id: String,
    pub runner_profile: String,
    pub command: Vec<String>,
    pub working_directory: Option<String>,
    pub timeout_minutes: u64,
    pub depends_on: Vec<String>,
    pub capability_requests: Vec<String>,
    pub matrix: Option<BTreeMap<String, Vec<String>>>,
    pub artifacts: Vec<ExecutionArtifact>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ExecutionManifest {
    pub operations: BTreeMap<String, Vec<ExecutionJob>>,
}

impl ExecutionManifest {
    pub fn jobs(&self, operation: &str) -> &[ExecutionJob] {
        self.operations
            .get(operation)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }
}

fn contract(message: impl Into<String>) -> PolicyError {
    PolicyError::new(message, 65)
}

fn is_operation(value: &str) -> bool {
    EXECUTION_OPERATIONS.contains(&value)
}

fn exact_keys(
    value: &serde_json::Map<String, Value>,
    allowed: &[&str],
    required: &[&str],
) -> PolicyResult<()> {
    let unknown: Vec<&str> = value
        .keys()
        .map(String::as_str)
        .filter(|key| !allowed.contains(key))
        .collect();
    let missing: Vec<&str> = required
        .iter()
        .copied()
        .filter(|key| !value.contains_key(*key))
        .collect();
    if unknown.is_empty() && missing.is_empty() {
        Ok(())
    } else {
        Err(contract(format!(
            "Execution contract keys are invalid: missing={} unknown={}.",
            if missing.is_empty() {
                "none".to_string()
            } else {
                missing.join(",")
            },
            if unknown.is_empty() {
                "none".to_string()
            } else {
                unknown.join(",")
            }
        )))
    }
}

fn is_shard(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn is_lower_identifier(value: &str, max: usize) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= max + 1
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

fn is_capability(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_lowercase()
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'-')
        })
}

fn is_matrix_key(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_')
}

fn is_artifact_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn is_safe_relative_path(value: &str) -> bool {
    if value.is_empty()
        || value.contains('\0')
        || value.starts_with('/')
        || value.starts_with('\\')
    {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return false;
    }
    !value.split(['\\', '/']).any(|part| part == "..")
}

fn unique_strings(
    value: &Value,
    label: &str,
    check: fn(&str) -> bool,
) -> PolicyResult<Vec<String>> {
    let items = value
        .as_array()
        .ok_or_else(|| contract(format!("{label} must be a string array.")))?;
    let mut seen = BTreeSet::new();
    let mut result = Vec::new();
    for item in items {
        let text = item
            .as_str()
            .filter(|text| !text.is_empty())
            .ok_or_else(|| contract(format!("{label} must be a string array.")))?;
        if !seen.insert(text) {
            return Err(contract(format!("{label} must not contain duplicates.")));
        }
        if !check(text) {
            return Err(contract(format!("{label} contains an invalid value.")));
        }
        result.push(text.to_string());
    }
    Ok(result)
}

fn parse_artifact(value: &Value) -> PolicyResult<ExecutionArtifact> {
    let object = value
        .as_object()
        .ok_or_else(|| contract("Execution artifact must be an object."))?;
    exact_keys(object, &["name", "path", "required"], &["name", "path"])?;
    let name = object.get("name").and_then(Value::as_str).unwrap_or("");
    let path = object.get("path").and_then(Value::as_str).unwrap_or("");
    if !is_artifact_name(name)
        || path.len() > 512
        || !is_safe_relative_path(path)
        || object
            .get("required")
            .is_some_and(|required| !required.is_boolean())
    {
        return Err(contract("Execution artifact is invalid."));
    }
    Ok(ExecutionArtifact {
        name: name.to_string(),
        path: path.to_string(),
        required: object.get("required").and_then(Value::as_bool),
    })
}

fn parse_matrix(value: &Value) -> PolicyResult<BTreeMap<String, Vec<String>>> {
    let object = value
        .as_object()
        .filter(|object| object.len() <= 16)
        .ok_or_else(|| contract("Execution matrix is invalid."))?;
    let mut result = BTreeMap::new();
    for (key, raw) in object {
        if !is_matrix_key(key) {
            return Err(contract(format!("Execution matrix key is invalid: {key}.")));
        }
        let values = unique_strings(raw, &format!("matrix.{key}"), |_| true)?;
        if values.is_empty()
            || values.len() > 32
            || values.iter().any(|item| item.len() > 256)
        {
            return Err(contract(format!(
                "Execution matrix values are invalid: {key}."
            )));
        }
        result.insert(key.clone(), values);
    }
    Ok(result)
}

fn parse_job(value: &Value) -> PolicyResult<ExecutionJob> {
    let object = value
        .as_object()
        .ok_or_else(|| contract("Execution job must be an object."))?;
    exact_keys(
        object,
        &[
            "id",
            "runner_profile",
            "command",
            "working_directory",
            "timeout_minutes",
            "depends_on",
            "capability_requests",
            "matrix",
            "artifacts",
        ],
        &[
            "id",
            "runner_profile",
            "command",
            "timeout_minutes",
            "capability_requests",
        ],
    )?;
    let id = object.get("id").and_then(Value::as_str).unwrap_or("");
    let runner_profile = object
        .get("runner_profile")
        .and_then(Value::as_str)
        .unwrap_or("");
    let timeout = object
        .get("timeout_minutes")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    if !is_lower_identifier(id, 63)
        || !is_lower_identifier(runner_profile, 63)
        || !(1..=360).contains(&timeout)
    {
        return Err(contract(
            "Execution job identity, runner profile, or timeout is invalid.",
        ));
    }
    let command = object
        .get("command")
        .and_then(Value::as_array)
        .filter(|items| {
            !items.is_empty()
                && items
                    .iter()
                    .all(|item| item.as_str().is_some_and(|text| !text.is_empty()))
        })
        .ok_or_else(|| contract(format!("Execution command is invalid: {id}.")))?;
    let command: Vec<String> = command
        .iter()
        .map(|item| item.as_str().unwrap_or("").to_string())
        .collect();
    if command.len() > 64 || command.iter().any(|item| item.len() > 4096) {
        return Err(contract(format!("Execution command is too large: {id}.")));
    }
    let working_directory = object
        .get("working_directory")
        .and_then(Value::as_str)
        .map(str::to_string);
    if object.contains_key("working_directory")
        && (working_directory.is_none()
            || working_directory.as_ref().is_some_and(|item| item.len() > 512)
            || working_directory
                .as_ref()
                .is_some_and(|item| !is_safe_relative_path(item)))
    {
        return Err(contract(format!(
            "Execution working directory is unsafe: {id}."
        )));
    }
    let depends_on = match object.get("depends_on") {
        None => Vec::new(),
        Some(value) => unique_strings(value, &format!("job.{id}.depends_on"), |item| {
            is_lower_identifier(item, 63)
        })?,
    };
    if depends_on.len() > 32 || depends_on.iter().any(|item| item == id) {
        return Err(contract(format!(
            "Execution dependencies are invalid: {id}."
        )));
    }
    let capability_requests = unique_strings(
        object.get("capability_requests").unwrap_or(&Value::Null),
        &format!("job.{id}.capability_requests"),
        is_capability,
    )?;
    if capability_requests.len() > 32 {
        return Err(contract(format!(
            "Execution capability request is too large: {id}."
        )));
    }
    let artifacts = match object.get("artifacts") {
        None => Vec::new(),
        Some(value) => {
            let items = value
                .as_array()
                .filter(|items| items.len() <= 32)
                .ok_or_else(|| contract(format!("Execution artifacts are invalid: {id}.")))?;
            let parsed: Vec<ExecutionArtifact> =
                items.iter().map(parse_artifact).collect::<PolicyResult<_>>()?;
            let names: BTreeSet<&str> = parsed.iter().map(|item| item.name.as_str()).collect();
            if names.len() != parsed.len() {
                return Err(contract(format!(
                    "Execution artifact names must be unique: {id}."
                )));
            }
            parsed
        }
    };
    Ok(ExecutionJob {
        id: id.to_string(),
        runner_profile: runner_profile.to_string(),
        command,
        working_directory,
        timeout_minutes: timeout as u64,
        depends_on,
        capability_requests,
        matrix: object.get("matrix").map(parse_matrix).transpose()?,
        artifacts,
    })
}

fn validate_job_graph(jobs: &[ExecutionJob]) -> PolicyResult<()> {
    let ids: Vec<&str> = jobs.iter().map(|job| job.id.as_str()).collect();
    if ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
        return Err(contract(
            "Execution job ids must be unique within an operation.",
        ));
    }
    let known: BTreeSet<&str> = ids.iter().copied().collect();
    for job in jobs {
        for dependency in &job.depends_on {
            if !known.contains(dependency.as_str()) {
                return Err(contract(format!(
                    "Execution dependency does not exist: {} -> {dependency}.",
                    job.id
                )));
            }
        }
    }
    let by_id: BTreeMap<&str, &ExecutionJob> =
        jobs.iter().map(|job| (job.id.as_str(), job)).collect();
    let mut states: BTreeMap<&str, u8> = BTreeMap::new();
    fn visit<'a>(
        id: &'a str,
        by_id: &BTreeMap<&'a str, &'a ExecutionJob>,
        states: &mut BTreeMap<&'a str, u8>,
    ) -> PolicyResult<()> {
        match states.get(id).copied().unwrap_or(0) {
            1 => {
                return Err(contract(format!(
                    "Execution dependency cycle detected at job: {id}."
                )))
            }
            2 => return Ok(()),
            _ => {}
        }
        states.insert(id, 1);
        if let Some(job) = by_id.get(id) {
            for dependency in &job.depends_on {
                visit(dependency, by_id, states)?;
            }
        }
        states.insert(id, 2);
        Ok(())
    }
    for id in ids {
        visit(id, &by_id, &mut states)?;
    }
    Ok(())
}

pub fn parse_execution_manifest(value: &Value) -> PolicyResult<ExecutionManifest> {
    let object = value
        .as_object()
        .ok_or_else(|| contract("Execution Manifest must be a JSON object."))?;
    exact_keys(object, &["schema_version", "operations"], &["schema_version", "operations"])?;
    if object.get("schema_version").and_then(Value::as_str) != Some("1") {
        return Err(contract(
            "Execution Manifest does not match contracts/execution-manifest.json.",
        ));
    }
    let raw_operations = object
        .get("operations")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            contract("Execution Manifest does not match contracts/execution-manifest.json.")
        })?;
    if raw_operations.is_empty() || raw_operations.keys().any(|key| !is_operation(key)) {
        return Err(contract(
            "Execution Manifest contains invalid operations.",
        ));
    }
    let mut operations = BTreeMap::new();
    for (key, raw) in raw_operations {
        let operation = raw
            .as_object()
            .ok_or_else(|| contract(format!("Execution operation must be an object: {key}.")))?;
        exact_keys(operation, &["jobs"], &["jobs"])?;
        let raw_jobs = operation
            .get("jobs")
            .and_then(Value::as_array)
            .filter(|jobs| !jobs.is_empty() && jobs.len() <= 32)
            .ok_or_else(|| contract(format!("Execution operation jobs are invalid: {key}.")))?;
        let jobs: Vec<ExecutionJob> = raw_jobs
            .iter()
            .map(parse_job)
            .collect::<PolicyResult<_>>()?;
        validate_job_graph(&jobs)?;
        operations.insert(key.clone(), jobs);
    }
    Ok(ExecutionManifest { operations })
}

/// Resolves the Linux shard matrix. Only the central dispatcher's jobs may be
/// declared, and a job that Central CI cannot schedule is never evidence.
pub fn resolve_linux_shards(manifest_value: &Value) -> PolicyResult<Vec<String>> {
    let manifest = parse_execution_manifest(manifest_value)?;
    let jobs = manifest.jobs("ci");
    for job in jobs {
        if job.id != "linux" && job.id != "windows" {
            return Err(contract(format!(
                "CI job \"{}\" is declared but not scheduled by Central CI.",
                job.id
            )));
        }
    }
    if !jobs.is_empty() && !jobs.iter().any(|job| job.id == "linux") {
        return Err(contract("CI manifest must declare a Linux job."));
    }
    let matrix = match jobs.iter().find(|job| job.id == "linux").and_then(|job| job.matrix.as_ref()) {
        None => return Ok(vec![UNSHARDED_LINUX_CI.to_string()]),
        Some(matrix) => matrix,
    };
    let shards = match matrix.get("shard") {
        Some(shards) if matrix.len() == 1 => shards,
        _ => return Err(contract("The Linux CI job matrix supports only the shard key.")),
    };
    if shards.len() > MAX_LINUX_SHARDS {
        return Err(contract(format!(
            "The Linux CI job declares more than {MAX_LINUX_SHARDS} shards."
        )));
    }
    for shard in shards {
        if !is_shard(shard) || shard == UNSHARDED_LINUX_CI {
            return Err(contract(format!("Invalid Linux CI shard name: {shard}.")));
        }
    }
    Ok(shards.clone())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivateCiPlan {
    pub linux_shards: Vec<String>,
    pub has_windows: bool,
    pub is_docs_only: bool,
}

pub fn inspect_private_ci_plan(
    value: Option<&Value>,
    has_windows_script: bool,
) -> PolicyResult<(Vec<String>, bool)> {
    let manifest = match value {
        Some(value) => Some(parse_execution_manifest(value)?),
        None => None,
    };
    let shards = match value {
        Some(value) => resolve_linux_shards(value)?,
        None => vec![UNSHARDED_LINUX_CI.to_string()],
    };
    if let Some(manifest) = &manifest {
        let declares_windows = manifest.jobs("ci").iter().any(|job| job.id == "windows");
        if declares_windows != has_windows_script {
            return Err(contract(
                "Private CI manifest and trusted Windows script disagree.",
            ));
        }
    }
    Ok((shards, has_windows_script))
}

fn exists(path: &std::path::Path) -> PolicyResult<bool> {
    match std::fs::metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(contract("Cannot inspect trusted CI controls.")),
    }
}

pub fn plan_from_trusted_control(root: &str) -> PolicyResult<PrivateCiPlan> {
    if root.is_empty() || !exists(std::path::Path::new(root))? {
        return Err(contract("Trusted CI control root is missing."));
    }
    let root = std::path::Path::new(root);
    let has_linux = exists(&root.join(".github/scripts/central-ci.sh"))?;
    let has_windows = exists(&root.join(".github/scripts/central-ci.ps1"))?;
    let manifest_path = root.join(".github/execution-manifest.json");
    let manifest = if exists(&manifest_path)? {
        let raw = std::fs::read_to_string(&manifest_path)
            .map_err(|_| contract("Trusted CI execution manifest is invalid."))?;
        Some(
            serde_json::from_str(&raw)
                .map_err(|_| contract("Trusted CI execution manifest is invalid."))?,
        )
    } else {
        None
    };
    if !has_linux && (manifest.is_some() || has_windows) {
        return Err(contract("Trusted Linux CI entry point is missing."));
    }
    let (linux_shards, has_windows) = inspect_private_ci_plan(manifest.as_ref(), has_windows)?;
    Ok(PrivateCiPlan {
        linux_shards,
        has_windows,
        is_docs_only: !has_linux,
    })
}

pub fn allow_private_windows_numeric_diagnostic(
    policy: &Value,
    repository: &str,
    is_private: bool,
) -> PolicyResult<bool> {
    let object = policy
        .as_object()
        .filter(|object| object.get("schema_version").and_then(Value::as_i64) == Some(1))
        .filter(|object| {
            object
                .keys()
                .all(|key| key == "schema_version" || key == "private_windows_numeric_diagnostics")
        })
        .ok_or_else(|| contract("Central CI diagnostic policy is invalid."))?;
    let allowed = object
        .get("private_windows_numeric_diagnostics")
        .and_then(Value::as_array)
        .ok_or_else(|| contract("Central CI diagnostic policy is invalid."))?;
    let mut names = std::collections::BTreeSet::new();
    for name in allowed {
        let name = name.as_str().unwrap_or("");
        if !crate::is_repository_name(name) || !names.insert(name) {
            return Err(contract(
                "Central CI diagnostic repository allowlist is invalid.",
            ));
        }
    }
    Ok(is_private && names.contains(repository))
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

pub fn declares_windows_job(value: &Value) -> bool {
    match parse_execution_manifest(value) {
        Ok(manifest) => manifest.jobs("ci").iter().any(|job| job.id == "windows"),
        Err(_) => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiCapabilities {
    pub has_windows: bool,
    pub linux_shards: Vec<String>,
    pub private_windows_numeric_diagnostic: bool,
}

pub fn resolve_ci_capabilities(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    control_ref: &str,
    is_private: bool,
    diagnostic_policy: &Value,
) -> PolicyResult<CiCapabilities> {
    use base64::Engine;
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new(
            format!("Invalid repository: {repository}."),
            64,
        ));
    }
    let ref_pattern =
        regex::Regex::new(r"^(?:[0-9a-f]{40}|[A-Za-z0-9._/-]+)$").expect("ref pattern");
    if control_ref.is_empty() || !ref_pattern.is_match(control_ref) || control_ref.contains("..") {
        return Err(PolicyError::new("Invalid trusted control ref.", 64));
    }
    let encoded = encode_component(control_ref);
    let has_target_windows_script = match reader.get(&format!(
        "repos/{repository}/contents/.github/scripts/central-ci.ps1?ref={encoded}"
    )) {
        Ok(_) => true,
        Err(error) if error.is_missing() => false,
        Err(error) => return Err(PolicyError::new(error.message, 65)),
    };
    let manifest = match reader.get(&format!(
        "repos/{repository}/contents/.github/execution-manifest.json?ref={encoded}"
    )) {
        Ok(response) => {
            let content = response.get("content").and_then(Value::as_str).unwrap_or("");
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(content.chars().filter(|character| !character.is_whitespace()).collect::<String>())
                .map_err(|_| contract("The trusted Execution Manifest is not valid JSON."))?;
            let value: Value = serde_json::from_slice(&bytes)
                .map_err(|_| contract("The trusted Execution Manifest is not valid JSON."))?;
            Some(value)
        }
        Err(error) if error.is_missing() => None,
        Err(error) => return Err(PolicyError::new(error.message, 65)),
    };
    let declares_windows = manifest.as_ref().is_some_and(declares_windows_job);
    let has_windows = has_target_windows_script || declares_windows;
    let linux_shards = match &manifest {
        None => vec![UNSHARDED_LINUX_CI.to_string()],
        Some(manifest) => resolve_linux_shards(manifest)?,
    };
    Ok(CiCapabilities {
        has_windows,
        linux_shards,
        private_windows_numeric_diagnostic: has_windows
            && allow_private_windows_numeric_diagnostic(diagnostic_policy, repository, is_private)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn linux() -> Value {
        json!({
            "id": "linux",
            "runner_profile": "linux-standard",
            "command": ["bash", "{control_root}/.github/scripts/central-ci.sh", "{target_root}"],
            "timeout_minutes": 180,
            "capability_requests": ["source.read"]
        })
    }

    fn windows() -> Value {
        json!({
            "id": "windows",
            "runner_profile": "windows-build",
            "command": ["pwsh", "-File", "{control_root}/.github/scripts/central-ci.ps1", "-TargetRoot", "{target_root}"],
            "timeout_minutes": 90,
            "capability_requests": ["source.read"]
        })
    }

    fn manifest(jobs: Vec<Value>) -> Value {
        json!({"schema_version": "1", "operations": {"ci": {"jobs": jobs}}})
    }

    #[test]
    fn ci_capabilities_read_the_pinned_manifest_and_diagnostic_policy() {
        use base64::Engine;
        use std::collections::BTreeMap;
        struct Reader(BTreeMap<String, Value>);
        impl crate::github::GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
                self.0.get(path).cloned().ok_or_else(|| crate::github::GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
            }
        }
        let repository = "fongap-labs/example";
        let manifest = json!({
            "schema_version": "1",
            "operations": {"ci": {"jobs": [
                {"id": "linux", "runner_profile": "linux-standard", "command": ["bash", "x"], "timeout_minutes": 5, "capability_requests": [], "matrix": {"shard": ["checks", "python"]}},
                {"id": "windows", "runner_profile": "windows-build", "command": ["pwsh", "-File", "x.ps1"], "timeout_minutes": 5, "capability_requests": []}
            ]}}
        });
        let encoded = base64::engine::general_purpose::STANDARD.encode(manifest.to_string());
        let reader = Reader(BTreeMap::from([
            (
                format!("repos/{repository}/contents/.github/scripts/central-ci.ps1?ref=main"),
                json!({"type": "file"}),
            ),
            (
                format!("repos/{repository}/contents/.github/execution-manifest.json?ref=main"),
                json!({"content": encoded}),
            ),
        ]));
        let diagnostic = json!({"schema_version": 1, "private_windows_numeric_diagnostics": [repository]});
        let capabilities =
            resolve_ci_capabilities(&reader, repository, "main", true, &diagnostic).unwrap();
        assert!(capabilities.has_windows);
        assert_eq!(capabilities.linux_shards, ["checks", "python"]);
        assert!(capabilities.private_windows_numeric_diagnostic);
        let empty = Reader(BTreeMap::new());
        let capabilities = resolve_ci_capabilities(&empty, repository, "main", false, &diagnostic).unwrap();
        assert!(!capabilities.has_windows);
        assert_eq!(capabilities.linux_shards, ["all"]);
        assert!(!capabilities.private_windows_numeric_diagnostic);
        assert_eq!(
            resolve_ci_capabilities(&empty, repository, "..", false, &diagnostic)
                .unwrap_err()
                .code,
            64
        );
        assert!(allow_private_windows_numeric_diagnostic(&json!({"schema_version": 2}), repository, true).is_err());
        assert!(allow_private_windows_numeric_diagnostic(&json!({"schema_version": 1, "private_windows_numeric_diagnostics": ["invalid"]}), repository, true).is_err());
    }

    #[test]
    fn shard_matrix_is_resolved_from_the_manifest() {
        let mut sharded = linux();
        sharded["matrix"] = json!({"shard": ["checks", "python", "rust-crates"]});
        assert_eq!(
            resolve_linux_shards(&manifest(vec![sharded, windows()])).unwrap(),
            vec!["checks", "python", "rust-crates"]
        );
        assert_eq!(
            resolve_linux_shards(&manifest(vec![linux()])).unwrap(),
            vec!["all"]
        );
    }

    #[test]
    fn unsupported_jobs_and_shards_fail_closed() {
        let mut unknown = linux();
        unknown["id"] = json!("unmapped-test");
        assert!(resolve_linux_shards(&manifest(vec![unknown])).is_err());
        assert!(resolve_linux_shards(&manifest(vec![windows()])).is_err());
        let mut reserved = linux();
        reserved["matrix"] = json!({"shard": ["all"]});
        assert!(resolve_linux_shards(&manifest(vec![reserved])).is_err());
        let mut extra = linux();
        extra["matrix"] = json!({"shard": ["checks"], "os": ["linux"]});
        assert!(resolve_linux_shards(&manifest(vec![extra])).is_err());
        let mut many = linux();
        many["matrix"] = json!({"shard": ["a","b","c","d","e","f","g","h","i"]});
        assert!(resolve_linux_shards(&manifest(vec![many])).is_err());
    }

    #[test]
    fn trusted_control_requires_a_linux_entry_point_for_a_manifest() {
        let root = std::env::temp_dir().join(format!(
            "aw-execution-plan-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let plan = plan_from_trusted_control(root.to_str().unwrap()).unwrap();
        assert!(plan.is_docs_only);
        assert_eq!(plan.linux_shards, vec!["all"]);
        assert!(!plan.has_windows);
        let scripts = root.join(".github/scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        let manifest_path = root.join(".github/execution-manifest.json");
        std::fs::write(&manifest_path, manifest(vec![linux()]).to_string()).unwrap();
        assert!(plan_from_trusted_control(root.to_str().unwrap()).is_err());
        std::fs::remove_file(&manifest_path).unwrap();
        std::fs::write(scripts.join("central-ci.sh"), "").unwrap();
        assert!(!plan_from_trusted_control(root.to_str().unwrap())
            .unwrap()
            .is_docs_only);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn manifest_identity_and_graph_are_validated() {
        let mut duplicate = linux();
        duplicate["depends_on"] = json!(["linux"]);
        assert!(parse_execution_manifest(&manifest(vec![linux()])).is_ok());
        assert!(parse_execution_manifest(&manifest(vec![duplicate])).is_err());
        let mut missing_dependency = linux();
        missing_dependency["depends_on"] = json!(["build"]);
        assert!(parse_execution_manifest(&manifest(vec![missing_dependency])).is_err());
        assert!(parse_execution_manifest(&json!({"schema_version": "2", "operations": {}})).is_err());
        assert!(parse_execution_manifest(&json!({"schema_version": "1", "operations": {"other": {"jobs": []}}})).is_err());
    }

    #[test]
    fn job_contract_rejects_unsafe_paths_and_oversized_commands() {
        let mut unsafe_path = linux();
        unsafe_path["working_directory"] = json!("../escape");
        assert!(parse_execution_manifest(&manifest(vec![unsafe_path])).is_err());
        let mut large = linux();
        large["command"] = json!(["x".repeat(4097)]);
        assert!(parse_execution_manifest(&manifest(vec![large])).is_err());
        let mut bad_timeout = linux();
        bad_timeout["timeout_minutes"] = json!(0);
        assert!(parse_execution_manifest(&manifest(vec![bad_timeout])).is_err());
    }
}
