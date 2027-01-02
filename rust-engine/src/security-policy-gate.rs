//! Pure Rust implementation of the central security gate.
//!
//! Production workflows call this scanner through the `validate-security`
//! command.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NamedPattern {
    pub name: String,
    pub pattern: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretAllowance {
    pub path: String,
    pub pattern: String,
    pub reason: String,
}

/// A reviewed exact source-line digest, scoped to one path and privacy rule. It never suppresses secret-pattern findings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrivacyAllowance {
    pub rule: String,
    pub path: String,
    pub context_sha256: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovedWorkflow {
    pub path: String,
    pub sha256: String,
}

/// A first-party reusable workflow that is intentionally called through a
/// moving governance ref (the central main). Third-party actions never qualify.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedUnpinnedWorkflow {
    pub repository: String,
    pub reference: String,
}

#[derive(Debug, Clone)]
pub struct SecurityPolicy {
    pub path_allow: Vec<String>,
    pub forbidden_path: Vec<String>,
    pub secret_patterns: Vec<NamedPattern>,
    pub privacy_patterns: Vec<NamedPattern>,
    pub secret_allowlist: Vec<SecretAllowance>,
    pub privacy_allowlist: Vec<PrivacyAllowance>,
    pub workflow_forbidden: Vec<NamedPattern>,
    pub approved_workflows: Vec<ApprovedWorkflow>,
    pub trusted_unpinned_workflows: Vec<TrustedUnpinnedWorkflow>,
    pub require_pinned_actions: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct SecurityViolation {
    pub rule: String,
    pub path: String,
    pub line: Option<usize>,
}

#[derive(Debug)]
struct SourceImportBaseline {
    bootstrap_sha: String,
    source_sha: String,
    source_repository: String,
}

fn string_array(value: Option<&Value>, label: &str) -> Result<Vec<String>, String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err(format!("::error::Invalid security policy field: {label}."));
    };
    items
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("::error::Invalid security policy field: {label}."))
        })
        .collect()
}

fn named_patterns(value: Option<&Value>, label: &str) -> Result<Vec<NamedPattern>, String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err(format!("::error::Invalid security policy field: {label}."));
    };
    items
        .iter()
        .map(|item| {
            let fields = item
                .as_object()
                .ok_or_else(|| format!("::error::Invalid security policy entry: {label}."))?;
            let name = fields.get("name").and_then(Value::as_str).ok_or_else(|| {
                format!("::error::Invalid security policy entry: {label}.")
            })?;
            let pattern = fields.get("pattern").and_then(Value::as_str).ok_or_else(|| {
                format!("::error::Invalid security policy entry: {label}.")
            })?;
            Ok(NamedPattern {
                name: name.to_string(),
                pattern: pattern.to_string(),
            })
        })
        .collect()
}

const HEX64: &str = "^[0-9a-f]{64}$";

pub fn load_policy(path: &Path) -> Result<SecurityPolicy, String> {
    let raw = fs::read_to_string(path)
        .map_err(|_| "::error::Invalid security policy.".to_string())?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|_| "::error::Invalid security policy.".to_string())?;
    if value.get("schema_version").and_then(Value::as_i64) != Some(3)
        || !value
            .get("require_pinned_actions")
            .and_then(Value::as_bool)
            .is_some()
    {
        return Err("::error::Invalid security policy.".to_string());
    }
    let privacy = named_patterns(value.get("privacy_patterns"), "privacy_patterns")?;
    if privacy.is_empty() {
        return Err("::error::Privacy gate requires non-empty privacy_patterns.".to_string());
    }
    let secret = named_patterns(value.get("secret_patterns"), "secret_patterns")?;
    let allowlist_hex = Regex::new(HEX64).expect("hex regex");

    let mut secret_allowlist = Vec::new();
    if let Some(items) = value.get("secret_allowlist") {
        let items = items
            .as_array()
            .ok_or("::error::Invalid security policy field: secret_allowlist.".to_string())?;
        for item in items {
            let fields = item.as_object().ok_or(
                "::error::Invalid security policy entry: secret_allowlist.".to_string(),
            )?;
            let path = fields.get("path").and_then(Value::as_str).unwrap_or("");
            let pattern = fields.get("pattern").and_then(Value::as_str).unwrap_or("");
            let reason = fields.get("reason").and_then(Value::as_str).unwrap_or("");
            if path.is_empty() || pattern.is_empty() || reason.trim().is_empty() {
                return Err("::error::Invalid security policy entry: secret_allowlist.".to_string());
            }
            secret_allowlist.push(SecretAllowance {
                path: path.to_string(),
                pattern: pattern.to_string(),
                reason: reason.to_string(),
            });
        }
    }

    let mut privacy_allowlist = Vec::new();
    if let Some(items) = value.get("privacy_allowlist") {
        for item in items.as_array().ok_or("Invalid privacy_allowlist.")? {
            let field = |name| item.get(name).and_then(Value::as_str).unwrap_or("");
            let rule = field("rule");
            let path = field("path");
            let context_sha256 = field("context_sha256");
            let reason = field("reason");
            if !privacy.iter().any(|pattern| pattern.name == rule)
                || path.is_empty() || path.starts_with('/') || path.contains('\\')
                || path.split('/').any(|part| part.is_empty() || part == "." || part == ".." || part.contains(':'))
                || !allowlist_hex.is_match(context_sha256) || reason.trim().is_empty()
            {
                return Err("Invalid exact privacy allowance.".to_string());
            }
            privacy_allowlist.push(PrivacyAllowance {
                rule: format!("privacy-{rule}"), path: path.to_string(),
                context_sha256: context_sha256.to_string(), reason: reason.to_string(),
            });
        }
    }

    let mut approved_workflows = Vec::new();
    if let Some(items) = value.get("approved_workflows") {
        let items = items
            .as_array()
            .ok_or("::error::Invalid security policy field: approved_workflows.".to_string())?;
        for item in items {
            let fields = item.as_object().ok_or(
                "::error::Invalid security policy entry: approved_workflows.".to_string(),
            )?;
            let path = fields.get("path").and_then(Value::as_str).unwrap_or("");
            let sha = fields.get("sha256").and_then(Value::as_str).unwrap_or("");
            if !path.starts_with(".github/workflows/")
                || !(path.ends_with(".yml") || path.ends_with(".yaml"))
                || !allowlist_hex.is_match(sha)
            {
                return Err("::error::Invalid security policy entry: approved_workflows.".to_string());
            }
            approved_workflows.push(ApprovedWorkflow {
                path: path.to_string(),
                sha256: sha.to_string(),
            });
        }
    }

    let mut trusted_unpinned_workflows = Vec::new();
    if let Some(items) = value.get("trusted_unpinned_workflows") {
        let items = items.as_array().ok_or(
            "::error::Invalid security policy field: trusted_unpinned_workflows.".to_string(),
        )?;
        let repository_pattern = Regex::new(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
            .expect("repository regex");
        let reference_pattern = Regex::new(r"^[A-Za-z0-9._/-]+$").expect("reference regex");
        for item in items {
            let fields = item.as_object().ok_or(
                "::error::Invalid security policy entry: trusted_unpinned_workflows.".to_string(),
            )?;
            let repository = fields.get("repository").and_then(Value::as_str).unwrap_or("");
            let reference = fields.get("ref").and_then(Value::as_str).unwrap_or("");
            if !repository_pattern.is_match(repository)
                || !reference_pattern.is_match(reference)
                || reference.contains("..")
                || reference.ends_with('/')
            {
                return Err(
                    "::error::Invalid security policy entry: trusted_unpinned_workflows.".to_string(),
                );
            }
            trusted_unpinned_workflows.push(TrustedUnpinnedWorkflow {
                repository: repository.to_string(),
                reference: reference.to_string(),
            });
        }
    }

    Ok(SecurityPolicy {
        path_allow: string_array(value.get("path_allow_patterns"), "path_allow_patterns")?,
        forbidden_path: string_array(
            value.get("forbidden_path_patterns"),
            "forbidden_path_patterns",
        )?,
        secret_patterns: secret,
        privacy_patterns: privacy,
        secret_allowlist,
        privacy_allowlist,
        workflow_forbidden: named_patterns(
            value.get("workflow_forbidden_patterns"),
            "workflow_forbidden_patterns",
        )?,
        approved_workflows,
        trusted_unpinned_workflows,
        require_pinned_actions: value
            .get("require_pinned_actions")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

fn compile(pattern: &str, is_multiline: bool) -> Result<Regex, String> {
    let source = if is_multiline {
        format!("(?m){pattern}")
    } else {
        pattern.to_string()
    };
    Regex::new(&source).map_err(|_| "::error::Invalid regular expression in security policy.".to_string())
}

pub fn workflow_content_hash(content: &str) -> String {
    let normalized = content.replace("\r\n", "\n");
    let digest = Sha256::digest(normalized.as_bytes());
    format!("{digest:x}")
}

fn is_workflow_path(path: &str) -> bool {
    if !path.starts_with(".github/") {
        return false;
    }
    let rest = &path[8..];
    if let Some(name) = rest.strip_prefix("workflows/") {
        return name.ends_with(".yml") || name.ends_with(".yaml");
    }
    if let Some(name) = rest.strip_prefix("actions/") {
        return name.split('/').count() >= 2 && name.ends_with("action.yml")
            || name.ends_with("action.yaml");
    }
    false
}

/// A first-party reusable workflow may follow a moving governance ref only when
/// the policy names its exact repository and ref. Everything else stays pinned.
fn is_trusted_unpinned(
    value: &str,
    reference: &str,
    trusted: &[TrustedUnpinnedWorkflow],
) -> bool {
    let Some((located, _)) = value.rsplit_once('@') else {
        return false;
    };
    let mut parts = located.split('/');
    let (Some(owner), Some(repository)) = (parts.next(), parts.next()) else {
        return false;
    };
    let path: Vec<&str> = parts.collect();
    if path.len() < 2 || path[0] != ".github" {
        return false;
    }
    let repository = format!("{owner}/{repository}");
    trusted
        .iter()
        .any(|item| item.repository == repository && item.reference == reference)
}

fn scan_pinned_actions(
    path: &str,
    content: &str,
    trusted: &[TrustedUnpinnedWorkflow],
) -> Vec<SecurityViolation> {
    let mut violations = Vec::new();
    let line_pattern = Regex::new(r"^\s*(?:-\s*)?uses:\s*([^\s#]+)(?:\s+#.*)?$").expect("line regex");
    let sha_pattern = Regex::new(r"(?i)^[0-9a-f]{40}$").expect("sha regex");
    for (index, line) in content.lines().enumerate() {
        let Some(captures) = line_pattern.captures(line) else {
            continue;
        };
        let value = captures.get(1).map(|m| m.as_str()).unwrap_or("");
        if value.is_empty() || value.starts_with("./") || value.starts_with("docker://") {
            continue;
        }
        let reference = value.rsplit_once('@').map(|(_, ref_)| ref_).unwrap_or("");
        if !sha_pattern.is_match(reference) && !is_trusted_unpinned(value, reference, trusted) {
            violations.push(SecurityViolation {
                rule: "unpinned-action".to_string(),
                path: path.to_string(),
                line: Some(index + 1),
            });
        }
    }
    violations
}

fn is_allowed_match(path: &str, text: &str, allowances: &[(Regex, Regex)]) -> bool {
    allowances.iter().any(|(path_regex, pattern_regex)| {
        if !path_regex.is_match(path) {
            return false;
        }
        pattern_regex
            .find(text)
            .map(|found| found.start() == 0 && found.end() == text.len())
            .unwrap_or(false)
    })
}

fn git_text(root: &Path, args: &[&str], path: Option<&str>) -> Result<String, String> {
    let mut command = Command::new("git");
    command.args(args).current_dir(root);
    if let Some(path) = path {
        command.env("PATH", path);
    }
    let output = command.output().map_err(|_| "git command failed.".to_string())?;
    if !output.status.success() {
        return Err("git command failed.".to_string());
    }
    String::from_utf8(output.stdout).map_err(|_| "git output is not UTF-8.".to_string())
}

fn source_import_baselines(policy_path: &Path) -> Result<Vec<SourceImportBaseline>, String> {
    let path = policy_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("source-import-baselines.json");
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("::error::Source import baseline policy is unavailable.".to_string()),
    };
    let value: Value = serde_json::from_str(&raw)
        .map_err(|_| "::error::Source import baseline policy is invalid.".to_string())?;
    if value.get("schema_version").and_then(Value::as_i64) != Some(1) {
        return Err("::error::Source import baseline policy is invalid.".to_string());
    }
    let entries = value
        .get("baselines")
        .and_then(Value::as_array)
        .ok_or("::error::Source import baseline policy is invalid.".to_string())?;
    let sha = Regex::new(r"^[0-9a-f]{40}$").expect("sha regex");
    let repository = Regex::new(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
        .expect("repository regex");
    let mut seen = BTreeSet::new();
    entries
        .iter()
        .map(|entry| {
            let fields = entry.as_object().ok_or(
                "::error::Source import baseline policy contains an invalid record.".to_string(),
            )?;
            let bootstrap_sha = fields
                .get("bootstrap_sha")
                .and_then(Value::as_str)
                .unwrap_or("");
            let source_sha = fields
                .get("source_sha")
                .and_then(Value::as_str)
                .unwrap_or("");
            let source_repository = fields
                .get("source_repository")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !sha.is_match(bootstrap_sha)
                || !sha.is_match(source_sha)
                || !repository.is_match(source_repository)
                || !seen.insert(bootstrap_sha.to_string())
            {
                return Err(
                    "::error::Source import baseline policy contains an invalid record.".to_string(),
                );
            }
            Ok(SourceImportBaseline {
                bootstrap_sha: bootstrap_sha.to_string(),
                source_sha: source_sha.to_string(),
                source_repository: source_repository.to_string(),
            })
        })
        .collect()
}

fn ensure_source_commit(root: &Path, baseline: &SourceImportBaseline) -> Result<(), String> {
    let object_type = || {
        Command::new("git")
            .args(["cat-file", "-t", &baseline.source_sha])
            .current_dir(root)
            .output()
    };
    let mut found = object_type()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .is_some_and(|output| output.trim() == "commit");
    if !found {
        let global_config = if cfg!(windows) { "NUL" } else { "/dev/null" };
        let source_url = format!("https://github.com/{}.git", baseline.source_repository);
        let fetched = Command::new("git")
            .args([
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-recurse-submodules",
                "--filter=blob:none",
                "--depth=1",
                &source_url,
                &baseline.source_sha,
            ])
            .current_dir(root)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", global_config)
            .output()
            .map_err(|_| "::error::Pinned source import baseline is unavailable.".to_string())?;
        if !fetched.status.success() {
            return Err("::error::Pinned source import baseline is unavailable.".to_string());
        }
        found = object_type()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .is_some_and(|output| output.trim() == "commit");
    }
    if !found {
        return Err("::error::Pinned source import baseline is not a Git commit.".to_string());
    }
    Ok(())
}

fn resolve_comparison_base(root: &Path, base: &str, policy_path: &Path) -> Result<String, String> {
    let baseline = source_import_baselines(policy_path)?
        .into_iter()
        .find(|item| item.bootstrap_sha == base);
    let Some(baseline) = baseline else {
        return Ok(base.to_string());
    };
    ensure_source_commit(root, &baseline)?;
    Ok(baseline.source_sha)
}

fn scan_added_lines(
    diff: &str,
    secret: &[(String, Regex)],
    privacy: &[(String, Regex)],
    allowances: &[(Regex, Regex)],
    privacy_allowances: &[PrivacyAllowance],
) -> Vec<SecurityViolation> {
    let mut violations = Vec::new();
    let mut path = String::new();
    let mut line_number = 0usize;
    let hunk = Regex::new(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@").expect("hunk regex");
    for line in diff.lines() {
        if let Some(name) = line.strip_prefix("+++ b/") {
            path = name.to_string();
            continue;
        }
        if let Some(captures) = hunk.captures(line) {
            line_number = captures[1].parse().unwrap_or(0);
            continue;
        }
        if let Some(added) = line.strip_prefix('+') {
            for (name, regex) in secret {
                for found in regex.find_iter(added) {
                    if !is_allowed_match(&path, found.as_str(), allowances) {
                        violations.push(SecurityViolation {
                            rule: name.clone(),
                            path: if path.is_empty() {
                                "unknown".to_string()
                            } else {
                                path.clone()
                            },
                            line: Some(line_number),
                        });
                    }
                }
            }
            for (name, regex) in privacy {
                for _ in regex.find_iter(added) {
                    if privacy_allowances.iter().any(|entry| entry.rule == *name && entry.path == path && entry.context_sha256 == format!("{:x}", Sha256::digest(added.as_bytes()))) {
                        continue;
                    }
                    violations.push(SecurityViolation {
                        rule: name.clone(),
                        path: if path.is_empty() {
                            "unknown".to_string()
                        } else {
                            path.clone()
                        },
                        line: Some(line_number),
                    });
                }
            }
            line_number += 1;
            continue;
        }
        if !line.starts_with('-') {
            line_number += 1;
        }
    }
    violations
}

/// Scans changed paths and added lines against the central security policy.
pub fn collect_security_violations(
    root: &Path,
    base: &str,
    head: &str,
    policy_path: &Path,
    shared_paths: Option<&[String]>,
) -> Result<Vec<SecurityViolation>, String> {
    let sha = Regex::new(r"(?i)^[0-9a-f]{40}$").expect("sha regex");
    if !sha.is_match(base) || !sha.is_match(head) {
        return Err("::error::Security scan requires full base and head commit SHAs.".to_string());
    }
    let policy = load_policy(policy_path)?;
    let comparison_base = resolve_comparison_base(root, base, policy_path)?;
    let allow: Vec<Regex> = policy
        .path_allow
        .iter()
        .map(|pattern| compile(pattern, false))
        .collect::<Result<_, _>>()?;
    let forbidden: Vec<Regex> = policy
        .forbidden_path
        .iter()
        .map(|pattern| compile(pattern, false))
        .collect::<Result<_, _>>()?;
    let secret: Vec<(String, Regex)> = policy
        .secret_patterns
        .iter()
        .map(|item| Ok((item.name.clone(), compile(&item.pattern, false)?)))
        .collect::<Result<_, String>>()?;
    let privacy: Vec<(String, Regex)> = policy
        .privacy_patterns
        .iter()
        .map(|item| Ok((format!("privacy-{}", item.name), compile(&item.pattern, false)?)))
        .collect::<Result<_, String>>()?;
    let allowances: Vec<(Regex, Regex)> = policy
        .secret_allowlist
        .iter()
        .map(|item| Ok((compile(&item.path, false)?, compile(&item.pattern, false)?)))
        .collect::<Result<_, String>>()?;
    let workflow_patterns: Vec<(String, Regex)> = policy
        .workflow_forbidden
        .iter()
        .map(|item| Ok((item.name.clone(), compile(&item.pattern, true)?)))
        .collect::<Result<_, String>>()?;

    let changed: Vec<String> = match (shared_paths, comparison_base.as_str() == base) {
        (Some(paths), true) => paths.to_vec(),
        _ => git_text(
            root,
            &["diff", "--name-only", "--diff-filter=ACMR", &comparison_base, head, "--"],
            None,
        )?
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect(),
    };

    let mut violations = Vec::new();
    for path in &changed {
        let allowed_path = allow.iter().any(|regex| regex.is_match(path));
        if !allowed_path && forbidden.iter().any(|regex| regex.is_match(path)) {
            violations.push(SecurityViolation {
                rule: "sensitive-path".to_string(),
                path: path.clone(),
                line: None,
            });
        }
        if is_workflow_path(path) {
            let content = git_text(root, &["show", &format!("{head}:{path}")], None)?;
            let hash = workflow_content_hash(&content);
            let is_approved = policy
                .approved_workflows
                .iter()
                .any(|item| item.path == *path && item.sha256 == hash);
            if !is_approved {
                for (name, regex) in &workflow_patterns {
                    if regex.is_match(&content) {
                        violations.push(SecurityViolation {
                            rule: name.clone(),
                            path: path.clone(),
                            line: None,
                        });
                    }
                }
            }
            if policy.require_pinned_actions {
                violations.extend(scan_pinned_actions(
                    path,
                    &content,
                    &policy.trusted_unpinned_workflows,
                ));
            }
        }
    }

    let diff = git_text(
        root,
        &["diff", "--unified=0", "--no-color", "--no-ext-diff", &comparison_base, head, "--"],
        None,
    )?;
    violations.extend(scan_added_lines(&diff, &secret, &privacy, &allowances, &policy.privacy_allowlist));

    let mut unique: BTreeSet<SecurityViolation> = BTreeSet::new();
    for violation in violations {
        unique.insert(violation);
    }
    Ok(unique.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_asset_allowance_does_not_cover_other_paths_matches_or_secrets() {
        let path = "apps/web/ui.lock.json";
        let asset = ["running-whale", "2x-06738fa29b2f.png"].join("@");
        let allowance = PrivacyAllowance { rule: "privacy-email-address".to_string(), path: path.to_string(), context_sha256: format!("{:x}", Sha256::digest(asset.as_bytes())), reason: "Verified upstream image filename".to_string() };
        let privacy = vec![("privacy-email-address".to_string(), Regex::new(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b").unwrap())];
        let diff = |path: &str, value: &str| format!("+++ b/{path}\n@@ -0,0 +1 @@\n+{value}\n");
        assert_eq!(scan_added_lines(&diff(path, &asset), &[], &privacy, &[], &[]).len(), 1);
        assert!(scan_added_lines(&diff(path, &asset), &[], &privacy, &[], &[allowance.clone()]).is_empty());
        let email = ["actual", "example.invalid"].join("@");
        let other = ["other", "2x-new.png"].join("@");
        for (other_path, value) in [("other/ui.lock.json", asset.as_str()), (path, email.as_str()), (path, other.as_str())] {
            assert_eq!(scan_added_lines(&diff(other_path, value), &[], &privacy, &[], &[allowance.clone()]).len(), 1);
        }
        let combined = format!("{asset} {email}");
        assert_eq!(scan_added_lines(&diff(path, &combined), &[], &privacy, &[], &[allowance.clone()]).len(), 2);
        assert_eq!(scan_added_lines(&diff(path, &format!(" {asset}")), &[], &privacy, &[], &[allowance.clone()]).len(), 1);
        let secret = vec![("test-secret".to_string(), Regex::new(&regex::escape(&asset)).unwrap())];
        let findings = scan_added_lines(&diff(path, &asset), &secret, &privacy, &[], &[allowance]);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].rule, "test-secret");
    }

    #[test]
    fn privacy_allowance_policy_rejects_unknown_rules_and_inexact_identity() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");
        let baseline: Value = serde_json::from_str(&fs::read_to_string(source).unwrap()).unwrap();
        let file = std::env::temp_dir().join(format!("aw-privacy-policy-{}.json", std::process::id()));
        let write = |value: &Value| fs::write(&file, serde_json::to_vec(value).unwrap()).unwrap();
        let valid = serde_json::json!({ "rule": "email-address", "path": "apps/web/ui.lock.json", "context_sha256": "a".repeat(64), "reason": "Reviewed exact public asset context" });
        let mut candidate = baseline.clone();
        candidate["privacy_allowlist"] = serde_json::json!([valid.clone()]);
        write(&candidate);
        assert_eq!(load_policy(&file).unwrap().privacy_allowlist.len(), 1);
        for (field, value) in [("rule", "not-a-rule"), ("path", "../outside"), ("context_sha256", "*"), ("reason", "")] {
            let mut invalid = candidate.clone();
            invalid["privacy_allowlist"][0][field] = Value::String(value.to_string());
            write(&invalid);
            assert!(load_policy(&file).is_err());
        }
        let mut previous = baseline;
        previous.as_object_mut().unwrap().remove("privacy_allowlist");
        write(&previous);
        assert!(load_policy(&file).unwrap().privacy_allowlist.is_empty());
        fs::remove_file(file).unwrap();
    }

    fn trusted() -> Vec<TrustedUnpinnedWorkflow> {
        vec![TrustedUnpinnedWorkflow {
            repository: "fongap-labs/action-worker".to_string(),
            reference: "main".to_string(),
        }]
    }

    #[test]
    fn central_reusable_workflows_may_follow_the_governance_ref() {
        let pinned = "a".repeat(40);
        let content = format!(
            "jobs:\n  a:\n    uses: fongap-labs/action-worker/.github/workflows/private-source-ci.yml@main\n  b:\n    uses: actions/checkout@v4\n  c:\n    uses: fongap-labs/action-worker/.github/workflows/private-source-ci.yml@{pinned}\n  d:\n    uses: other/repo/.github/workflows/x.yml@main\n"
        );
        let violations = scan_pinned_actions(".github/workflows/x.yml", &content, &trusted());
        assert_eq!(violations.len(), 2);
        assert!(violations.iter().all(|violation| violation.rule == "unpinned-action"));
        assert_eq!(
            violations.iter().map(|violation| violation.line.unwrap()).collect::<Vec<_>>(),
            vec![5, 9]
        );
    }

    #[test]
    fn a_trusted_reference_never_covers_another_repository_or_ref() {
        let content = "    uses: fongap-labs/action-worker/.github/workflows/x.yml@next\n    uses: evil/action-worker/.github/workflows/x.yml@main\n    uses: fongap-labs/action-worker/README.md@main\n";
        assert_eq!(
            scan_pinned_actions(".github/workflows/x.yml", content, &trusted()).len(),
            3
        );
        assert_eq!(
            scan_pinned_actions(
                ".github/workflows/x.yml",
                "    uses: fongap-labs/action-worker/.github/workflows/x.yml@main\n",
                &trusted()
            )
            .len(),
            0
        );
        assert_eq!(
            scan_pinned_actions(
                ".github/workflows/x.yml",
                "    uses: fongap-labs/action-worker/.github/workflows/x.yml@main\n",
                &[]
            )
            .len(),
            1
        );
    }
}
