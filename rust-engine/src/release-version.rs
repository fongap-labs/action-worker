//! Release version classification and bumping.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitChange {
    pub kind: String,
    pub attributes: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ReleaseBump {
    Patch,
    Minor,
    Major,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitRecord {
    pub sha: String,
    pub message: String,
}

/// Merge subjects skip classification; the governance gate owns PR title enforcement.
pub fn is_merge_subject(subject: &str) -> bool {
    let lower = subject.to_lowercase();
    lower.starts_with("merge pull request ")
        || lower.starts_with("merge remote-tracking branch ")
        || lower.starts_with("merge branch ")
}

pub fn classify_commit(message: &str) -> Option<CommitChange> {
    let subject = message.split('\n').next().unwrap_or("").trim();
    let pattern = regex::Regex::new(
        r"^(feat|fix|chore)(?:\([A-Za-z0-9._/ -]{1,64}\))?(!)?:\s+(.+)$",
    )
    .expect("commit subject");
    let captures = pattern.captures(subject)?;
    let mut attributes = Vec::new();
    if captures.get(2).is_some() {
        attributes.push("breaking".to_string());
    }
    if regex::Regex::new("BREAKING[- ]CHANGE:")
        .expect("breaking footer")
        .is_match(message)
        && !attributes.iter().any(|item| item == "breaking")
    {
        attributes.push("breaking".to_string());
    }
    let pr_reference = regex::Regex::new(r"\s*\(#\d+\)\s*$").expect("pr reference");
    let summary = pr_reference
        .replace(captures.get(3).map(|item| item.as_str()).unwrap_or(""), "")
        .trim()
        .to_string();
    Some(CommitChange {
        kind: captures.get(1).map(|item| item.as_str()).unwrap_or("").to_string(),
        attributes,
        summary,
    })
}

pub fn bump_for_changes(changes: &[CommitChange]) -> PolicyResult<Option<ReleaseBump>> {
    let mut bump: Option<ReleaseBump> = None;
    let mut strongest = |candidate: ReleaseBump| {
        bump = Some(match bump {
            Some(current) if current >= candidate => current,
            _ => candidate,
        });
    };
    for change in changes {
        if !matches!(change.kind.as_str(), "feat" | "fix" | "chore") {
            return Err(PolicyError::new(
                format!("Unsupported change type in release span: {}.", change.kind),
                65,
            ));
        }
        if change.attributes.iter().any(|item| item == "breaking") {
            strongest(ReleaseBump::Major);
        } else if change.kind == "feat" {
            strongest(ReleaseBump::Minor);
        } else if change.kind == "fix" {
            strongest(ReleaseBump::Patch);
        }
    }
    Ok(bump)
}

/// Applies one bump to a stable SemVer base. SemVer 0.x keeps breaking changes
/// inside the minor number.
pub fn next_version(base: Option<&str>, bump: ReleaseBump) -> PolicyResult<String> {
    let source = base.unwrap_or("0.0.0");
    let pattern = regex::Regex::new(r"^(\d+)\.(\d+)\.(\d+)$").expect("semver");
    let Some(captures) = pattern.captures(source) else {
        return Err(PolicyError::new(
            format!("The release tag carried a non-stable version base: '{source}'."),
            65,
        ));
    };
    let number = |index: usize| {
        captures
            .get(index)
            .and_then(|item| item.as_str().parse::<u64>().ok())
            .unwrap_or(0)
    };
    let major = number(1);
    let minor = number(2);
    let patch = number(3);
    if major == 0 {
        return Ok(if bump >= ReleaseBump::Minor {
            format!("0.{}.0", minor + 1)
        } else {
            format!("0.{minor}.{}", patch + 1)
        });
    }
    Ok(match bump {
        ReleaseBump::Major => format!("{}.0.0", major + 1),
        ReleaseBump::Minor => format!("{major}.{}.0", minor + 1),
        ReleaseBump::Patch => format!("{major}.{minor}.{}", patch + 1),
    })
}

fn as_commit_record(value: &Value) -> Option<CommitRecord> {
    let sha = value.get("sha").and_then(Value::as_str).unwrap_or("");
    if !crate::is_full_sha(sha) {
        return None;
    }
    let message = value
        .get("commit")
        .and_then(|commit| commit.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Some(CommitRecord {
        sha: sha.to_string(),
        message,
    })
}

/// Reads commits out of a compare endpoint response, keeping API order (newest first).
pub fn commit_records_from_compare(compare: &Value) -> PolicyResult<Vec<CommitRecord>> {
    let commits = compare
        .get("commits")
        .and_then(Value::as_array)
        .ok_or_else(|| PolicyError::new("GitHub API returned an invalid response.", 65))?;
    let records: Vec<CommitRecord> = commits.iter().filter_map(as_commit_record).collect();
    let total = compare.get("total_commits").and_then(Value::as_u64).unwrap_or(0);
    if total > records.len() as u64 {
        return Err(PolicyError::new(
            format!(
                "The commit span holds {total} commits, more than one compare response returns. Enter an explicit requested_version instead."
            ),
            65,
        ));
    }
    Ok(records)
}

/// Reads commit-list endpoints of the same shape with a hard record budget.
pub fn commit_records_from_list(pages: &[Value]) -> PolicyResult<Vec<CommitRecord>> {
    let mut records = Vec::new();
    for page in pages {
        let commits = page.as_array().ok_or_else(|| {
            PolicyError::new("GitHub API returned an invalid response.", 65)
        })?;
        records.extend(commits.iter().filter_map(as_commit_record));
    }
    if records.len() > 300 {
        return Err(PolicyError::new(
            format!(
                "The commit span holds {} commits, more than the span reader accepts. Enter an explicit requested_version instead.",
                records.len()
            ),
            65,
        ));
    }
    Ok(records)
}

/// A commit that is neither a Conventional Commits title nor a merge fails closed.
pub fn changes_from_span(records: &[CommitRecord]) -> PolicyResult<Vec<CommitChange>> {
    let mut changes = Vec::new();
    let mut offending = Vec::new();
    for record in records {
        if let Some(change) = classify_commit(&record.message) {
            changes.push(change);
            continue;
        }
        let subject = record.message.split('\n').next().unwrap_or("");
        if is_merge_subject(subject) {
            continue;
        }
        offending.push(subject.chars().take(200).collect::<String>());
    }
    if !offending.is_empty() {
        return Err(PolicyError::new(
            format!(
                "Commit subjects are not Conventional Commits titles (CHANGELOG_CONVENTIONS.md §3): {}. Cut a new pull request with the corrected title, or enter an explicit requested_version.",
                offending.join(" | ")
            ),
            65,
        ));
    }
    Ok(changes)
}

pub struct LoadReleaseSpanOptions<'a> {
    pub target_repository: &'a str,
    pub source_repository: &'a str,
    pub source_sha: &'a str,
    pub default_branch: &'a str,
    pub release_key: &'a str,
    /// When the product lives under a directory, only commits touching its tree belong to it.
    pub root: &'a str,
    pub files_for_commit: Option<&'a dyn Fn(&str) -> PolicyResult<Vec<String>>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseSpan {
    pub base_version: Option<String>,
    pub changes: Vec<CommitChange>,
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

fn released_versions(tag_names: &[String], release_key: &str) -> Vec<String> {
    let pattern = regex::Regex::new(&format!(
        r"^{}-v(\d+\.\d+\.\d+)$",
        regex::escape(release_key)
    ))
    .expect("release tag");
    tag_names
        .iter()
        .filter_map(|name| pattern.captures(name))
        .filter_map(|captures| captures.get(1).map(|item| item.as_str().to_string()))
        .collect()
}

fn greatest_version(versions: &[String]) -> Option<String> {
    let numeric = |version: &str| -> [u64; 3] {
        let mut parts = version
            .split('.')
            .map(|part| part.parse::<u64>().unwrap_or(0));
        [
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
        ]
    };
    versions
        .iter()
        .max_by(|left, right| numeric(left).cmp(&numeric(right)))
        .cloned()
}

fn touches_product_root(files: &[String], root: &str) -> bool {
    files
        .iter()
        .any(|file| file == root || file.starts_with(&format!("{root}/")))
}

pub fn load_release_span(
    reader: &dyn crate::github::GithubRead,
    options: &LoadReleaseSpanOptions<'_>,
) -> PolicyResult<ReleaseSpan> {
    let read = |path: String| {
        reader
            .get(&path)
            .map_err(|error| PolicyError::new(error.message, 65))
    };
    let mut tag_names = Vec::new();
    for page in 1..=3 {
        let response = read(format!(
            "repos/{}/tags?per_page=100&page={page}",
            options.target_repository
        ))?;
        let entries = response.as_array().ok_or_else(|| {
            PolicyError::new("GitHub API returned an invalid response.", 65)
        })?;
        let names: Vec<String> = entries
            .iter()
            .filter_map(|entry| entry.get("name").and_then(Value::as_str))
            .map(str::to_string)
            .collect();
        let count = names.len();
        tag_names.extend(names);
        if count < 100 {
            break;
        }
    }
    let base_version = greatest_version(&released_versions(&tag_names, options.release_key));
    let span_base = base_version.clone();
    let collect = || -> PolicyResult<Vec<CommitRecord>> {
        if let Some(base) = span_base.clone() {
            let base_tag = format!("{}-v{base}", options.release_key);
            let tag_commit = read(format!(
                "repos/{}/commits/{}",
                options.source_repository,
                encode_component(&base_tag)
            ))?;
            let base_sha = tag_commit.get("sha").and_then(Value::as_str).unwrap_or("");
            if !crate::is_full_sha(base_sha) {
                return Err(PolicyError::new(
                    format!(
                        "The published release tag did not resolve to a commit: {base_tag} in {}.",
                        options.source_repository
                    ),
                    65,
                ));
            }
            let compare = read(format!(
                "repos/{}/compare/{base_sha}...{}",
                options.source_repository, options.source_sha
            ))?;
            return commit_records_from_compare(&compare);
        }
        let mut pages = Vec::new();
        for page in 1..=3 {
            let response = read(format!(
                "repos/{}/commits?sha={}&per_page=100&page={page}",
                options.source_repository,
                encode_component(options.default_branch)
            ))?;
            let count = response.as_array().map(Vec::len).unwrap_or(0);
            pages.push(response);
            if count < 100 {
                break;
            }
        }
        commit_records_from_list(&pages)
    };
    if options.root.is_empty() {
        return Ok(ReleaseSpan {
            base_version,
            changes: changes_from_span(&collect()?)?,
        });
    }
    let records = collect()?;
    if records.len() > 50 {
        return Err(PolicyError::new(
            format!(
                "The commit span holds {} commits, more than the product-root filter reads. Enter an explicit requested_version instead.",
                records.len()
            ),
            65,
        ));
    }
    let mut scoped = Vec::new();
    for record in records {
        let files = match options.files_for_commit {
            Some(files_for) => files_for(&record.sha)?,
            None => {
                let commit = read(format!(
                    "repos/{}/commits/{}",
                    options.source_repository, record.sha
                ))?;
                commit
                    .get("files")
                    .and_then(Value::as_array)
                    .map(|files| {
                        files
                            .iter()
                            .filter_map(|file| file.get("filename").and_then(Value::as_str))
                            .filter(|name| !name.is_empty())
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default()
            }
        };
        if touches_product_root(&files, options.root) {
            scoped.push(record);
        }
    }
    Ok(ReleaseSpan {
        base_version,
        changes: changes_from_span(&scoped)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn commits_are_classified_and_breaking_is_detected() {
        let change = classify_commit("feat(engine): add gate (#42)").unwrap();
        assert_eq!(change.kind, "feat");
        assert_eq!(change.summary, "add gate");
        assert!(change.attributes.is_empty());
        let breaking = classify_commit("fix!: remove old API").unwrap();
        assert_eq!(breaking.attributes, ["breaking"]);
        let footer = classify_commit("chore: routine\n\nBREAKING CHANGE: removed").unwrap();
        assert_eq!(footer.attributes, ["breaking"]);
        assert!(classify_commit("not a conventional title").is_none());
        assert!(classify_commit("Merge pull request #1 from x").is_none());
        assert!(is_merge_subject("Merge branch 'dev'"));
        assert!(!is_merge_subject("feat: x"));
    }

    #[test]
    fn bumps_take_the_strongest_change() {
        let change = |kind: &str, breaking: bool| CommitChange {
            kind: kind.to_string(),
            attributes: if breaking {
                vec!["breaking".to_string()]
            } else {
                vec![]
            },
            summary: String::new(),
        };
        assert_eq!(bump_for_changes(&[]).unwrap(), None);
        assert_eq!(bump_for_changes(&[change("fix", false)]).unwrap(), Some(ReleaseBump::Patch));
        assert_eq!(
            bump_for_changes(&[change("fix", false), change("feat", false)]).unwrap(),
            Some(ReleaseBump::Minor)
        );
        assert_eq!(
            bump_for_changes(&[change("feat", false), change("chore", true)]).unwrap(),
            Some(ReleaseBump::Major)
        );
        assert!(bump_for_changes(&[change("docs", false)]).is_err());
    }

    #[test]
    fn versions_respect_semver_zero() {
        assert_eq!(next_version(None, ReleaseBump::Patch).unwrap(), "0.0.1");
        assert_eq!(next_version(Some("0.1.0"), ReleaseBump::Major).unwrap(), "0.2.0");
        assert_eq!(next_version(Some("1.2.3"), ReleaseBump::Major).unwrap(), "2.0.0");
        assert_eq!(next_version(Some("1.2.3"), ReleaseBump::Minor).unwrap(), "1.3.0");
        assert_eq!(next_version(Some("1.2.3"), ReleaseBump::Patch).unwrap(), "1.2.4");
        assert!(next_version(Some("1.2.3-beta.1"), ReleaseBump::Patch).is_err());
    }

    #[test]
    fn spans_fail_closed_on_unexplained_subjects() {
        let records = vec![
            CommitRecord { sha: "a".repeat(40), message: "feat: one".to_string() },
            CommitRecord { sha: "b".repeat(40), message: "Merge pull request #2".to_string() },
        ];
        assert_eq!(changes_from_span(&records).unwrap().len(), 1);
        let offending = vec![CommitRecord { sha: "c".repeat(40), message: "random".to_string() }];
        assert_eq!(changes_from_span(&offending).unwrap_err().code, 65);
        let compare = json!({"commits": [{"sha": "a".repeat(40), "commit": {"message": "feat: one"}}], "total_commits": 2});
        assert!(commit_records_from_compare(&compare).is_err());
        assert_eq!(commit_records_from_list(&[json!([{"sha": "a".repeat(40)}])]).unwrap().len(), 1);
    }
}
