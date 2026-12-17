//! Control-read access validation.
//!
//! The scoped repository credential must be able to read the target pull
//! request, its Actions runs and its commit status. Errors are classified
//! without echoing the credential.

use serde_json::Value;

use crate::github::{GithubError, GithubRead};
use crate::policy::{PolicyError, PolicyResult};

pub fn classify_control_error(error: &GithubError, permission_message: &str) -> PolicyError {
    if error.is_rate_limited() {
        return PolicyError::new(
            "::error::GitHub API rate limit during control-read validation. Respect Retry-After.",
            75,
        );
    }
    match error.status {
        Some(401) => PolicyError::new(
            "::error::Repository read credential rejected (HTTP 401).",
            77,
        ),
        Some(403) | Some(404) => PolicyError::new(permission_message, 77),
        Some(429) => PolicyError::new(
            "::error::GitHub secondary API limit during control-read validation. Respect Retry-After.",
            75,
        ),
        Some(status) => PolicyError::new(
            format!(
                "::error::GitHub API returned HTTP {status} during control-read validation."
            ),
            69,
        ),
        None => PolicyError::new(
            "::error::Control-read verification failed due to a transport or response error.",
            69,
        ),
    }
}

pub fn check_access(
    reader: &dyn GithubRead,
    path: &str,
    permission_message: &str,
) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| classify_control_error(&error, permission_message))
}

pub fn validate_control_access(
    reader: &dyn GithubRead,
    repository: &str,
    pr_number: &str,
) -> PolicyResult<String> {
    if !crate::is_repository_name(repository) {
        return Err(PolicyError::new(
            "::error::Invalid control target repository.",
            65,
        ));
    }
    if pr_number.starts_with('0') || !pr_number.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PolicyError::new(
            "::error::Invalid control target PR number.",
            65,
        ));
    }
    let pull = check_access(
        reader,
        &format!("repos/{repository}/pulls/{pr_number}"),
        "::error::Repository read credential cannot read the target PR; Pull Requests Read is required.",
    )?;
    let head = pull
        .get("head")
        .and_then(|head| head.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !crate::is_full_sha(head) {
        return Err(PolicyError::new(
            "::error::Unable to resolve target PR head SHA.",
            65,
        ));
    }
    check_access(
        reader,
        &format!("repos/{repository}/actions/runs?per_page=1"),
        "::error::Repository read credential cannot read target Actions; Actions Read is required.",
    )?;
    check_access(
        reader,
        &format!("repos/{repository}/commits/{head}/status"),
        "::error::Repository read credential cannot read target commit status; Commit Statuses Read is required.",
    )?;
    Ok(head.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct FakeReader(Result<Value, GithubError>);

    impl GithubRead for FakeReader {
        fn get(&self, _path: &str) -> Result<Value, GithubError> {
            self.0.clone()
        }
    }

    fn failure(status: Option<u16>) -> GithubError {
        GithubError {
            status,
            message: format!("GitHub API GET returned HTTP {}.", status.unwrap_or(0)),
        }
    }

    #[test]
    fn control_reads_classify_credentials_permissions_and_transport() {
        for (status, code, expected) in [
            (Some(401), 77, "HTTP 401"),
            (Some(403), 77, "Pull Requests Read"),
            (Some(404), 77, "Pull Requests Read"),
            (Some(429), 75, "secondary API limit"),
            (Some(500), 69, "HTTP 500"),
            (None, 69, "transport or response error"),
        ] {
            let reader = FakeReader(Err(failure(status)));
            let error = check_access(&reader, "repos/a/b/pulls/1", "Pull Requests Read").unwrap_err();
            assert_eq!(error.code, code, "{status:?}");
            assert!(error.message.contains(expected), "{status:?} {}", error.message);
            assert!(!error.message.contains("secret-placeholder"));
        }
    }

    #[test]
    fn rate_limited_control_reads_are_retryable_not_permission_failures() {
        let error = GithubError {
            status: Some(403),
            message: "GitHub API rate limit (HTTP 403); retry after 9s.".to_string(),
        };
        let classified = classify_control_error(&error, "Pull Requests Read");
        assert_eq!(classified.code, 75);
        assert!(classified.message.contains("rate limit"));
    }

    #[test]
    fn valid_scoped_reads_return_the_response() {
        let reader = FakeReader(Ok(json!({"ok": true})));
        assert_eq!(
            check_access(&reader, "repos/a/b/commits/abc/status", "Status read required").unwrap(),
            json!({"ok": true})
        );
        assert!(validate_control_access(&reader, "invalid", "1").is_err());
        assert!(validate_control_access(&reader, "a/b", "0").is_err());
        assert!(validate_control_access(&reader, "a/b", "1").is_err());
    }
}
