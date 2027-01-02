//! Documentation-only bootstrap verification for managed repositories.
//!
//! This approves only reviewed regular documents. It does not approve source,
//! test, build or configuration changes, and it never claims application tests
//! ran.

use serde_json::Value;
use crate::clean_root::DELTA_CLEAN_ROOT_TREE_SHA;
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

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GitEntry {
    pub mode: String,
    #[serde(rename = "type")]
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

pub const NATIVE_CALLER_PATH: &str = ".github/workflows/private-source-ci.yml";
pub const MAIN_CALLER_PATH: &str = ".github/workflows/private-ref-ci.yml";
pub const PRIVATE_PROJECT_POLICY_PATH: &str = "docs/PROJECT_POLICY.md";
pub const PRIVATE_OPTIONAL_DOCS: [&str; 3] = [
    PRIVATE_PROJECT_POLICY_PATH,
    "SECURITY.md",
    ".github/PULL_REQUEST_TEMPLATE.md",
];
// Reviewed LF/CRLF normalization only. Attribute filters or other changes are not admitted.
pub const PRIVATE_ATTRIBUTES_BLOB_SHA: &str = "f6a525dbc588fd08b3a85512f7bcb73552645959";
pub const PRIVATE_REQUIRED_FILES: [&str; 5] =
    ["LICENSE", "README.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md"];

pub fn git_blob_sha(content: &[u8]) -> PolicyResult<String> {
    use std::io::Write;
    let mut child = std::process::Command::new("git")
        .args(["hash-object", "--stdin"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|_| contract("Git blob hashing is unavailable."))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(content)
            .map_err(|_| contract("Git blob hashing failed."))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|_| contract("Git blob hashing failed."))?;
    let sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !output.status.success() || !is_sha(&sha) {
        return Err(contract("Git blob hashing failed."));
    }
    Ok(sha)
}

pub fn verify_private_docs_trees_json(input: &str) -> PolicyResult<()> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request {
        base_entries: Vec<GitEntry>,
        head_entries: Vec<GitEntry>,
        changes: Vec<String>,
        trusted_bridge_blob_sha: String,
        is_ref_check: bool,
        trusted_native_caller_sha: String,
        approved_native_caller_shas: Vec<String>,
        approved_main_caller_shas: Vec<String>,
        approved_bridge_blob_shas: Vec<String>,
    }
    let request: Request = serde_json::from_str(input)
        .map_err(|_| contract("Private docs tree request is invalid."))?;
    verify_private_docs_trees(
        &request.base_entries, &request.head_entries, &request.changes,
        &request.trusted_bridge_blob_sha, request.is_ref_check,
        &request.trusted_native_caller_sha, &request.approved_native_caller_shas,
        &request.approved_main_caller_shas, &request.approved_bridge_blob_shas,
    )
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
                || PRIVATE_OPTIONAL_DOCS.contains(&entry.path.as_str())
                || (entry.path == ".gitattributes" && entry.sha == PRIVATE_ATTRIBUTES_BLOB_SHA)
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
        (changed && (PUBLIC_EDITABLE_DOCS.contains(&path) || PRIVATE_OPTIONAL_DOCS.contains(&path)))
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

fn git(root: &str, args: &[&str]) -> PolicyResult<Vec<u8>> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|_| contract("Private docs Git command failed."))?;
    if !output.status.success() {
        return Err(contract("Private docs Git command failed."));
    }
    Ok(output.stdout)
}

fn git_text(root: &str, args: &[&str]) -> PolicyResult<String> {
    let bytes = git(root, args)?;
    String::from_utf8(bytes)
        .map(|value| value.trim().to_string())
        .map_err(|_| contract("Private docs Git output is invalid."))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn caller_blob_sha(template: &str) -> PolicyResult<String> {
    git_blob_sha(template.as_bytes())
}

fn verify_private_doc_content(file: &str, contents: &[u8], shared_claude: &[u8]) -> PolicyResult<()> {
    if contents.is_empty() || contents.len() > 64 * 1024 {
        return Err(contract("Private docs content size is invalid."));
    }
    let value = std::str::from_utf8(contents)
        .map_err(|_| contract("Private docs content is invalid."))?;
    let trusted_claude = file == "CLAUDE.md" && contents == shared_claude;
    if (file.ends_with(".md") && !trusted_claude && !value.starts_with("# ")
        && !(file == ".github/PULL_REQUEST_TEMPLATE.md" && value.starts_with("## ")))
        || !value.ends_with('\n') || value.contains('\0')
    {
        return Err(contract("Private docs content is invalid."));
    }
    Ok(())
}

pub struct PrivateDocsInputs<'a> {
    pub target_root: &'a str,
    pub control_root: &'a str,
    pub base: &'a str,
    pub head: &'a str,
    pub shard: &'a str,
    pub is_native_ci: bool,
    pub pr_number: &'a str,
    pub target_repository: &'a str,
    pub target_private: &'a str,
    pub worker_root: &'a str,
}

pub fn verify_private_docs_bootstrap(inputs: &PrivateDocsInputs<'_>) -> PolicyResult<()> {
    let is_ref_check = inputs.pr_number == "0";
    let valid_number = !inputs.pr_number.is_empty()
        && (!inputs.pr_number.starts_with('0') || inputs.pr_number == "0")
        && inputs.pr_number.bytes().all(|byte| byte.is_ascii_digit());
    let repository_valid = inputs
        .target_repository
        .strip_prefix("fongap-labs/")
        .is_some_and(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        });
    if inputs.target_private != "true"
        || !repository_valid
        || !is_sha(inputs.base)
        || !is_sha(inputs.head)
        || !valid_number
        || (!is_ref_check && inputs.base == inputs.head)
        || inputs.shard != "all"
    {
        return Err(contract(
            "Private docs bootstrap requires a verified unsharded target.",
        ));
    }
    let control_sha = git_text(inputs.control_root, &["rev-parse", "HEAD"])?;
    let expected = if is_ref_check {
        inputs.head
    } else {
        inputs.base
    };
    if control_sha != expected {
        return Err(contract("Private docs control checkout is not pinned."));
    }
    git(
        inputs.target_root,
        &["merge-base", "--is-ancestor", inputs.base, inputs.head],
    )?;
    let read_tree = |sha: &str| -> PolicyResult<Vec<GitEntry>> {
        let bytes = git(
            inputs.target_root,
            &["ls-tree", "-rz", "-r", "--full-tree", sha],
        )?;
        let text = String::from_utf8(bytes)
            .map_err(|_| contract("Private docs Git tree is malformed."))?;
        parse_docs_tree(&text)
    };
    let diff_bytes = git(
        inputs.target_root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-status",
            "-z",
            inputs.base,
            inputs.head,
            "--",
        ],
    )?;
    let diff = String::from_utf8(diff_bytes)
        .map_err(|_| contract("Private docs Git diff is malformed."))?;
    if !diff.is_empty() && !diff.ends_with('\0') {
        return Err(contract("Private docs Git diff is incomplete."));
    }
    let items: Vec<&str> = if diff.is_empty() {
        Vec::new()
    } else {
        diff[..diff.len() - 1].split('\0').collect()
    };
    if items.len() % 2 != 0 {
        return Err(contract("Private docs Git diff is malformed."));
    }
    let changes: Vec<String> = items
        .chunks(2)
        .map(|pair| format!("{}\t{}", pair[0], pair[1]))
        .collect();
    let template = std::fs::read(format!(
        "{}/templates/bridge/notify-action-worker.yml",
        inputs.worker_root
    ))
    .map_err(|_| contract("Private docs bridge template is unavailable."))?;
    let bridge_sha = git_blob_sha(&template)?;
    let source_caller = std::fs::read_to_string(format!(
        "{}/templates/bridge/private-source-ci.yml",
        inputs.worker_root
    ))
    .map_err(|_| contract("Private docs caller template is unavailable."))?;
    let source_caller_sha = caller_blob_sha(&source_caller)?;
    if inputs.is_native_ci
        && (is_ref_check
            || git_text(inputs.target_root, &["rev-parse", "HEAD^{tree}"])?
                != git_text(
                    inputs.target_root,
                    &["rev-parse", &format!("{}^{{tree}}", inputs.head)],
                )?)
    {
        return Err(contract(
            "Native docs CI requires the exact integrated candidate tree.",
        ));
    }
    let main_caller = std::fs::read_to_string(format!(
        "{}/templates/bridge/private-ref-ci.yml",
        inputs.worker_root
    ))
    .map_err(|_| contract("Private docs caller template is unavailable."))?;
    let approved_main_caller_shas = vec![git_blob_sha(main_caller.as_bytes())?];
    let base_entries = read_tree(inputs.base)?;
    let head_entries = read_tree(inputs.head)?;
    let mut approved_native_caller_shas: Vec<String> = if is_ref_check {
        vec![source_caller_sha.clone()]
    } else {
        Vec::new()
    };
    let policy_text = std::fs::read_to_string(format!(
        "{}/policies/security.json",
        inputs.worker_root
    ))
    .map_err(|_| contract("Private docs security policy is unavailable."))?;
    let policy: Value = serde_json::from_str(&policy_text)
        .map_err(|_| contract("Private docs security policy is invalid."))?;
    let approved_workflows = policy
        .get("approved_workflows")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let is_approved = |path: &str, digest: &str| {
        approved_workflows.iter().any(|item| {
            item.get("path").and_then(Value::as_str) == Some(path)
                && item.get("sha256").and_then(Value::as_str) == Some(digest)
        })
    };
    let mut approved_bridge_blob_shas: Vec<String> = Vec::new();
    for sha in [inputs.base, inputs.head] {
        let entries = if sha == inputs.base {
            &base_entries
        } else {
            &head_entries
        };
        if let Some(caller) = entries.iter().find(|entry| entry.path == NATIVE_CALLER_PATH) {
            let contents = git(inputs.target_root, &["show", &format!("{sha}:{NATIVE_CALLER_PATH}")])?;
            if is_approved(NATIVE_CALLER_PATH, &sha256_hex(&contents)) {
                approved_native_caller_shas.push(caller.sha.clone());
            }
        }
        if let Some(bridge) = entries.iter().find(|entry| entry.path == BRIDGE_PATH) {
            let contents = git(inputs.target_root, &["show", &format!("{sha}:{BRIDGE_PATH}")])?;
            if is_approved(BRIDGE_PATH, &sha256_hex(&contents))
                && !approved_bridge_blob_shas.contains(&bridge.sha)
            {
                approved_bridge_blob_shas.push(bridge.sha.clone());
            }
        }
    }
    verify_private_docs_trees(
        &base_entries,
        &head_entries,
        &changes,
        &bridge_sha,
        is_ref_check,
        if inputs.is_native_ci {
            &source_caller_sha
        } else {
            ""
        },
        &approved_native_caller_shas,
        &approved_main_caller_shas,
        &approved_bridge_blob_shas,
    )?;
    let mut documents = PRIVATE_REQUIRED_FILES.to_vec();
    for path in PRIVATE_OPTIONAL_DOCS {
        if head_entries.iter().any(|entry| entry.path == path) {
            documents.push(path);
        }
    }
    let shared_claude = std::fs::read(format!("{}/CLAUDE.md", inputs.worker_root))
        .map_err(|_| contract("Shared CLAUDE guide is unavailable."))?;
    for file in documents {
        let contents = git(inputs.target_root, &["show", &format!("{}:{file}", inputs.head)])?;
        verify_private_doc_content(file, &contents, &shared_claude)?;
    }
    println!("Private docs-only baseline verified; no product code or tests exist.");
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
    fn private_project_policy_is_a_regular_document_not_an_arbitrary_docs_exception() {
        let bridge = "b".repeat(40);
        let mut base = tree();
        base.push(entry(BRIDGE_PATH, &bridge));
        let mut head = base.clone();
        head.push(entry(PRIVATE_PROJECT_POLICY_PATH, &"c".repeat(40)));
        let verify = |base: &[GitEntry], head: &[GitEntry], change: &str| {
            verify_private_docs_trees(base, head, &[change.to_string()], &bridge, false, "", &[], &[], &[])
        };
        assert!(verify(&base, &head, "A\tdocs/PROJECT_POLICY.md").is_ok());
        assert!(verify(&head, &head, "M\tdocs/PROJECT_POLICY.md").is_ok());
        assert!(verify(&head, &base, "D\tdocs/PROJECT_POLICY.md").is_err());
        for mode in ["100755", "120000", "160000"] {
            let mut unsafe_head = head.clone();
            unsafe_head.last_mut().unwrap().mode = mode.to_string();
            assert!(verify(&base, &unsafe_head, "A\tdocs/PROJECT_POLICY.md").is_err());
        }
        for path in ["docs/other.md", "docs/PROJECT_POLICY.md.sh", "src/main.ts"] {
            let mut unsafe_head = head.clone();
            unsafe_head.last_mut().unwrap().path = path.to_string();
            assert!(verify(&base, &unsafe_head, &format!("A\t{path}")).is_err());
        }
    }

    #[test]
    fn private_baseline_metadata_allows_documents_but_pins_attributes() {
        assert_eq!(git_blob_sha(b"* text=auto eol=lf\n*.bat text eol=crlf\n*.cmd text eol=crlf\n").unwrap(), PRIVATE_ATTRIBUTES_BLOB_SHA);
        let bridge = "b".repeat(40);
        let mut base = tree();
        base.push(entry(BRIDGE_PATH, &bridge));
        base.push(entry(".gitattributes", PRIVATE_ATTRIBUTES_BLOB_SHA));
        let mut head = base.clone();
        for path in PRIVATE_OPTIONAL_DOCS {
            head.push(entry(path, &"c".repeat(40)));
        }
        let changes: Vec<String> = PRIVATE_OPTIONAL_DOCS.iter().map(|path| format!("A\t{path}")).collect();
        let verify = |base: &[GitEntry], head: &[GitEntry], changes: &[String]| {
            verify_private_docs_trees(base, head, changes, &bridge, false, "", &[], &[], &[])
        };
        assert!(verify(&base, &head, &changes).is_ok());
        let mut unsafe_head = head.clone();
        unsafe_head.iter_mut().find(|entry| entry.path == ".gitattributes").unwrap().sha = "d".repeat(40);
        assert!(verify(&base, &unsafe_head, &changes).is_err());
        assert!(verify(&base, &head, &["M\t.gitattributes".to_string()]).is_err());
        for path in PRIVATE_OPTIONAL_DOCS {
            let mut unsafe_head = head.clone();
            unsafe_head.iter_mut().find(|entry| entry.path == path).unwrap().kind = "commit".to_string();
            assert!(verify(&base, &unsafe_head, &changes).is_err());
        }
    }

    #[test]
    fn private_doc_content_accepts_the_shared_claude_pointer_without_relaxing_other_files() {
        let shared = include_bytes!("../../CLAUDE.md");
        assert!(verify_private_doc_content("CLAUDE.md", shared, shared).is_ok());
        assert!(verify_private_doc_content("CLAUDE.md", b"arbitrary pointer\n", shared).is_err());
        assert!(verify_private_doc_content("README.md", shared, shared).is_err());
        assert!(verify_private_doc_content(".github/PULL_REQUEST_TEMPLATE.md", b"## Changes\n", shared).is_ok());
        assert!(verify_private_doc_content(PRIVATE_PROJECT_POLICY_PATH, b"# Policy\n", shared).is_ok());
        for contents in [b"".as_slice(), b"# Missing newline", b"# NUL\0\n", b"\xff\n"] {
            assert!(verify_private_doc_content(PRIVATE_PROJECT_POLICY_PATH, contents, shared).is_err());
        }
        assert!(verify_private_doc_content(PRIVATE_PROJECT_POLICY_PATH, &vec![b'a'; 65537], shared).is_err());
    }

    #[test]
    fn private_docs_bridge_and_callers_follow_approved_shas() {
        let old_bridge = "b".repeat(40);
        let trusted_bridge = "c".repeat(40);
        let base = vec![
            entry("README.md", &"a".repeat(40)),
            entry("CHANGELOG.md", &"a".repeat(40)),
            entry(BRIDGE_PATH, &old_bridge),
        ];
        let head = vec![
            entry("LICENSE", &"a".repeat(40)),
            entry("README.md", &"a".repeat(40)),
            entry("AGENTS.md", &"a".repeat(40)),
            entry("CLAUDE.md", &"a".repeat(40)),
            entry("CHANGELOG.md", &"a".repeat(40)),
            entry(BRIDGE_PATH, &trusted_bridge),
        ];
        let bridge_change = [format!("M\t{BRIDGE_PATH}")];
        // The previous bridge blob is only a valid baseline while it is approved.
        assert!(verify_private_docs_trees(
            &base,
            &head,
            &bridge_change,
            &trusted_bridge,
            false,
            "",
            &[],
            &[],
            std::slice::from_ref(&old_bridge),
        )
        .is_ok());
        assert!(verify_private_docs_trees(
            &base,
            &head,
            &bridge_change,
            &trusted_bridge,
            false,
            "",
            &[],
            &[],
            &[],
        )
        .is_err());

        // A changed native caller must be the trusted template blob.
        let trusted_caller = "d".repeat(40);
        let old_caller = "e".repeat(40);
        let mut base_with_caller = base.clone();
        base_with_caller.push(entry(NATIVE_CALLER_PATH, &old_caller));
        let mut head_with_caller = head.clone();
        head_with_caller.push(entry(NATIVE_CALLER_PATH, &trusted_caller));
        let caller_changes = [
            format!("M\t{BRIDGE_PATH}"),
            format!("M\t{NATIVE_CALLER_PATH}"),
        ];
        let caller_result = verify_private_docs_trees(
            &base_with_caller,
            &head_with_caller,
            &caller_changes,
            &trusted_bridge,
            false,
            &trusted_caller,
            std::slice::from_ref(&old_caller),
            &[],
            std::slice::from_ref(&old_bridge),
        );
        assert!(caller_result.is_ok(), "{:?}", caller_result);
        assert!(verify_private_docs_trees(
            &base_with_caller,
            &head_with_caller,
            &caller_changes,
            &trusted_bridge,
            false,
            &trusted_caller,
            &[],
            &[],
            std::slice::from_ref(&old_bridge),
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
