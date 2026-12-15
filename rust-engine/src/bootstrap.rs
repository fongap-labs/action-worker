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
