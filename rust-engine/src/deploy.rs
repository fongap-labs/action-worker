//! Deploy credential Environment preflight.
//!
//! A GitHub Actions job may implicitly create a missing Environment. This
//! metadata-only check fails closed before any credential-bearing job starts;
//! it never reads Secret names or values.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const CONTROL_REPOSITORY: &str = "fongap-labs/action-worker";

fn is_environment(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

pub fn assert_existing_credential_environment(
    get: &mut dyn FnMut(&str) -> Result<Option<Value>, String>,
    repository: &str,
    environment: &str,
) -> PolicyResult<()> {
    if repository != CONTROL_REPOSITORY || !is_environment(environment) {
        return Err(PolicyError::new(
            "Credential Environment preflight arguments are invalid.",
            77,
        ));
    }
    let path = format!("repos/{repository}/environments/{environment}");
    let value = match get(&path) {
        Ok(Some(value)) => value,
        Ok(None) => {
            return Err(PolicyError::new(
                format!("Credential Environment {environment} does not exist; refusing implicit creation."),
                77,
            ))
        }
        Err(_) => {
            return Err(PolicyError::new(
                format!("Credential Environment {environment} cannot be verified; refusing deploy."),
                77,
            ))
        }
    };
    let protection_rules = value.get("protection_rules").and_then(Value::as_array);
    if value.get("name").and_then(Value::as_str) != Some(environment) || protection_rules.is_none() {
        return Err(PolicyError::new(
            "Credential Environment metadata is invalid; refusing deploy.",
            65,
        ));
    }
    if environment.starts_with("beta-")
        && !protection_rules.unwrap_or(&Vec::new()).iter().any(|rule| {
            rule.get("type").and_then(Value::as_str) == Some("required_reviewers")
                && rule
                    .get("reviewers")
                    .and_then(Value::as_array)
                    .is_some_and(|reviewers| !reviewers.is_empty())
        })
    {
        return Err(PolicyError::new(
            "Beta credential Environment requires configured reviewers.",
            77,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn existing_environment_with_reviewer_rules_is_accepted() {
        let mut paths = Vec::new();
        let mut get = |path: &str| {
            paths.push(path.to_string());
            Ok(Some(json!({
                "name": "internal-vault-ops",
                "protection_rules": [{"type": "required_reviewers"}]
            })))
        };
        assert!(
            assert_existing_credential_environment(&mut get, CONTROL_REPOSITORY, "internal-vault-ops")
                .is_ok()
        );
        assert_eq!(
            paths,
            ["repos/fongap-labs/action-worker/environments/internal-vault-ops"]
        );
    }

    #[test]
    fn missing_and_unreadable_environments_fail_closed() {
        let mut missing = |_: &str| Ok(None);
        assert_eq!(
            assert_existing_credential_environment(&mut missing, CONTROL_REPOSITORY, "production")
                .unwrap_err()
                .code,
            77
        );
        for status in [403, 500] {
            let mut unreadable = |_: &str| Err(format!("HTTP {status}"));
            assert!(
                assert_existing_credential_environment(
                    &mut unreadable,
                    CONTROL_REPOSITORY,
                    "production"
                )
                .unwrap_err()
                .message
                .contains("cannot be verified")
            );
        }
    }

    #[test]
    fn metadata_mismatch_and_invalid_identifiers_are_rejected() {
        for value in [
            Value::Null,
            json!({}),
            json!({"name": "production", "protection_rules": []}),
            json!({"name": "internal-vault-ops"}),
            json!({"name": "internal-vault-ops", "protection_rules": "none"}),
        ] {
            let mut get = |_: &str| Ok(Some(value.clone()));
            assert_eq!(
                assert_existing_credential_environment(
                    &mut get,
                    CONTROL_REPOSITORY,
                    "internal-vault-ops"
                )
                .unwrap_err()
                .code,
                65
            );
        }
        for environment in ["", "../production", "production/secrets", "UPPERCASE"] {
            let mut get = |_: &str| panic!("must not fetch");
            assert_eq!(
                assert_existing_credential_environment(&mut get, CONTROL_REPOSITORY, environment)
                    .unwrap_err()
                    .code,
                77
            );
        }
        let mut get = |_: &str| panic!("must not fetch");
        assert_eq!(
            assert_existing_credential_environment(&mut get, "fongap-labs/internal-vault", "production")
                .unwrap_err()
                .code,
            77
        );
    }

    #[test]
    fn beta_environment_requires_reviewers() {
        let mut no_reviewers = |_: &str| {
            Ok(Some(json!({
                "name": "beta-deploy",
                "protection_rules": [{"type": "required_reviewers", "reviewers": []}]
            })))
        };
        assert_eq!(
            assert_existing_credential_environment(&mut no_reviewers, CONTROL_REPOSITORY, "beta-deploy")
                .unwrap_err()
                .code,
            77
        );
        let mut reviewed = |_: &str| {
            Ok(Some(json!({
                "name": "beta-deploy",
                "protection_rules": [{"type": "required_reviewers", "reviewers": [{"id": 1}]}]
            })))
        };
        assert!(
            assert_existing_credential_environment(&mut reviewed, CONTROL_REPOSITORY, "beta-deploy")
                .is_ok()
        );
    }
}
