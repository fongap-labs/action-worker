use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::Command;

use crate::security_gate::collect_security_violations;

const ZERO_SHA: &str = "0000000000000000000000000000000000000000";
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_NEW_COMMITS: usize = 1_000;
const MAX_STDIN_BYTES: usize = 65_536;

#[derive(Debug, PartialEq, Eq)]
pub struct PushRefUpdate {
    pub local_ref: String,
    pub local_sha: String,
    pub remote_ref: String,
    pub remote_sha: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct PushSecuritySummary {
    pub checked_commits: usize,
    pub violations: Vec<(String, usize)>,
}

fn is_sha(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_ref(value: &str) -> bool {
    value.starts_with("refs/") && !value.contains("..")
}

pub fn parse_push_ref_updates(input: &str) -> Result<Vec<PushRefUpdate>, String> {
    if input.len() > MAX_STDIN_BYTES {
        return Err("Git push reference input is oversized.".to_string());
    }
    let mut updates = Vec::new();
    for line in input.lines() {
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split(' ').collect();
        if fields.len() != 4
            || !valid_ref(fields[0])
            || !valid_ref(fields[2])
            || !is_sha(fields[1])
            || !is_sha(fields[3])
        {
            return Err("Git push reference input is invalid.".to_string());
        }
        updates.push(PushRefUpdate {
            local_ref: fields[0].to_string(),
            local_sha: fields[1].to_string(),
            remote_ref: fields[2].to_string(),
            remote_sha: fields[3].to_string(),
        });
    }
    Ok(updates)
}

fn git_text(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|_| "Git pre-push inspection failed.".to_string())?;
    if !output.status.success() {
        return Err("Git pre-push inspection failed.".to_string());
    }
    String::from_utf8(output.stdout)
        .map_err(|_| "Git pre-push inspection returned invalid data.".to_string())
}

pub fn check_push_ref_updates(
    root: &Path,
    policy_path: &Path,
    remote: &str,
    updates: &[PushRefUpdate],
) -> Result<PushSecuritySummary, String> {
    let valid_remote = !remote.is_empty()
        && remote.len() <= 64
        && remote.as_bytes()[0].is_ascii_alphanumeric()
        && remote
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte));
    if !valid_remote {
        return Err("Git remote identifier is invalid.".to_string());
    }

    let mut seen = BTreeSet::new();
    let mut counts = BTreeMap::<String, usize>::new();
    for update in updates {
        if update.local_sha == ZERO_SHA {
            continue;
        }
        let commits_text = if update.remote_sha == ZERO_SHA {
            let remote_refs = format!("--remotes={remote}");
            git_text(
                root,
                &[
                    "rev-list",
                    "--reverse",
                    "--max-count=1001",
                    &update.local_sha,
                    "--not",
                    &remote_refs,
                ],
            )?
        } else {
            let exclude = format!("^{}", update.remote_sha);
            git_text(
                root,
                &[
                    "rev-list",
                    "--reverse",
                    "--max-count=1001",
                    &update.local_sha,
                    &exclude,
                ],
            )?
        };
        let commits: Vec<&str> = commits_text.lines().filter(|line| !line.is_empty()).collect();
        if commits.len() > MAX_NEW_COMMITS {
            return Err("Git push history exceeds the preflight scan budget.".to_string());
        }
        for sha in commits {
            if !is_sha(sha) {
                return Err("Git commit list is malformed.".to_string());
            }
            if !seen.insert(sha.to_string()) {
                continue;
            }
            if seen.len() > MAX_NEW_COMMITS {
                return Err("Git push history exceeds the preflight scan budget.".to_string());
            }
            let record = git_text(root, &["rev-list", "--parents", "-n", "1", sha])?;
            let mut parents = record.split_ascii_whitespace();
            if parents.next() != Some(sha) {
                return Err("Git commit ancestry is malformed.".to_string());
            }
            let parent_values: Vec<&str> = parents.collect();
            if !parent_values.iter().all(|parent| is_sha(parent)) {
                return Err("Git commit ancestry is malformed.".to_string());
            }
            let base = parent_values.first().copied().unwrap_or(EMPTY_TREE);
            for violation in collect_security_violations(root, base, sha, policy_path, None)? {
                *counts.entry(violation.rule).or_default() += 1;
            }
        }
    }
    Ok(PushSecuritySummary {
        checked_commits: seen.len(),
        violations: counts.into_iter().collect(),
    })
}
