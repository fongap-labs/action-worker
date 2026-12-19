//! Private source CI admission.
//!
//! A private run title is trusted only when its caller is the audited workflow
//! at the exact PR base and the caller bytes match the approved security hash.

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::github::GithubRead;

pub const SOURCE_CI_WORKFLOW: &str = ".github/workflows/private-source-ci.yml";

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn decode_content(value: &Value) -> Option<String> {
    let encoding = text(value, "encoding");
    let content = text(value, "content");
    if encoding != "base64" || content.is_empty() {
        return None;
    }
    let compact: String = content.chars().filter(|character| !character.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).to_string())
}

pub fn has_approved_private_ci_caller(
    reader: &dyn GithubRead,
    repository: &str,
    base_sha: &str,
    policy: &Value,
) -> bool {
    if !crate::is_repository_name(repository) || !is_sha(base_sha) {
        return false;
    }
    let caller = match reader.get(&format!(
        "repos/{repository}/contents/{SOURCE_CI_WORKFLOW}?ref={base_sha}"
    )) {
        Ok(caller) => caller,
        Err(_) => return false,
    };
    if text(&caller, "path") != SOURCE_CI_WORKFLOW || text(&caller, "type") != "file" {
        return false;
    }
    let approved = policy
        .get("approved_workflows")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| text(item, "path") == SOURCE_CI_WORKFLOW)
                .map(|item| text(item, "sha256").to_string())
                .collect::<Vec<String>>()
        })
        .unwrap_or_default();
    let Some(content) = decode_content(&caller) else {
        return false;
    };
    let normalized = content.replace("\r\n", "\n");
    let digest: String = Sha256::digest(normalized.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    approved.iter().any(|item| item == &digest)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrTrustDecision {
    pub trusted: bool,
    pub basis: &'static str,
    pub association: String,
}

fn login(value: &Value) -> String {
    value
        .get("login")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase()
}

fn repository_of(side: &Value) -> &Value {
    side.get("repo").unwrap_or(&Value::Null)
}

pub fn evaluate_pr_trust(
    pull: &Value,
    expected_head_sha: &str,
) -> crate::policy::PolicyResult<PrTrustDecision> {
    use crate::policy::PolicyError;
    if !is_sha(expected_head_sha) {
        return Err(PolicyError::new(
            "Expected head SHA must be a full commit SHA.",
            64,
        ));
    }
    if !pull.is_object() {
        return Err(PolicyError::new(
            "GitHub pull request response is invalid.",
            65,
        ));
    }
    let head = pull.get("head").unwrap_or(&Value::Null);
    if text(head, "sha") != expected_head_sha {
        return Err(PolicyError::new(
            "PR head changed before trust evaluation.",
            75,
        ));
    }
    let association = text(pull, "author_association").to_uppercase();
    if crate::pr_preflight::TRUSTED_ASSOCIATIONS
        .contains(&association.as_str())
    {
        return Ok(PrTrustDecision {
            trusted: true,
            basis: "author",
            association,
        });
    }
    let base = repository_of(pull.get("base").unwrap_or(&Value::Null));
    let base_name = text(base, "full_name");
    let user = pull.get("user").unwrap_or(&Value::Null);
    let public_dependency_bot = login(user) == "dependabot[bot]"
        && text(user, "type") == "Bot"
        && base.get("private").and_then(Value::as_bool) == Some(false)
        && !base_name.is_empty()
        && text(repository_of(pull.get("head").unwrap_or(&Value::Null)), "full_name") == base_name;
    if public_dependency_bot {
        return Ok(PrTrustDecision {
            trusted: true,
            basis: "dependency-bot",
            association,
        });
    }
    let managed_repository = {
        let mut parts = base_name.split('/');
        parts.next() == Some("fongap-labs")
            && parts.next().is_some_and(|name| {
                !name.is_empty()
                    && name.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')
                    })
            })
            && parts.next().is_none()
    };
    let managed_app = login(user) == "fongap-bot[bot]"
        && text(user, "type") == "Bot"
        && managed_repository
        && text(repository_of(pull.get("head").unwrap_or(&Value::Null)), "full_name") == base_name;
    if managed_app {
        return Ok(PrTrustDecision {
            trusted: true,
            basis: "managed-app",
            association,
        });
    }
    Ok(PrTrustDecision {
        trusted: false,
        basis: "none",
        association,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use base64::Engine;
    use serde_json::json;

    struct FakeReader(Value);

    impl GithubRead for FakeReader {
        fn get(&self, _path: &str) -> Result<Value, GithubError> {
            Ok(self.0.clone())
        }
    }

    fn policy_for(content: &str) -> Value {
        let normalized = content.replace("\r\n", "\n");
        let digest: String = Sha256::digest(normalized.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        json!({"approved_workflows": [{"path": SOURCE_CI_WORKFLOW, "sha256": digest}]})
    }

    #[test]
    fn approved_caller_bytes_hash_to_the_security_policy() {
        let content = "name: private CI\n";
        let encoded = base64::engine::general_purpose::STANDARD.encode(content);
        let caller = json!({
            "path": SOURCE_CI_WORKFLOW,
            "type": "file",
            "encoding": "base64",
            "content": encoded
        });
        assert!(has_approved_private_ci_caller(
            &FakeReader(caller),
            "fongap-labs/action-worker",
            &"a".repeat(40),
            &policy_for(content)
        ));
    }

    #[test]
    fn unapproved_or_malformed_callers_are_rejected() {
        let content = "name: private CI\n";
        let encoded = base64::engine::general_purpose::STANDARD.encode(content);
        let caller = json!({
            "path": SOURCE_CI_WORKFLOW,
            "type": "file",
            "encoding": "base64",
            "content": encoded
        });
        assert!(!has_approved_private_ci_caller(
            &FakeReader(caller.clone()),
            "fongap-labs/action-worker",
            &"a".repeat(40),
            &policy_for("name: other\n")
        ));
        assert!(!has_approved_private_ci_caller(
            &FakeReader(caller),
            "fongap-labs/action-worker",
            "main",
            &policy_for(content)
        ));
        let wrong_path = json!({
            "path": ".github/workflows/other.yml",
            "type": "file",
            "encoding": "base64",
            "content": base64::engine::general_purpose::STANDARD.encode(content)
        });
        assert!(!has_approved_private_ci_caller(
            &FakeReader(wrong_path),
            "fongap-labs/action-worker",
            &"a".repeat(40),
            &policy_for(content)
        ));
    }
}
