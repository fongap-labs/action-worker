//! Read-only managed branch drift report.
//!
//! Reports commit ancestry, never semantic changes, and never operates on a
//! moving compare ref. Private repository identities, commit IDs and
//! comparison results never enter public logs.

use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{PolicyError, PolicyResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Drift {
    pub state: String,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
}

fn simple(state: &str) -> Drift {
    Drift {
        state: state.to_string(),
        ahead: None,
        behind: None,
    }
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn branch_sha(reader: &dyn GithubRead, repository: &str, branch: &str) -> PolicyResult<String> {
    let value = match reader.get(&format!("repos/{repository}/branches/{branch}")) {
        Ok(value) => Some(value),
        Err(error) if error.is_missing() => None,
        Err(error) => return Err(PolicyError::new(error.message, 65)),
    };
    let Some(value) = value else {
        return Ok(String::new());
    };
    let sha = value
        .get("commit")
        .and_then(|commit| commit.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(sha) || text(&value, "name") != branch {
        return Err(PolicyError::new(
            "Managed branch response is invalid.",
            65,
        ));
    }
    Ok(sha.to_string())
}

pub fn inspect_branch_drift(
    reader: &dyn GithubRead,
    repository: &str,
    stable_branch: &str,
    development_branch: &str,
) -> PolicyResult<Drift> {
    let stable = branch_sha(reader, repository, stable_branch)?;
    if stable.is_empty() {
        return Ok(simple("invalid"));
    }
    let development = branch_sha(reader, repository, development_branch)?;
    if development.is_empty() {
        return Ok(simple("absent"));
    }
    let mut ahead = 0u64;
    let mut behind = 0u64;
    if stable != development {
        let compare = reader
            .get(&format!(
                "repos/{repository}/compare/{stable}...{development}?per_page=1"
            ))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let ahead_value = compare.get("ahead_by").and_then(Value::as_u64);
        let behind_value = compare.get("behind_by").and_then(Value::as_u64);
        if !compare.is_object()
            || ahead_value.is_none()
            || behind_value.is_none()
            || ahead_value.unwrap_or(0) + behind_value.unwrap_or(0) == 0
            || compare
                .get("base_commit")
                .and_then(|commit| commit.get("sha"))
                .and_then(Value::as_str)
                != Some(stable.as_str())
        {
            return Ok(simple("invalid"));
        }
        ahead = ahead_value.unwrap_or(0);
        behind = behind_value.unwrap_or(0);
        let expected = if ahead > 0 && behind > 0 {
            "diverged"
        } else if ahead > 0 {
            "ahead"
        } else {
            "behind"
        };
        if text(&compare, "status") != expected {
            return Ok(simple("invalid"));
        }
    }
    if branch_sha(reader, repository, stable_branch)? != stable
        || branch_sha(reader, repository, development_branch)? != development
    {
        return Ok(simple("moving"));
    }
    let state = if ahead > 0 && behind > 0 {
        "diverged"
    } else if ahead > 0 {
        "development-ahead"
    } else if behind > 0 {
        "stable-ahead"
    } else {
        "identical"
    };
    Ok(Drift {
        state: state.to_string(),
        ahead: Some(ahead),
        behind: Some(behind),
    })
}

pub fn summarize_branch_drift(
    reader: &dyn GithubRead,
    repositories: &[String],
    stable_branch: &str,
    development_branch: &str,
) -> (Vec<String>, u64) {
    let mut lines = vec![
        "## Managed branch drift (read-only)".to_string(),
        String::new(),
        "| Public repository | State | Development ahead | Development behind |".to_string(),
        "| --- | --- | ---: | ---: |".to_string(),
    ];
    let mut non_public = 0u64;
    let mut incomplete = 0u64;
    for repository in repositories {
        let metadata = match reader.get(&format!("repos/{repository}")) {
            Ok(metadata) => metadata,
            Err(_) => {
                incomplete += 1;
                non_public += 1;
                continue;
            }
        };
        let private = metadata.get("private").and_then(Value::as_bool);
        if !metadata.is_object()
            || metadata.get("full_name").and_then(Value::as_str) != Some(repository.as_str())
            || private.is_none()
        {
            incomplete += 1;
            non_public += 1;
            continue;
        }
        let is_public = private == Some(false);
        let result = if metadata.get("default_branch").and_then(Value::as_str)
            == Some(stable_branch)
        {
            match inspect_branch_drift(reader, repository, stable_branch, development_branch) {
                Ok(result) => result,
                Err(_) => {
                    incomplete += 1;
                    if is_public {
                        lines.push(format!("| {repository} | unavailable | — | — |"));
                    } else {
                        non_public += 1;
                    }
                    continue;
                }
            }
        } else {
            simple("invalid")
        };
        if ["invalid", "moving", "unavailable"].contains(&result.state.as_str()) {
            incomplete += 1;
        }
        if is_public {
            lines.push(format!(
                "| {repository} | {} | {} | {} |",
                result.state,
                result
                    .ahead
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "—".to_string()),
                result
                    .behind
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "—".to_string())
            ));
        } else {
            non_public += 1;
        }
    }
    lines.push(String::new());
    lines.push(format!(
        "Non-public or unconfirmed repositories (details withheld): {non_public}."
    ));
    lines.push(format!("Incomplete observations: {incomplete}."));
    lines.push(
        "An absent development branch is valid. Divergence is informational, never transfer authorization."
            .to_string(),
    );
    lines.push(
        "Counts describe commit ancestry, not patch equivalence. No code, status or ref is written."
            .to_string(),
    );
    (lines, incomplete)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct FakeReader(BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    const REPOSITORY: &str = "fongap-labs/example";
    const STABLE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const DEVELOPMENT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn reader(entries: &[(&str, Value)]) -> FakeReader {
        FakeReader(
            entries
                .iter()
                .map(|(path, value)| (path.to_string(), value.clone()))
                .collect(),
        )
    }

    #[test]
    fn drift_reports_ancestry_states() {
        let base = reader(&[
            (
                &format!("repos/{REPOSITORY}/branches/main"),
                json!({"name": "main", "commit": {"sha": STABLE}}),
            ),
            (
                &format!("repos/{REPOSITORY}/branches/dev"),
                json!({"name": "dev", "commit": {"sha": DEVELOPMENT}}),
            ),
            (
                &format!("repos/{REPOSITORY}/compare/{STABLE}...{DEVELOPMENT}?per_page=1"),
                json!({"ahead_by": 2, "behind_by": 3, "status": "diverged", "base_commit": {"sha": STABLE}}),
            ),
        ]);
        assert_eq!(
            inspect_branch_drift(&base, REPOSITORY, "main", "dev").unwrap(),
            Drift {
                state: "diverged".to_string(),
                ahead: Some(2),
                behind: Some(3)
            }
        );
        let absent = reader(&[(
            &format!("repos/{REPOSITORY}/branches/main"),
            json!({"name": "main", "commit": {"sha": STABLE}}),
        )]);
        assert_eq!(
            inspect_branch_drift(&absent, REPOSITORY, "main", "dev").unwrap().state,
            "absent"
        );
        let invalid = reader(&[(
            &format!("repos/{REPOSITORY}/branches/main"),
            json!({"name": "main", "commit": {"sha": "main"}}),
        )]);
        assert!(inspect_branch_drift(&invalid, REPOSITORY, "main", "dev").is_err());
    }

    #[test]
    fn summary_withholds_private_identities() {
        let entries = [
            (
                format!("repos/{REPOSITORY}"),
                json!({"full_name": REPOSITORY, "private": false, "default_branch": "main"}),
            ),
            (
                format!("repos/{REPOSITORY}/branches/main"),
                json!({"name": "main", "commit": {"sha": STABLE}}),
            ),
            (
                format!("repos/{REPOSITORY}/branches/dev"),
                json!({"name": "dev", "commit": {"sha": DEVELOPMENT}}),
            ),
            (
                format!("repos/{REPOSITORY}/compare/{STABLE}...{DEVELOPMENT}?per_page=1"),
                json!({"ahead_by": 1, "behind_by": 0, "status": "ahead", "base_commit": {"sha": STABLE}}),
            ),
        ];
        let entries: Vec<(&str, Value)> = entries
            .iter()
            .map(|(path, value)| (path.as_str(), value.clone()))
            .collect();
        let (lines, incomplete) = summarize_branch_drift(
            &reader(&entries),
            &[REPOSITORY.to_string()],
            "main",
            "dev",
        );
        assert_eq!(incomplete, 0);
        assert!(lines.iter().any(|line| line.contains("development-ahead")));
        assert!(!lines.join("\n").contains(DEVELOPMENT));
    }
}
