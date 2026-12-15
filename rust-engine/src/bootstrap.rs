//! Merge-group workflow bootstrap tree checks.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const MESSAGE: &str = "Workflow promotion is not an exact approved merge-group bootstrap.";
pub const MERGE_GROUP_BOOTSTRAP_PATH: &str = ".github/workflows/notify-action-worker.yml";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEntry {
    pub path: String,
    pub mode: String,
    pub kind: String,
    pub sha: String,
}

fn fail() -> PolicyError {
    PolicyError::new(MESSAGE, 75)
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn normalize_tree_entry(value: &Value) -> PolicyResult<TreeEntry> {
    let path = value.get("path").and_then(Value::as_str).unwrap_or("");
    let kind = value.get("type").and_then(Value::as_str).unwrap_or("");
    let sha = value.get("sha").and_then(Value::as_str).unwrap_or("");
    let mut mode = value.get("mode").and_then(Value::as_str).unwrap_or("");
    if kind == "tree" && (mode == "040000" || mode == "40000") {
        mode = "40000";
    }
    let valid_mode = (kind == "tree" && mode == "40000")
        || (kind == "blob" && ["100644", "100755", "120000"].contains(&mode))
        || (kind == "commit" && mode == "160000");
    if !value.is_object()
        || path.is_empty()
        || path.starts_with('/')
        || path.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        || !valid_mode
        || !is_sha(sha)
    {
        return Err(fail());
    }
    Ok(TreeEntry {
        path: path.to_string(),
        mode: mode.to_string(),
        kind: kind.to_string(),
        sha: sha.to_string(),
    })
}

pub fn read_tree_rows(value: &Value, expected_sha: &str) -> PolicyResult<Vec<TreeEntry>> {
    let rows = value
        .get("tree")
        .and_then(Value::as_array)
        .filter(|_| {
            value.get("sha").and_then(Value::as_str) == Some(expected_sha)
                && value.get("truncated").and_then(Value::as_bool) == Some(false)
        })
        .ok_or_else(fail)?;
    let entries: Vec<TreeEntry> = rows
        .iter()
        .map(normalize_tree_entry)
        .collect::<PolicyResult<_>>()?;
    let tree_paths: BTreeSet<&str> = entries
        .iter()
        .filter(|entry| entry.kind == "tree")
        .map(|entry| entry.path.as_str())
        .collect();
    let mut seen = BTreeSet::new();
    for entry in &entries {
        if !seen.insert(entry.path.as_str()) {
            return Err(fail());
        }
        let parent = entry.path.rsplit_once('/').map(|(parent, _)| parent).unwrap_or("");
        if !parent.is_empty() && !tree_paths.contains(parent) {
            return Err(fail());
        }
    }
    Ok(entries)
}

pub fn same_tree_entry(left: &TreeEntry, right: &TreeEntry) -> bool {
    left.path == right.path
        && left.mode == right.mode
        && left.kind == right.kind
        && left.sha == right.sha
}

pub fn assert_only_workflow_changed(
    base_entries: &[TreeEntry],
    promoted_entries: &[TreeEntry],
    path: &str,
    expected_blob_sha: &str,
) -> PolicyResult<()> {
    let base: BTreeMap<&str, &TreeEntry> =
        base_entries.iter().map(|entry| (entry.path.as_str(), entry)).collect();
    let promoted: BTreeMap<&str, &TreeEntry> = promoted_entries
        .iter()
        .map(|entry| (entry.path.as_str(), entry))
        .collect();
    if base.len() != promoted.len() || !base.contains_key(path) || !promoted.contains_key(path) {
        return Err(fail());
    }
    let parts: Vec<&str> = path.split('/').collect();
    let ancestors: BTreeSet<String> = (1..parts.len())
        .map(|index| parts[..index].join("/"))
        .collect();
    for (entry_path, before) in &base {
        let Some(after) = promoted.get(entry_path) else {
            return Err(fail());
        };
        if before.mode != after.mode || before.kind != after.kind {
            return Err(fail());
        }
        if *entry_path == path {
            if before.kind != "blob"
                || before.mode != "100644"
                || after.kind != "blob"
                || after.mode != "100644"
                || after.sha == before.sha
                || after.sha != expected_blob_sha
            {
                return Err(fail());
            }
        } else if !(ancestors.contains(*entry_path) && before.kind == "tree")
            && !same_tree_entry(before, after)
        {
            return Err(fail());
        }
    }
    Ok(())
}

fn empty_record(value: Option<&Value>) -> bool {
    value.is_some_and(|value| value.as_object().is_some_and(|object| object.is_empty()))
}

fn parse_workflow(content: &str) -> PolicyResult<Value> {
    let value: Value =
        serde_yaml::from_str(content).map_err(|_| fail())?;
    if !value.is_object() {
        return Err(fail());
    }
    Ok(value)
}

fn has_no_top_level_environment(workflow: &Value) -> bool {
    !workflow
        .as_object()
        .is_some_and(|object| object.contains_key("env"))
}

fn event_scoped_away_from_merge_group(condition: Option<&Value>, events: &Value) -> bool {
    let Some(condition) = condition.and_then(Value::as_str) else {
        return false;
    };
    if condition.contains("||") || condition.contains("merge_group") {
        return false;
    }
    let pattern = regex::Regex::new(
        r"^github\.event_name\s*==\s*'([a-z][a-z0-9_]*)'(?:\s*&&\s*[^|]+)?$",
    )
    .expect("event condition");
    let Some(captures) = pattern.captures(condition.trim()) else {
        return false;
    };
    let event = captures.get(1).map(|item| item.as_str()).unwrap_or("");
    !event.is_empty()
        && event != "merge_group"
        && events
            .as_object()
            .is_some_and(|object| object.contains_key(event))
}

fn validate_merge_group_observer(job: Option<&Value>) -> PolicyResult<()> {
    let job = job.ok_or_else(fail)?;
    let object = job.as_object().ok_or_else(fail)?;
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["if", "name", "permissions", "runs-on", "steps", "timeout-minutes"]
        || object.get("name").and_then(Value::as_str) != Some("Observe merge group")
        || object.get("if").and_then(Value::as_str)
            != Some("github.event_name == 'merge_group'")
        || object.get("runs-on").and_then(Value::as_str) != Some("ubuntu-24.04")
        || object.get("timeout-minutes").and_then(Value::as_i64) != Some(1)
        || !empty_record(object.get("permissions"))
        || object
            .get("steps")
            .and_then(Value::as_array)
            .map(Vec::len)
            != Some(1)
    {
        return Err(fail());
    }
    let step = object
        .get("steps")
        .and_then(Value::as_array)
        .and_then(|steps| steps.first())
        .ok_or_else(fail)?;
    let step = step.as_object().ok_or_else(fail)?;
    let mut keys: Vec<&str> = step.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["name", "run"]
        || step.get("name").and_then(Value::as_str) != Some("Record merge group event")
        || step.get("run").and_then(Value::as_str) != Some("echo 'Merge group event observed.'")
    {
        return Err(fail());
    }
    Ok(())
}

pub fn validate_source_workflow(content: &str, approved_template: &str) -> PolicyResult<()> {
    if content != approved_template {
        return Err(fail());
    }
    let workflow = parse_workflow(content)?;
    let events = workflow.get("on").cloned().unwrap_or(Value::Null);
    let jobs = workflow.get("jobs").cloned().unwrap_or(Value::Null);
    let merge_group = events.get("merge_group").cloned().unwrap_or(Value::Null);
    let merge_group_keys: Vec<&str> = merge_group
        .as_object()
        .map(|object| object.keys().map(String::as_str).collect())
        .unwrap_or_default();
    let types = merge_group.get("types").and_then(Value::as_array);
    if !has_no_top_level_environment(&workflow)
        || !empty_record(workflow.get("permissions"))
        || !events.is_object()
        || !merge_group.is_object()
        || merge_group_keys != ["types"]
        || types.map(|items| items.len()) != Some(1)
        || types.and_then(|items| items.first()).and_then(Value::as_str) != Some("checks_requested")
        || !jobs.is_object()
    {
        return Err(fail());
    }
    let jobs_object = jobs.as_object().ok_or_else(fail)?;
    validate_merge_group_observer(jobs_object.get("merge-group"))?;
    for (name, job) in jobs_object {
        if name == "merge-group" {
            continue;
        }
        if !job.is_object() || !event_scoped_away_from_merge_group(job.get("if"), &events) {
            return Err(fail());
        }
    }
    Ok(())
}

pub fn validate_target_workflow(content: &str) -> PolicyResult<()> {
    let workflow = parse_workflow(content)?;
    let events = workflow.get("on").cloned().unwrap_or(Value::Null);
    let jobs = workflow.get("jobs").cloned().unwrap_or(Value::Null);
    if !has_no_top_level_environment(&workflow)
        || !empty_record(workflow.get("permissions"))
        || !events.is_object()
        || events.as_object().is_some_and(|object| object.contains_key("merge_group"))
        || !jobs.is_object()
        || jobs.as_object().is_some_and(|object| object.contains_key("merge-group"))
        || jobs.as_object().map(|object| object.len()) == Some(0)
    {
        return Err(fail());
    }
    if let Some(object) = jobs.as_object() {
        for job in object.values() {
            if !job.is_object() || !event_scoped_away_from_merge_group(job.get("if"), &events) {
                return Err(fail());
            }
        }
    }
    Ok(())
}

fn insert_after_anchor(content: &str, section: &str, block: &str) -> PolicyResult<String> {
    let pattern = if section == "on" {
        regex::Regex::new(r"(?m)^on:[ \t]*$").expect("on anchor")
    } else {
        regex::Regex::new(r"(?m)^jobs:[ \t]*$").expect("jobs anchor")
    };
    let matches: Vec<_> = pattern.find_iter(content).collect();
    if matches.len() != 1 {
        return Err(fail());
    }
    let position = matches[0].end();
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    Ok(format!(
        "{}{}{}{}",
        &content[..position],
        newline,
        block.replace('\n', newline),
        &content[position..]
    ))
}

pub fn build_merge_group_bootstrap_workflow(
    path: &str,
    target_content: &str,
    source_content: &str,
    approved_template: &str,
) -> PolicyResult<String> {
    if path != MERGE_GROUP_BOOTSTRAP_PATH
        || target_content.len() > 64 * 1024
        || source_content.len() > 64 * 1024
        || target_content.contains('\0')
        || source_content.contains('\0')
        || !target_content.ends_with('\n')
        || !source_content.ends_with('\n')
    {
        return Err(fail());
    }
    validate_source_workflow(source_content, approved_template)?;
    validate_target_workflow(target_content)?;
    let event_block = "  merge_group:\n    types: [checks_requested]";
    let job_block = [
        "  merge-group:",
        "    name: Observe merge group",
        "    if: github.event_name == 'merge_group'",
        "    runs-on: ubuntu-24.04",
        "    timeout-minutes: 1",
        "    permissions: {}",
        "    steps:",
        "      - name: Record merge group event",
        "        run: echo 'Merge group event observed.'",
    ]
    .join("\n");
    let newline = if target_content.contains("\r\n") { "\r\n" } else { "\n" };
    let with_event = insert_after_anchor(target_content, "on", event_block)?;
    let result = insert_after_anchor(&with_event, "jobs", &job_block)?;
    if !result.ends_with(newline) {
        return Err(fail());
    }
    let parsed = parse_workflow(&result)?;
    let events = parsed.get("on").cloned().unwrap_or(Value::Null);
    let jobs = parsed.get("jobs").cloned().unwrap_or(Value::Null);
    if !events.is_object()
        || !events.get("merge_group").is_some_and(Value::is_object)
        || !jobs.is_object()
    {
        return Err(fail());
    }
    validate_merge_group_observer(jobs.get("merge-group"))?;
    Ok(result)
}

fn commit_tree_sha(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    commit_sha: &str,
) -> PolicyResult<String> {
    let commit = reader
        .get(&format!("repos/{repository}/git/commits/{commit_sha}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let tree_sha = commit
        .get("tree")
        .and_then(|tree| tree.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if commit.get("sha").and_then(Value::as_str) != Some(commit_sha) || !is_sha(tree_sha) {
        return Err(fail());
    }
    Ok(tree_sha.to_string())
}

fn decode_workflow_text(raw: &[u8], expected_sha: &str) -> PolicyResult<String> {
    if raw.is_empty() || raw.len() > 64 * 1024 {
        return Err(fail());
    }
    let content = String::from_utf8(raw.to_vec()).map_err(|_| fail())?;
    if content.contains('\0') || !content.ends_with('\n') || crate::docs_bootstrap::git_blob_sha(raw)? != expected_sha {
        return Err(fail());
    }
    Ok(content)
}

fn read_git_blob_text(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    blob_sha: &str,
) -> PolicyResult<String> {
    use base64::Engine;
    let value = reader
        .get(&format!("repos/{repository}/git/blobs/{blob_sha}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    if value.get("sha").and_then(Value::as_str) != Some(blob_sha)
        || value.get("encoding").and_then(Value::as_str) != Some("base64")
        || !value.get("content").is_some_and(Value::is_string)
    {
        return Err(fail());
    }
    let compact: String = value
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| fail())?;
    decode_workflow_text(&bytes, blob_sha)
}

fn read_contents_text(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    commit_sha: &str,
    path: &str,
) -> PolicyResult<String> {
    use base64::Engine;
    let file = reader
        .get(&format!("repos/{repository}/contents/{path}?ref={commit_sha}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let sha = file.get("sha").and_then(Value::as_str).unwrap_or("");
    if file.get("type").and_then(Value::as_str) != Some("file")
        || file.get("path").and_then(Value::as_str) != Some(path)
        || file.get("encoding").and_then(Value::as_str) != Some("base64")
        || !is_sha(sha)
        || !file.get("content").is_some_and(Value::is_string)
    {
        return Err(fail());
    }
    let compact: String = file
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| fail())?;
    decode_workflow_text(&bytes, sha)
}

#[derive(Debug, Clone)]
pub struct DerivedWorkflowTree {
    pub base_tree_sha: String,
    pub base_entries: Vec<TreeEntry>,
    pub blob_sha: String,
    pub content: String,
}

pub fn derive_merge_group_bootstrap_tree(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    base_sha: &str,
    source_sha: &str,
    path: &str,
    approved_template: &str,
) -> PolicyResult<DerivedWorkflowTree> {
    if !crate::is_repository_name(repository) || !is_sha(base_sha) || !is_sha(source_sha) || path != MERGE_GROUP_BOOTSTRAP_PATH {
        return Err(fail());
    }
    let base_tree_sha = commit_tree_sha(reader, repository, base_sha)?;
    commit_tree_sha(reader, repository, source_sha)?;
    let prefix = format!("repos/{repository}");
    let base_entries = read_tree_rows(
        &reader
            .get(&format!("{prefix}/git/trees/{base_tree_sha}?recursive=1"))
            .map_err(|error| PolicyError::new(error.message, 75))?,
        &base_tree_sha,
    )?;
    let target_entry = base_entries
        .iter()
        .find(|entry| entry.path == path)
        .ok_or_else(fail)?;
    if target_entry.kind != "blob" || target_entry.mode != "100644" {
        return Err(fail());
    }
    let target_content = read_git_blob_text(reader, repository, &target_entry.sha)?;
    let source_content = read_contents_text(reader, repository, source_sha, path)?;
    let content = build_merge_group_bootstrap_workflow(
        path,
        &target_content,
        &source_content,
        approved_template,
    )?;
    Ok(DerivedWorkflowTree {
        blob_sha: crate::docs_bootstrap::git_blob_sha(content.as_bytes())?,
        base_tree_sha,
        base_entries,
        content,
    })
}

pub fn verify_merge_group_bootstrap_tree(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    base_sha: &str,
    source_sha: &str,
    tree_sha: &str,
    path: &str,
    expected_blob_sha: &str,
    approved_template: &str,
) -> PolicyResult<String> {
    if path != MERGE_GROUP_BOOTSTRAP_PATH || !is_sha(tree_sha) {
        return Err(fail());
    }
    let derived =
        derive_merge_group_bootstrap_tree(reader, repository, base_sha, source_sha, path, approved_template)?;
    if derived.blob_sha != expected_blob_sha {
        return Err(fail());
    }
    let promoted = read_tree_rows(
        &reader
            .get(&format!("repos/{repository}/git/trees/{tree_sha}?recursive=1"))
            .map_err(|error| PolicyError::new(error.message, 75))?,
        tree_sha,
    )?;
    assert_only_workflow_changed(&derived.base_entries, &promoted, path, expected_blob_sha)?;
    Ok(derived.base_tree_sha)
}

pub fn materialize_merge_group_bootstrap_tree(
    reader: &dyn crate::github::GithubRead,
    writer: &dyn Fn(&str, &str, Option<&Value>) -> PolicyResult<Value>,
    intent: &crate::transfer_intent::TransferIntent,
    approved_template: &str,
) -> PolicyResult<String> {
    let path = intent.promotion_path.as_deref().unwrap_or("");
    if path != MERGE_GROUP_BOOTSTRAP_PATH {
        return Err(fail());
    }
    let derived = derive_merge_group_bootstrap_tree(
        reader,
        &intent.repository,
        &intent.base_sha,
        &intent.source_sha,
        path,
        approved_template,
    )?;
    if intent.promotion_blob_sha.as_deref() != Some(derived.blob_sha.as_str()) {
        return Err(fail());
    }
    let prefix = format!("repos/{}", intent.repository);
    let blob = writer(
        "POST",
        &format!("{prefix}/git/blobs"),
        Some(&serde_json::json!({"content": derived.content, "encoding": "utf-8"})),
    )?;
    if blob.get("sha").and_then(Value::as_str) != Some(derived.blob_sha.as_str()) {
        return Err(fail());
    }
    let tree = writer(
        "POST",
        &format!("{prefix}/git/trees"),
        Some(&serde_json::json!({
            "base_tree": derived.base_tree_sha,
            "tree": [{
                "path": path,
                "mode": "100644",
                "type": "blob",
                "sha": derived.blob_sha
            }]
        })),
    )?;
    let tree_sha = tree.get("sha").and_then(Value::as_str).unwrap_or("");
    if !is_sha(tree_sha) || tree_sha == derived.base_tree_sha {
        return Err(fail());
    }
    let promoted = read_tree_rows(
        &reader
            .get(&format!("{prefix}/git/trees/{tree_sha}?recursive=1"))
            .map_err(|error| PolicyError::new(error.message, 75))?,
        tree_sha,
    )?;
    assert_only_workflow_changed(&derived.base_entries, &promoted, path, &derived.blob_sha)?;
    Ok(tree_sha.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn blob(path: &str, sha: &str) -> Value {
        json!({"path": path, "mode": "100644", "type": "blob", "sha": sha})
    }

    fn tree(path: &str, sha: &str) -> Value {
        json!({"path": path, "mode": "40000", "type": "tree", "sha": sha})
    }

    #[test]
    fn tree_rows_are_complete_and_parent_linked() {
        let root = "a".repeat(40);
        let value = json!({
            "sha": root,
            "truncated": false,
            "tree": [
                tree(".github", &"b".repeat(40)),
                tree(".github/workflows", &"c".repeat(40)),
                blob(".github/workflows/notify-action-worker.yml", &"d".repeat(40))
            ]
        });
        assert_eq!(read_tree_rows(&value, &root).unwrap().len(), 3);
        let mut missing_parent = value.clone();
        missing_parent["tree"] = json!([
            tree(".github/workflows", &"c".repeat(40)),
            blob(".github/workflows/notify-action-worker.yml", &"d".repeat(40))
        ]);
        assert!(read_tree_rows(&missing_parent, &root).is_err());
        assert!(read_tree_rows(&value, &"e".repeat(40)).is_err());
        assert!(read_tree_rows(&json!({"sha": root, "truncated": true, "tree": []}), &root).is_err());
    }

    #[test]
    fn bootstrap_workflow_promotes_exactly_one_bridge() {
        let source = r#"name: Bridge
on:
  merge_group:
    types: [checks_requested]
  pull_request:
permissions: {}
jobs:
  merge-group:
    name: Observe merge group
    if: github.event_name == 'merge_group'
    runs-on: ubuntu-24.04
    timeout-minutes: 1
    permissions: {}
    steps:
      - name: Record merge group event
        run: echo 'Merge group event observed.'
  pr:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-24.04
    steps: []
"#;
        let target = r#"name: Target
on:
  pull_request:
permissions: {}
jobs:
  test:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-24.04
    steps: []
"#;
        let result =
            build_merge_group_bootstrap_workflow(MERGE_GROUP_BOOTSTRAP_PATH, target, source, source)
                .unwrap();
        assert!(result.contains("merge_group:"));
        assert!(result.contains("merge-group:"));
        assert!(build_merge_group_bootstrap_workflow("other.yml", target, source, source).is_err());
        assert!(build_merge_group_bootstrap_workflow(
            MERGE_GROUP_BOOTSTRAP_PATH,
            target,
            &source.replace("pull_request", "push"),
            source
        )
        .is_err());
    }

    #[test]
    fn only_the_promoted_workflow_blob_may_change() {
        let path = MERGE_GROUP_BOOTSTRAP_PATH;
        let base = vec![
            TreeEntry { path: ".github".to_string(), mode: "40000".to_string(), kind: "tree".to_string(), sha: "a".repeat(40) },
            TreeEntry { path: ".github/workflows".to_string(), mode: "40000".to_string(), kind: "tree".to_string(), sha: "b".repeat(40) },
            TreeEntry { path: path.to_string(), mode: "100644".to_string(), kind: "blob".to_string(), sha: "c".repeat(40) },
            TreeEntry { path: "README.md".to_string(), mode: "100644".to_string(), kind: "blob".to_string(), sha: "d".repeat(40) },
        ];
        let mut promoted = base.clone();
        promoted[2].sha = "e".repeat(40);
        assert!(assert_only_workflow_changed(&base, &promoted, path, &"e".repeat(40)).is_ok());
        assert!(assert_only_workflow_changed(&base, &promoted, path, &"f".repeat(40)).is_err());
        let mut extra = promoted.clone();
        extra.push(TreeEntry { path: "extra.txt".to_string(), mode: "100644".to_string(), kind: "blob".to_string(), sha: "f".repeat(40) });
        assert!(assert_only_workflow_changed(&base, &extra, path, &"e".repeat(40)).is_err());
    }
}
