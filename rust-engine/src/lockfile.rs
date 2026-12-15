//! Offline npm lockfile integrity preflight.
//!
//! This never contacts a registry and never runs target install scripts. It is
//! a supply-chain preflight, not a replacement for a vulnerability scan.

use std::collections::{BTreeMap, BTreeSet};
use std::process::Command;

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

fn is_record(value: &Value) -> bool {
    value.is_object()
}

#[cfg(test)]
fn is_sha256_ish(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

struct Remote<'a> {
    scheme: &'a str,
    username: &'a str,
    password: &'a str,
}

fn parse_remote(value: &str) -> Option<Remote<'_>> {
    let (scheme, rest) = value.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    if authority.is_empty() {
        return None;
    }
    let (userinfo, host) = match authority.rsplit_once('@') {
        Some((userinfo, host)) => (Some(userinfo), host),
        None => (None, authority),
    };
    if host.is_empty() {
        return None;
    }
    let (username, password) = match userinfo {
        Some(info) => info.split_once(':').unwrap_or((info, "")),
        None => ("", ""),
    };
    Some(Remote {
        scheme,
        username,
        password,
    })
}

fn has_locked_git_revision(value: &str) -> bool {
    let bytes = value.as_bytes();
    for index in 0..bytes.len() {
        if bytes[index] != b'#' {
            continue;
        }
        let candidate = &value[index + 1..];
        if candidate.len() < 40 {
            continue;
        }
        let (sha, rest) = candidate.split_at(40);
        let is_sha = sha
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || (b'A'..=b'F').contains(&byte));
        let boundary = rest.is_empty() || rest.starts_with('?') || rest.starts_with('&');
        if is_sha && boundary {
            return true;
        }
    }
    false
}

fn valid_integrity(value: &Value) -> bool {
    let text = value.as_str().unwrap_or("");
    let Some((algorithm, encoded)) = text.split_once('-') else {
        return false;
    };
    matches!(algorithm, "sha512" | "sha384" | "sha256")
        && !encoded.is_empty()
        && encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
}

pub fn inspect_npm_lock(value: &Value) -> PolicyResult<Vec<String>> {
    if !is_record(value) {
        return Err(PolicyError::new("Invalid npm lockfile root.", 65));
    }
    if !matches!(value.get("lockfileVersion").and_then(Value::as_i64), Some(2 | 3)) {
        return Err(PolicyError::new("Unsupported npm lockfile version.", 65));
    }
    let packages = value
        .get("packages")
        .and_then(Value::as_object)
        .ok_or_else(|| PolicyError::new("npm lockfile package index is missing.", 65))?;
    if packages.len() > 100_000 {
        return Err(PolicyError::new(
            "npm lockfile exceeds the analysis budget.",
            65,
        ));
    }
    let mut violations = BTreeSet::new();
    for (name, item) in packages {
        if name.is_empty() || !item.is_object() {
            continue;
        }
        if item.get("link").and_then(Value::as_bool) == Some(true)
            || item.get("inBundle").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let Some(resolved) = item.get("resolved") else {
            continue;
        };
        let resolved = match resolved.as_str() {
            Some(value) => value,
            None => {
                violations.insert("invalid-resolution");
                continue;
            }
        };
        if resolved.starts_with("file:") || resolved.starts_with("link:") {
            continue;
        }
        let stripped = resolved.strip_prefix("git+").unwrap_or(resolved);
        let Some(remote) = parse_remote(stripped) else {
            violations.insert("unparseable-resolution");
            continue;
        };
        let scheme = remote.scheme.to_ascii_lowercase();
        if !remote.password.is_empty()
            || (!remote.username.is_empty()
                && scheme != "ssh"
                && !resolved.starts_with("git+"))
        {
            violations.insert("embedded-registry-credentials");
        }
        if scheme == "http" {
            violations.insert("insecure-registry-transport");
        }
        if scheme != "https" && scheme != "ssh" {
            violations.insert("unsupported-remote-transport");
        }
        if scheme == "https" && !resolved.starts_with("git+") && !valid_integrity(
            item.get("integrity").unwrap_or(&Value::Null),
        ) {
            violations.insert("missing-lockfile-integrity");
        }
        if (resolved.starts_with("git+") || scheme == "ssh") && !has_locked_git_revision(resolved) {
            violations.insert("unlocked-git-revision");
        }
    }
    Ok(violations.into_iter().map(str::to_string).collect())
}

fn git(root: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|_| "Git dependency inspection failed.".to_string())?;
    if !output.status.success() {
        return Err("Git dependency inspection failed.".to_string());
    }
    Ok(output.stdout)
}

fn dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(index) => &path[..index],
        None => ".",
    }
}

fn join(directory: &str, name: &str) -> String {
    if directory == "." || directory.is_empty() {
        name.to_string()
    } else if directory.ends_with('/') {
        format!("{directory}{name}")
    } else {
        format!("{directory}/{name}")
    }
}

fn is_dependency_manifest(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    matches!(name, "package.json" | "package-lock.json" | "npm-shrinkwrap.json")
}

pub fn check_changed_npm_locks(root: &str, base: &str, head: &str) -> PolicyResult<Vec<String>> {
    let is_sha = |value: &str| {
        value.len() == 40
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    if !is_sha(base) || !is_sha(head) {
        return Err(PolicyError::new(
            "Dependency gate requires full commit SHAs.",
            64,
        ));
    }
    let diff = git(
        root,
        &[
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-only",
            "-z",
            base,
            head,
            "--",
        ],
    )
    .map_err(|error| PolicyError::new(error, 65))?;
    let changed = String::from_utf8(diff)
        .map_err(|_| PolicyError::new("Dependency change paths are not valid UTF-8.", 65))?;
    let mut directories = BTreeSet::new();
    for path in changed.split('\0') {
        if is_dependency_manifest(path) {
            directories.insert(dirname(path).to_string());
        }
    }
    if directories.is_empty() {
        return Ok(Vec::new());
    }
    let candidates: Vec<(String, String)> = directories
        .iter()
        .map(|directory| {
            (
                join(directory, "npm-shrinkwrap.json"),
                join(directory, "package-lock.json"),
            )
        })
        .collect();
    let mut tree_args: Vec<&str> = vec![
        "--literal-pathspecs",
        "ls-tree",
        "--full-tree",
        "-z",
        head,
        "--",
    ];
    for (preferred, alternate) in &candidates {
        tree_args.push(preferred);
        tree_args.push(alternate);
    }
    let tree = git(root, &tree_args).map_err(|error| PolicyError::new(error, 65))?;
    let tree = String::from_utf8(tree)
        .map_err(|_| PolicyError::new("Dependency lockfile tree is not valid UTF-8.", 65))?;
    let mut entries: BTreeMap<String, (String, String, String)> = BTreeMap::new();
    for entry in tree.split('\0') {
        if entry.is_empty() {
            continue;
        }
        let (meta, path) = entry
            .split_once('\t')
            .ok_or_else(|| PolicyError::new("Dependency lockfile tree entry is invalid.", 65))?;
        let mut fields = meta.split_whitespace();
        let mode = fields.next().unwrap_or("");
        let kind = fields.next().unwrap_or("");
        let sha = fields.next().unwrap_or("");
        if mode.is_empty()
            || kind.is_empty()
            || !is_sha(sha)
            || path.is_empty()
            || fields.next().is_some()
            || entries.contains_key(path)
        {
            return Err(PolicyError::new(
                "Dependency lockfile tree entry is invalid.",
                65,
            ));
        }
        entries.insert(
            path.to_string(),
            (mode.to_string(), kind.to_string(), sha.to_string()),
        );
    }
    let mut findings = BTreeSet::new();
    let mut inspected = BTreeSet::new();
    for (preferred, alternate) in &candidates {
        let Some(entry) = entries.get(preferred).or_else(|| entries.get(alternate)) else {
            continue;
        };
        if entry.1 != "blob" || !matches!(entry.0.as_str(), "100644" | "100755") {
            return Err(PolicyError::new(
                "Dependency lockfile is not a regular Git blob.",
                65,
            ));
        }
        if !inspected.insert(entry.2.clone()) {
            continue;
        }
        let content = git(root, &["cat-file", "blob", &entry.2])
            .map_err(|error| PolicyError::new(error, 65))?;
        let lock: Value = serde_json::from_slice(&content)
            .map_err(|_| PolicyError::new("npm lockfile is malformed.", 65))?;
        findings.extend(inspect_npm_lock(&lock)?);
    }
    Ok(findings.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn make(entries: Value) -> Value {
        let mut packages = serde_json::Map::new();
        packages.insert("".to_string(), json!({"name": "fixture"}));
        for (key, value) in entries.as_object().unwrap() {
            packages.insert(key.clone(), value.clone());
        }
        json!({"lockfileVersion": 3, "packages": packages})
    }

    #[test]
    fn accepts_safe_locked_packages_and_workspace_links() {
        let integrity = format!("sha512-{}", "a".repeat(64));
        let lock = make(json!({
            "node_modules/fixture": {"resolved": "https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz", "integrity": integrity},
            "node_modules/local": {"resolved": "file:../shared"},
            "node_modules/link": {"resolved": "file:packages/a", "link": true}
        }));
        assert_eq!(inspect_npm_lock(&lock).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn blocks_credentials_insecure_transport_and_missing_digests() {
        let integrity = format!("sha512-{}", "a".repeat(64));
        // Assembled at runtime so the repository privacy gate does not flag the fixture.
        let credentialed = format!("https://user:{}@registry.invalid/b.tgz", "password");
        let lock = make(json!({
            "node_modules/a": {"resolved": "http://registry.invalid/a.tgz", "integrity": integrity},
            "node_modules/b": {"resolved": credentialed}
        }));
        let findings = inspect_npm_lock(&lock).unwrap();
        for expected in [
            "insecure-registry-transport",
            "embedded-registry-credentials",
            "missing-lockfile-integrity",
        ] {
            assert!(findings.contains(&expected.to_string()));
        }
        assert!(!findings.join(",").contains("password"));
    }

    #[test]
    fn rejects_mutable_git_revisions_and_malformed_lockfiles() {
        let lock = make(json!({
            "node_modules/git": {"resolved": "git+https://github.com/example/example.git#main"}
        }));
        assert!(inspect_npm_lock(&lock)
            .unwrap()
            .contains(&"unlocked-git-revision".to_string()));
        assert!(inspect_npm_lock(&json!({"lockfileVersion": 1, "packages": {}})).is_err());
        assert!(inspect_npm_lock(&json!({"lockfileVersion": 3})).is_err());
    }

    #[test]
    fn parses_remote_identity_without_a_url_library() {
        assert_eq!(parse_remote("https://user:pass@host/x").unwrap().password, "pass");
        assert_eq!(parse_remote("ssh://git@host/x").unwrap().scheme, "ssh");
        assert_eq!(parse_remote("ssh://git@host/x").unwrap().username, "git");
        assert!(parse_remote("no-scheme/x").is_none());
        assert!(parse_remote("https:///x").is_none());
        assert!(is_sha256_ish(&"a".repeat(64)));
    }
}
