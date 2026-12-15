//! Pinned task source Secret admission and private isolation eligibility.
//!
//! Admission reads fixed Git blobs only. No task code runs and no Secret
//! value is available here.

use base64::Engine;
use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{PolicyError, PolicyResult};
use crate::secret_scope::{is_reserved, read_secret_aliases, read_task_secret_ceiling};

pub const MAX_DECLARATION_BYTES: usize = 16_384;
pub const PRIVATE_ISOLATION_CAPABILITY: &str = "stateful-private-v1\n";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskAdmissionResult {
    pub required_count: usize,
    pub allowed_count: usize,
    pub aliased_count: usize,
}

fn is_env_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_')
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_project(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub fn parse_task_secret_declaration(contents: &str) -> PolicyResult<Vec<String>> {
    let mut seen: Vec<String> = Vec::new();
    for line in contents.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let name = line.split('#').next().unwrap_or("").trim();
        if name.is_empty() {
            continue;
        }
        if !is_env_name(name) || is_reserved(name) || seen.iter().any(|item| item == name) {
            return Err(PolicyError::new(
                "Task secret declaration contains an invalid or duplicate name.",
                65,
            ));
        }
        seen.push(name.to_string());
    }
    Ok(seen)
}

fn decode_blob(raw: &Value) -> PolicyResult<String> {
    let object = raw.as_object().ok_or_else(|| {
        PolicyError::new("Task secret declaration blob metadata is invalid.", 65)
    })?;
    let encoding = object.get("encoding").and_then(Value::as_str).unwrap_or("");
    let content = object.get("content").and_then(Value::as_str).unwrap_or("");
    let max_encoded = (MAX_DECLARATION_BYTES as f64 / 3.0).ceil() as usize * 4 + 100;
    if encoding != "base64" || content.is_empty() || content.len() > max_encoded {
        return Err(PolicyError::new(
            "Task secret declaration blob metadata is invalid.",
            65,
        ));
    }
    let compact: String = content.chars().filter(|character| !character.is_whitespace()).collect();
    let grammar = regex::Regex::new(
        r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
    )
    .expect("base64 grammar");
    if !grammar.is_match(&compact) {
        return Err(PolicyError::new(
            "Task secret declaration blob encoding is invalid.",
            65,
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| PolicyError::new("Task secret declaration blob encoding is invalid.", 65))?;
    if bytes.len() > MAX_DECLARATION_BYTES
        || base64::engine::general_purpose::STANDARD.encode(&bytes) != compact
    {
        return Err(PolicyError::new(
            "Task secret declaration exceeds the size limit.",
            65,
        ));
    }
    String::from_utf8(bytes).map_err(|_| {
        PolicyError::new("Task secret declaration must use valid UTF-8.", 65)
    })
}

pub fn validate_task_secret_admission(
    reader: &dyn GithubRead,
    repository: &str,
    project: &str,
    reference: &str,
    policy: &Value,
) -> PolicyResult<TaskAdmissionResult> {
    if !crate::is_repository_name(repository) || !is_project(project) || !is_sha(reference) {
        return Err(PolicyError::new(
            "Task admission identity must be valid and pinned.",
            64,
        ));
    }
    let commit = reader
        .get(&format!("repos/{repository}/git/commits/{reference}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let tree_sha = commit
        .get("tree")
        .and_then(|tree| tree.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(tree_sha) {
        return Err(PolicyError::new(
            "Task admission source tree identity is invalid.",
            65,
        ));
    }
    let listing = reader
        .get(&format!(
            "repos/{repository}/git/trees/{tree_sha}?recursive=1"
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    if listing.get("truncated").and_then(Value::as_bool) != Some(false)
        || !listing.get("tree").is_some_and(Value::is_array)
    {
        return Err(PolicyError::new(
            "Task admission source tree is incomplete.",
            65,
        ));
    }
    let required_path = format!("projects/{project}/.secrets.required");
    let allowed_path = format!("projects/{project}/.secrets.allowed");
    let mut required: Vec<String> = Vec::new();
    let mut allowed: Vec<String> = Vec::new();
    let mut discovered = std::collections::BTreeSet::new();
    for entry in listing
        .get("tree")
        .and_then(Value::as_array)
        .unwrap_or(&Vec::new())
    {
        let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
        let kind = if path == required_path {
            Some("required")
        } else if path == allowed_path {
            Some("allowed")
        } else {
            None
        };
        let Some(kind) = kind else {
            continue;
        };
        let sha = entry.get("sha").and_then(Value::as_str).unwrap_or("");
        if !discovered.insert(path.to_string())
            || entry.get("mode").and_then(Value::as_str) != Some("100644")
            || entry.get("type").and_then(Value::as_str) != Some("blob")
            || !is_sha(sha)
        {
            return Err(PolicyError::new(
                "Task admission refuses unsafe secret declaration files.",
                65,
            ));
        }
        let blob = reader
            .get(&format!("repos/{repository}/git/blobs/{sha}"))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let names = parse_task_secret_declaration(&decode_blob(&blob)?)?;
        if kind == "required" {
            required = names;
        } else {
            allowed = names;
        }
    }
    let mut declared = required.clone();
    declared.extend(allowed.clone());
    let unique: std::collections::BTreeSet<&String> = declared.iter().collect();
    if unique.len() != declared.len() {
        return Err(PolicyError::new(
            "Task admission refuses overlapping required and allowed declarations.",
            65,
        ));
    }
    let ceiling = read_task_secret_ceiling(policy, repository, project, &declared)?;
    if declared.iter().any(|name| !ceiling.contains(name)) {
        return Err(PolicyError::new(
            "Task admission declares secrets outside the central policy.",
            65,
        ));
    }
    let aliases = read_secret_aliases(policy, "task", repository, project)?;
    let mut sources = std::collections::BTreeSet::new();
    for name in &declared {
        let source = aliases.get(name).unwrap_or(name);
        if !is_env_name(source) || is_reserved(source) || !sources.insert(source.clone()) {
            return Err(PolicyError::new(
                "Task admission contains an invalid or overlapping credential alias.",
                65,
            ));
        }
    }
    Ok(TaskAdmissionResult {
        required_count: required.len(),
        allowed_count: allowed.len(),
        aliased_count: declared
            .iter()
            .filter(|name| aliases.contains_key(*name))
            .count(),
    })
}

fn reject() -> PolicyError {
    PolicyError::new(
        "Private isolated task pilot is not eligible; no legacy fallback.",
        77,
    )
}

pub fn validate_private_isolation_admission(
    reader: &dyn GithubRead,
    repository: &str,
    project: &str,
    sha: &str,
    operation: &str,
    policy: &Value,
) -> PolicyResult<()> {
    let owner_valid = repository
        .strip_prefix("fongap-labs/")
        .is_some_and(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        });
    if !owner_valid || !is_project(project) || !is_sha(sha) || operation != "task" {
        return Err(reject());
    }
    let metadata = reader
        .get(&format!("repos/{repository}"))
        .map_err(|_| reject())?;
    if metadata.get("private").and_then(Value::as_bool) != Some(true) {
        return Err(reject());
    }
    let entry = policy
        .get("tasks")
        .and_then(|tasks| tasks.get(repository))
        .and_then(|projects| projects.get(project))
        .filter(|entry| entry.is_object());
    let entry = entry.ok_or_else(reject)?;
    if policy.get("schema_version").and_then(Value::as_i64) != Some(1)
        || entry.get("required").and_then(Value::as_array).map(Vec::len) != Some(0)
        || entry.get("allowed").and_then(Value::as_array).map(Vec::len) != Some(0)
        || entry
            .get("aliases")
            .is_some_and(|aliases| aliases.as_object().map(|object| object.len()) != Some(0))
    {
        return Err(reject());
    }
    let admission = validate_task_secret_admission(reader, repository, project, sha, policy)
        .map_err(|_| reject())?;
    if admission.required_count != 0 || admission.allowed_count != 0 {
        return Err(reject());
    }
    let commit = reader
        .get(&format!("repos/{repository}/git/commits/{sha}"))
        .map_err(|_| reject())?;
    let tree_sha = commit
        .get("tree")
        .and_then(|tree| tree.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(tree_sha) {
        return Err(reject());
    }
    let listing = reader
        .get(&format!("repos/{repository}/git/trees/{tree_sha}?recursive=1"))
        .map_err(|_| reject())?;
    if listing.get("truncated").and_then(Value::as_bool) != Some(false)
        || !listing.get("tree").is_some_and(Value::is_array)
    {
        return Err(reject());
    }
    let marker_path = format!("projects/{project}/.isolated-private-task");
    let vars_required = format!("projects/{project}/.vars.required");
    let vars_allowed = format!("projects/{project}/.vars.allowed");
    let entries = listing.get("tree").and_then(Value::as_array).unwrap();
    let found: Vec<&Value> = entries
        .iter()
        .filter(|item| item.get("path").and_then(Value::as_str) == Some(marker_path.as_str()))
        .collect();
    if found.len() != 1
        || entries.iter().any(|item| {
            matches!(
                item.get("path").and_then(Value::as_str),
                Some(path) if path == vars_required || path == vars_allowed
            )
        })
    {
        return Err(reject());
    }
    let marker = found[0];
    let marker_sha = marker.get("sha").and_then(Value::as_str).unwrap_or("");
    if marker.get("type").and_then(Value::as_str) != Some("blob")
        || marker.get("mode").and_then(Value::as_str) != Some("100644")
        || !is_sha(marker_sha)
    {
        return Err(reject());
    }
    let blob = reader
        .get(&format!("repos/{repository}/git/blobs/{marker_sha}"))
        .map_err(|_| reject())?;
    let content = blob.get("content").and_then(Value::as_str).unwrap_or("");
    if blob.get("encoding").and_then(Value::as_str) != Some("base64") || content.len() > 128 {
        return Err(reject());
    }
    let compact: String = content.chars().filter(|character| !character.is_whitespace()).collect();
    if !compact
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
    {
        return Err(reject());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| reject())?;
    if base64::engine::general_purpose::STANDARD.encode(&bytes) != compact
        || String::from_utf8_lossy(&bytes) != PRIVATE_ISOLATION_CAPABILITY
    {
        return Err(reject());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn declarations_are_validated_and_comments_are_ignored() {
        assert_eq!(
            parse_task_secret_declaration("ALPHA_TOKEN\n# comment\nBETA_TOKEN # inline\n").unwrap(),
            ["ALPHA_TOKEN", "BETA_TOKEN"]
        );
        for invalid in ["bad-name\n", "AW_RESERVED\n", "ALPHA\nALPHA\n", "GH_TOKEN\n"] {
            assert!(parse_task_secret_declaration(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn blob_metadata_is_bounded_and_utf8() {
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"ALPHA_TOKEN\n");
        assert_eq!(
            decode_blob(&json!({"encoding": "base64", "content": encoded})).unwrap(),
            "ALPHA_TOKEN\n"
        );
        for invalid in [
            json!({"encoding": "utf8", "content": "ALPHA"}),
            json!({"encoding": "base64", "content": "!!!"}),
            json!({"encoding": "base64", "content": base64::engine::general_purpose::STANDARD.encode([0xff, 0xfe])}),
        ] {
            assert!(decode_blob(&invalid).is_err(), "{invalid}");
        }
    }
}
