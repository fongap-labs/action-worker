//! Current PR snapshot check for Central CI.
//!
//! A dispatch is only processed while the pull request is still open, still
//! targets the requested branch, and still has the exact expected head. A
//! managed branch head is never an ordinary PR source.

use serde_json::Value;

pub fn is_current_central_ci_pr_scope(
    pull_request: &Value,
    expected_head_sha: &str,
    target_branch: &str,
    managed_branches: &[String],
) -> bool {
    let is_sha = |value: &str| {
        value.len() == 40
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    if !is_sha(expected_head_sha)
        || target_branch.is_empty()
        || managed_branches.iter().any(String::is_empty)
    {
        return false;
    }
    let Some(pull) = pull_request.as_object() else {
        return false;
    };
    let base = pull.get("base").filter(|value| value.is_object());
    let head = pull.get("head").filter(|value| value.is_object());
    let head_ref = head
        .and_then(|value| value.get("ref"))
        .and_then(Value::as_str);
    pull.get("state").and_then(Value::as_str) == Some("open")
        && base
            .and_then(|value| value.get("ref"))
            .and_then(Value::as_str)
            == Some(target_branch)
        && head_ref.is_some_and(|reference| {
            !reference.is_empty() && !managed_branches.iter().any(|branch| branch == reference)
        })
        && head
            .and_then(|value| value.get("sha"))
            .and_then(Value::as_str)
            == Some(expected_head_sha)
}

pub fn changed_files(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    pr_number: u64,
) -> crate::policy::PolicyResult<Vec<String>> {
    use crate::policy::PolicyError;
    let mut files = Vec::new();
    for page in 1..=100 {
        let response = reader
            .get(&format!(
                "repos/{repository}/pulls/{pr_number}/files?per_page=100&page={page}"
            ))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let rows = response.as_array().ok_or_else(|| {
            PolicyError::new("GitHub API returned an invalid response.", 65)
        })?;
        for row in rows {
            if !row.is_object() {
                return Err(PolicyError::new(
                    "GitHub API returned an invalid PR file row.",
                    65,
                ));
            }
            let filename = row.get("filename").and_then(Value::as_str).unwrap_or("");
            if filename.is_empty() {
                return Err(PolicyError::new(
                    "GitHub API returned a PR file without a filename.",
                    65,
                ));
            }
            files.push(filename.to_string());
        }
        if rows.len() < 100 {
            return Ok(files);
        }
    }
    Err(PolicyError::new(
        "PR file list exceeds the supported pagination limit.",
        65,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn managed() -> Vec<String> {
        ["main", "dev", "next"].iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn current_scope_accepts_an_unmanaged_head_targeting_a_managed_branch() {
        let pull = json!({
            "state": "open",
            "base": {"ref": "main"},
            "head": {"ref": "codex/bridge-sync", "sha": HEAD}
        });
        assert!(is_current_central_ci_pr_scope(&pull, HEAD, "main", &managed()));
    }

    #[test]
    fn changed_files_are_read_to_the_last_page() {
        use crate::github::GithubError;
        struct Reader;
        impl crate::github::GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, GithubError> {
                if path.ends_with("page=1") {
                    Ok(json!([{"filename": "src/a.ts"}, {"filename": "README.md"}]))
                } else {
                    Err(GithubError {
                        status: Some(404),
                        message: format!("HTTP 404 {path}"),
                    })
                }
            }
        }
        assert_eq!(
            changed_files(&Reader, "fongap-labs/action-worker", 7).unwrap(),
            ["src/a.ts", "README.md"]
        );
    }

    #[test]
    fn current_scope_rejects_stale_closed_malformed_and_managed_heads() {
        let base = json!({
            "state": "open",
            "base": {"ref": "main"},
            "head": {"ref": "codex/bridge-sync", "sha": HEAD}
        });
        for (pull, head, branch) in [
            (json!({"state": "closed", "base": {"ref": "main"}, "head": {"ref": "codex/bridge-sync", "sha": HEAD}}), HEAD, "main"),
            (json!({"state": "open", "base": {"ref": "dev"}, "head": {"ref": "codex/bridge-sync", "sha": HEAD}}), HEAD, "main"),
            (json!({"state": "open", "base": {"ref": "main"}, "head": {"ref": "codex/bridge-sync", "sha": "b".repeat(40)}}), HEAD, "main"),
            (json!({"state": "open", "base": {"ref": "main"}, "head": {"ref": "dev", "sha": HEAD}}), HEAD, "main"),
            (json!({"state": "open", "base": {"ref": "main"}, "head": {"ref": "", "sha": HEAD}}), HEAD, "main"),
        ] {
            assert!(!is_current_central_ci_pr_scope(&pull, head, branch, &managed()));
        }
        assert!(!is_current_central_ci_pr_scope(&base, "short", "main", &managed()));
        assert!(!is_current_central_ci_pr_scope(&base, HEAD, "main", &["".to_string()]));
        assert!(!is_current_central_ci_pr_scope(&json!([]), HEAD, "main", &managed()));
    }
}
