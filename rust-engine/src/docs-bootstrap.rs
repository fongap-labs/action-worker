//! Documentation-only bootstrap verification for managed repositories.
//!
//! This approves only reviewed regular documents. It does not approve source,
//! test, build or configuration changes, and it never claims application tests
//! ran.

use crate::clean_root::{DELTA_CLEAN_ROOT_TREE_SHA, DELTA_REPOSITORY};
use crate::policy::{PolicyError, PolicyResult};

pub const BRIDGE_PATH: &str = ".github/workflows/notify-action-worker.yml";
pub const PUBLIC_ALLOWED_FILES: [&str; 6] = [
    "LICENSE",
    "README.md",
    "AGENTS.md",
    "AGENT_CONTEXT.md",
    "CLAUDE.md",
    "CHANGELOG.md",
];
pub const PUBLIC_EDITABLE_DOCS: [&str; 5] = [
    "README.md",
    "AGENTS.md",
    "AGENT_CONTEXT.md",
    "CLAUDE.md",
    "CHANGELOG.md",
];
pub const PUBLIC_REQUIRED_FILES: [&str; 5] =
    ["LICENSE", "README.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitEntry {
    pub mode: String,
    pub kind: String,
    pub sha: String,
    pub path: String,
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn contract(message: &str) -> PolicyError {
    PolicyError::new(message, 65)
}

pub fn parse_docs_tree(output: &str) -> PolicyResult<Vec<GitEntry>> {
    if output.is_empty() {
        return Ok(Vec::new());
    }
    if !output.ends_with('\0') {
        return Err(contract("Delta docs Git tree is incomplete."));
    }
    let mut entries = Vec::new();
    for line in output[..output.len() - 1].split('\0') {
        let separator = line
            .find('\t')
            .ok_or_else(|| contract("Delta docs Git tree is malformed."))?;
        let metadata: Vec<&str> = line[..separator].split(' ').collect();
        if metadata.len() != 3 {
            return Err(contract("Delta docs Git mode is malformed."));
        }
        entries.push(GitEntry {
            mode: metadata[0].to_string(),
            kind: metadata[1].to_string(),
            sha: metadata[2].to_string(),
            path: line[separator + 1..].to_string(),
        });
    }
    Ok(entries)
}

pub fn verify_delta_docs_tree(
    entries: &[GitEntry],
    changes: &[String],
    trusted_bridge_blob_sha: &str,
) -> PolicyResult<()> {
    let mut paths = std::collections::BTreeSet::new();
    for entry in entries {
        let is_allowed = PUBLIC_ALLOWED_FILES.contains(&entry.path.as_str())
            || (entry.path == BRIDGE_PATH
                && !trusted_bridge_blob_sha.is_empty()
                && entry.sha == trusted_bridge_blob_sha);
        if !is_allowed
            || paths.contains(&entry.path)
            || entry.mode != "100644"
            || entry.kind != "blob"
            || !is_sha(&entry.sha)
        {
            return Err(contract(
                "Delta docs bootstrap must contain only reviewed regular documents.",
            ));
        }
        paths.insert(entry.path.clone());
    }
    if PUBLIC_REQUIRED_FILES
        .iter()
        .any(|path| !paths.contains(*path))
    {
        return Err(contract(
            "Delta docs bootstrap is missing a required document.",
        ));
    }
    let valid_change = |line: &String| {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() != 2 {
            return false;
        }
        let status = fields[0];
        let path = fields[1];
        (matches!(status, "A" | "M") && PUBLIC_EDITABLE_DOCS.contains(&path))
            || (!trusted_bridge_blob_sha.is_empty()
                && matches!(status, "A" | "M")
                && path == BRIDGE_PATH
                && entries
                    .iter()
                    .any(|entry| entry.path == BRIDGE_PATH && entry.sha == trusted_bridge_blob_sha))
    };
    if changes.is_empty() || changes.iter().any(|line| !valid_change(line)) {
        return Err(contract(
            "Delta docs bootstrap changed files outside the document allowlist.",
        ));
    }
    Ok(())
}

pub fn verify_delta_docs_trust_anchor(
    control_sha: &str,
    base: &str,
    head: &str,
    pr_number: &str,
    root_tree: &str,
) -> PolicyResult<()> {
    let valid_number = !pr_number.is_empty()
        && (!pr_number.starts_with('0') || pr_number == "0")
        && pr_number.bytes().all(|byte| byte.is_ascii_digit());
    if !valid_number {
        return Err(contract(
            "Delta docs central CI PR identity is invalid.",
        ));
    }
    let expected = if pr_number == "0" { head } else { base };
    if !is_sha(control_sha) || control_sha != expected || root_tree != DELTA_CLEAN_ROOT_TREE_SHA {
        return Err(contract(
            "Delta docs control checkout or trusted root does not match.",
        ));
    }
    Ok(())
}

pub fn is_delta_docs_repository(repository: &str) -> bool {
    repository == DELTA_REPOSITORY
}

pub const NATIVE_CALLER_PATH: &str = ".github/workflows/private-source-ci.yml";
pub const MAIN_CALLER_PATH: &str = ".github/workflows/private-ref-ci.yml";
pub const PRIVATE_REQUIRED_FILES: [&str; 5] =
    ["LICENSE", "README.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md"];

pub fn git_blob_sha(content: &[u8]) -> Result<String, String> {
    use std::io::Write;
    let mut child = std::process::Command::new("git")
        .args(["hash-object", "--stdin"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| "Git blob hashing is unavailable.".to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(content)
            .map_err(|_| "Git blob hashing failed.".to_string())?;
    }
    let output = child
        .wait_with_output()
        .map_err(|_| "Git blob hashing failed.".to_string())?;
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() || !is_sha(&sha) {
        return Err("Git blob hashing failed.".to_string());
    }
    Ok(sha)
}

#[allow(clippy::too_many_arguments)]
pub fn verify_private_docs_trees(
    base_entries: &[GitEntry],
    head_entries: &[GitEntry],
    changes: &[String],
    trusted_bridge_blob_sha: &str,
    is_ref_check: bool,
    trusted_native_caller_sha: &str,
    approved_native_caller_shas: &[String],
    approved_main_caller_shas: &[String],
    approved_bridge_blob_shas: &[String],
) -> PolicyResult<()> {
    for entries in [base_entries, head_entries] {
        let mut paths = std::collections::BTreeSet::new();
        for entry in entries {
            let is_allowed = PUBLIC_ALLOWED_FILES.contains(&entry.path.as_str())
                || (entry.path == BRIDGE_PATH
                    && (entry.sha == trusted_bridge_blob_sha
                        || approved_bridge_blob_shas.contains(&entry.sha)))
                || (entry.path == NATIVE_CALLER_PATH
                    && ((!trusted_native_caller_sha.is_empty()
                        && entry.sha == trusted_native_caller_sha)
                        || approved_native_caller_shas.contains(&entry.sha)))
                || (entry.path == MAIN_CALLER_PATH
                    && approved_main_caller_shas.contains(&entry.sha));
            if !is_allowed
                || paths.contains(&entry.path)
                || entry.mode != "100644"
                || entry.kind != "blob"
                || !is_sha(&entry.sha)
            {
                return Err(contract(
                    "Private docs baseline contains an unapproved tracked file.",
                ));
            }
            paths.insert(entry.path.clone());
        }
        let required = ["README.md", "CHANGELOG.md", BRIDGE_PATH];
        if required.iter().any(|path| !paths.contains(*path))
            || (!trusted_native_caller_sha.is_empty() && !paths.contains(NATIVE_CALLER_PATH))
        {
            return Err(contract(
                "Private docs baseline is missing required trusted files.",
            ));
        }
    }
    let head_paths: std::collections::BTreeSet<&str> =
        head_entries.iter().map(|entry| entry.path.as_str()).collect();
    if PRIVATE_REQUIRED_FILES
        .iter()
        .any(|path| !head_paths.contains(path))
    {
        return Err(contract(
            "Private docs candidate is missing required documents.",
        ));
    }
    let base_native = base_entries
        .iter()
        .find(|entry| entry.path == NATIVE_CALLER_PATH)
        .map(|entry| entry.sha.as_str());
    let base_bridge = base_entries
        .iter()
        .find(|entry| entry.path == BRIDGE_PATH)
        .map(|entry| entry.sha.as_str());
    let valid_change = |line: &String| {
        let fields: Vec<&str> = line.split('\t').collect();
        if fields.len() != 2 {
            return false;
        }
        let status = fields[0];
        let path = fields[1];
        let head_entry = |name: &str| head_entries.iter().find(|entry| entry.path == name);
        let changed = matches!(status, "A" | "M");
        (changed && PUBLIC_EDITABLE_DOCS.contains(&path))
            || (status == "A" && path == "LICENSE")
            || (changed
                && path == MAIN_CALLER_PATH
                && head_entry(MAIN_CALLER_PATH)
                    .is_some_and(|entry| approved_main_caller_shas.contains(&entry.sha)))
            || (changed
                && path == NATIVE_CALLER_PATH
                && head_entry(NATIVE_CALLER_PATH).is_some_and(|entry| {
                    (!trusted_native_caller_sha.is_empty()
                        && entry.sha == trusted_native_caller_sha
                        && base_native != Some(entry.sha.as_str()))
                        || (is_ref_check && approved_native_caller_shas.contains(&entry.sha))
                }))
            || (changed
                && path == BRIDGE_PATH
                && head_entry(BRIDGE_PATH).is_some_and(|entry| {
                    entry.sha == trusted_bridge_blob_sha
                        && base_bridge != Some(entry.sha.as_str())
                }))
    };
    if (!is_ref_check && changes.is_empty()) || changes.iter().any(|line| !valid_change(line)) {
        return Err(contract(
            "Private docs baseline changed files outside the document allowlist.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(path: &str, sha: &str) -> GitEntry {
        GitEntry {
            mode: "100644".to_string(),
            kind: "blob".to_string(),
            sha: sha.to_string(),
            path: path.to_string(),
        }
    }

    fn tree() -> Vec<GitEntry> {
        PUBLIC_REQUIRED_FILES
            .iter()
            .map(|path| entry(path, &"a".repeat(40)))
            .collect()
    }

    #[test]
    fn docs_trees_are_parsed_strictly() {
        let output = format!(
            "100644 blob {}	README.md\0",
            "a".repeat(40)
        );
        let entries = parse_docs_tree(&output).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "README.md");
        assert!(parse_docs_tree("").unwrap().is_empty());
        assert!(parse_docs_tree("100644 blob abc\tREADME.md").is_err());
        assert!(parse_docs_tree("broken").is_err());
        assert!(parse_docs_tree("100644 blob\tREADME.md\0").is_err());
    }

    #[test]
    fn only_reviewed_documents_and_safe_changes_are_accepted() {
        let changes = vec!["M\tREADME.md".to_string()];
        assert!(verify_delta_docs_tree(&tree(), &changes, "").is_ok());
        let mut extra = tree();
        extra.push(entry("src/main.ts", &"b".repeat(40)));
        assert!(verify_delta_docs_tree(&extra, &changes, "").is_err());
        let mut duplicate = tree();
        duplicate.push(entry("README.md", &"b".repeat(40)));
        assert!(verify_delta_docs_tree(&duplicate, &changes, "").is_err());
        let mut missing = tree();
        missing.retain(|item| item.path != "LICENSE");
        assert!(verify_delta_docs_tree(&missing, &changes, "").is_err());
        for bad in [
            vec![],
            vec!["D\tREADME.md".to_string()],
            vec!["M\tsrc/main.ts".to_string()],
            vec!["M\tREADME.md\textra".to_string()],
        ] {
            assert!(verify_delta_docs_tree(&tree(), &bad, "").is_err());
        }
        let bridge = "c".repeat(40);
        let mut with_bridge = tree();
        with_bridge.push(entry(BRIDGE_PATH, &bridge));
        assert!(verify_delta_docs_tree(
            &with_bridge,
            &[format!("A\t{BRIDGE_PATH}")],
            &bridge
        )
        .is_ok());
    }

    #[test]
    fn blob_hashes_match_the_git_algorithm() {
        assert_eq!(
            git_blob_sha(b"abc").unwrap(),
            "f2ba8f84ab5c1bce84a7b441cb1959cfc7093b7f"
        );
        assert_eq!(
            git_blob_sha(b"").unwrap(),
            "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
        );
    }

    #[test]
    fn private_docs_trees_require_trusted_callers() {
        let base = vec![
            entry("README.md", &"a".repeat(40)),
            entry("CHANGELOG.md", &"a".repeat(40)),
            entry(BRIDGE_PATH, &"b".repeat(40)),
        ];
        let head = vec![
            entry("LICENSE", &"a".repeat(40)),
            entry("README.md", &"a".repeat(40)),
            entry("AGENTS.md", &"a".repeat(40)),
            entry("CLAUDE.md", &"a".repeat(40)),
            entry("CHANGELOG.md", &"a".repeat(40)),
            entry(BRIDGE_PATH, &"b".repeat(40)),
        ];
        assert!(verify_private_docs_trees(
            &base,
            &head,
            &["M\tREADME.md".to_string()],
            &"b".repeat(40),
            false,
            "",
            &[],
            &[],
            &[]
        )
        .is_ok());
        assert!(verify_private_docs_trees(
            &base,
            &head,
            &[],
            &"b".repeat(40),
            false,
            "",
            &[],
            &[],
            &[]
        )
        .is_err());
        let mut extra = head.clone();
        extra.push(entry("src/main.ts", &"a".repeat(40)));
        assert!(verify_private_docs_trees(
            &base,
            &extra,
            &["M\tREADME.md".to_string()],
            &"b".repeat(40),
            false,
            "",
            &[],
            &[],
            &[]
        )
        .is_err());
    }

    #[test]
    fn trust_anchor_binds_the_control_checkout_and_clean_root() {
        let control = "a".repeat(40);
        let other = "b".repeat(40);
        assert!(verify_delta_docs_trust_anchor(&control, &control, &other, "7", DELTA_CLEAN_ROOT_TREE_SHA).is_ok());
        assert!(verify_delta_docs_trust_anchor(&other, &control, &other, "0", DELTA_CLEAN_ROOT_TREE_SHA).is_ok());
        assert!(verify_delta_docs_trust_anchor(&control, &control, &other, "07", DELTA_CLEAN_ROOT_TREE_SHA).is_err());
        assert!(verify_delta_docs_trust_anchor(&control, &control, &other, "7", &"b".repeat(40)).is_err());
        assert!(verify_delta_docs_trust_anchor("main", &control, &other, "7", DELTA_CLEAN_ROOT_TREE_SHA).is_err());
    }
}
