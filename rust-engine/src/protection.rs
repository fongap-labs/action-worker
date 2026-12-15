//! Scoped admin-ops protection reads.
//!
//! The admin credential is kept out of inherited subprocess environments and
//! is only used for exact ruleset GETs and private transfer settings.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{PolicyError, PolicyResult};

pub const REPOSITORY_PREFIX: &str = "repos/";

/// An unreadable protection rule is an infrastructure error, not an
/// unauthorized write.
fn protection_error(message: impl Into<String>) -> PolicyError {
    PolicyError::new(message, 77)
}

/// Keep the existing admin-ops credential out of inherited subprocess environments.
pub fn take_protection_read_token() -> String {
    let token = std::env::var("AW_PROTECTION_READ_TOKEN").unwrap_or_default();
    // SAFETY: the process removes its own inherited variable before spawning.
    unsafe { std::env::remove_var("AW_PROTECTION_READ_TOKEN") };
    token
}

pub struct ProtectionReads<'a> {
    ordinary: &'a dyn GithubRead,
    privileged: &'a dyn GithubRead,
    allowed: BTreeSet<String>,
    is_transfer: bool,
    token: String,
}

impl<'a> ProtectionReads<'a> {
    pub fn new(
        ordinary: &'a dyn GithubRead,
        privileged: &'a dyn GithubRead,
        token: &str,
        repositories: &[String],
        is_transfer: bool,
    ) -> Self {
        Self {
            ordinary,
            privileged,
            allowed: repositories.iter().cloned().collect(),
            is_transfer,
            token: token.to_string(),
        }
    }

    pub fn get(&self, path: &str) -> PolicyResult<Value> {
        let (pathname, query) = match path.split_once('?') {
            Some((pathname, query)) => (pathname, Some(query)),
            None => (path, None),
        };
        let rules = regex::Regex::new(r"^repos/([^/]+/[^/]+)/rulesets(?:/([1-9][0-9]*))?$")
            .expect("ruleset path");
        let Some(captures) = rules.captures(pathname) else {
            let result = self
                .ordinary
                .get(path)
                .map_err(|error| PolicyError::new(error.message, 65))?;
            let repository = path.strip_prefix(REPOSITORY_PREFIX).unwrap_or("");
            let needs_settings = self.is_transfer
                && path.starts_with(REPOSITORY_PREFIX)
                && self.allowed.contains(repository)
                && result.get("private").and_then(Value::as_bool) == Some(true)
                && result.get("full_name").and_then(Value::as_str) == Some(repository)
                && !result.get("delete_branch_on_merge").is_some_and(Value::is_boolean);
            if !needs_settings {
                return Ok(result);
            }
            if self.token.is_empty() {
                return Err(protection_error(
                    "Missing admin-ops transfer settings read credential.",
                ));
            }
            let settings = self
                .privileged
                .get(path)
                .map_err(|error| PolicyError::new(error.message, 65))?;
            let deletion = settings.get("delete_branch_on_merge").and_then(Value::as_bool);
            if settings.get("full_name") != result.get("full_name")
                || settings.get("private").and_then(Value::as_bool) != Some(true)
                || deletion.is_none()
            {
                return Err(protection_error(
                    "GitHub did not disclose the private transfer deletion setting.",
                ));
            }
            let mut merged = result;
            merged["delete_branch_on_merge"] =
                Value::Bool(deletion.unwrap_or(false));
            return Ok(merged);
        };
        let repository = captures.get(1).map(|item| item.as_str()).unwrap_or("");
        let detail = captures.get(2).map(|item| item.as_str()).unwrap_or("");
        let expected = if detail.is_empty() {
            "includes_parents=false&per_page=100"
        } else {
            "includes_parents=false"
        };
        if query != Some(expected) {
            return Err(protection_error("Protection read query is not authorized."));
        }
        if !self.allowed.contains(repository) {
            return Err(protection_error(
                "Protection read is outside the approved repository scope.",
            ));
        }
        if self.token.is_empty() {
            return Err(protection_error(
                "Missing admin-ops protection read credential.",
            ));
        }
        let result = match self.privileged.get(path) {
            Ok(result) => result,
            Err(error) => {
                if matches!(error.status, Some(404 | 403)) {
                    return Err(protection_error(format!(
                        "Cannot read managed ruleset {} (HTTP {}); verify admin-ops repository access and Administration write.",
                        if detail.is_empty() { "list" } else { "detail" },
                        error.status.unwrap_or(0)
                    )));
                }
                return Err(PolicyError::new(error.message, 65));
            }
        };
        if !detail.is_empty()
            && (!result.is_object() || !result.get("bypass_actors").is_some_and(Value::is_array))
        {
            return Err(protection_error(
                "GitHub did not disclose bypass_actors; protection cannot be verified.",
            ));
        }
        Ok(result)
    }
}

impl crate::github::GithubRead for ProtectionReads<'_> {
    fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
        ProtectionReads::get(self, path).map_err(|error| crate::github::GithubError {
            status: None,
            message: error.message,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct Fake(BTreeMap<String, Value>);

    impl GithubRead for Fake {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn repository() -> String {
        "fongap-labs/example".to_string()
    }

    #[test]
    fn only_exact_ruleset_queries_inside_scope_are_read() {
        let list = format!("repos/{}/rulesets?includes_parents=false&per_page=100", repository());
        let ordinary = Fake(BTreeMap::new());
        let privileged = Fake(BTreeMap::from([(list.clone(), json!({"id": 1}))]));
        let reader = ProtectionReads::new(
            &ordinary,
            &privileged,
            "token",
            &[repository()],
            false,
        );
        assert_eq!(reader.get(&list).unwrap(), json!({"id": 1}));
        assert_eq!(
            reader
                .get(&format!("repos/{}/rulesets?per_page=100", repository()))
                .unwrap_err()
                .code,
            77
        );
        assert_eq!(
            reader
                .get("repos/other/repo/rulesets?includes_parents=false&per_page=100")
                .unwrap_err()
                .code,
            77
        );
        let missing = ProtectionReads::new(&ordinary, &privileged, "", &[repository()], false);
        assert_eq!(missing.get(&list).unwrap_err().code, 77);
    }

    #[test]
    fn private_transfer_settings_are_injected_from_the_admin_reader() {
        let repo_path = format!("repos/{}", repository());
        let ordinary = Fake(BTreeMap::from([(
            repo_path.clone(),
            json!({"private": true, "full_name": repository()}),
        )]));
        let privileged = Fake(BTreeMap::from([(
            repo_path.clone(),
            json!({"private": true, "full_name": repository(), "delete_branch_on_merge": true}),
        )]));
        let reader =
            ProtectionReads::new(&ordinary, &privileged, "token", &[repository()], true);
        assert_eq!(reader.get(&repo_path).unwrap()["delete_branch_on_merge"], true);
        let no_transfer =
            ProtectionReads::new(&ordinary, &privileged, "token", &[repository()], false);
        assert!(no_transfer.get(&repo_path).unwrap().get("delete_branch_on_merge").is_none());
    }

    #[test]
    fn detail_reads_require_bypass_actors() {
        let path = format!(
            "repos/{}/rulesets/7?includes_parents=false",
            repository()
        );
        let ordinary = Fake(BTreeMap::new());
        let hidden = Fake(BTreeMap::from([(path.clone(), json!({"id": 7}))]));
        let reader =
            ProtectionReads::new(&ordinary, &hidden, "token", &[repository()], false);
        assert_eq!(reader.get(&path).unwrap_err().code, 77);
        let visible = Fake(BTreeMap::from([(
            path.clone(),
            json!({"id": 7, "bypass_actors": []}),
        )]));
        let reader =
            ProtectionReads::new(&ordinary, &visible, "token", &[repository()], false);
        assert_eq!(reader.get(&path).unwrap(), json!({"id": 7, "bypass_actors": []}));
    }
}
