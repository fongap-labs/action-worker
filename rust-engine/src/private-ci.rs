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

#[allow(clippy::too_many_arguments)]
pub fn is_approved_private_ci_bootstrap(
    reader: &dyn GithubRead,
    repository: &str,
    pr_number: u64,
    base_sha: &str,
    head_sha: &str,
    is_managed_transfer: bool,
    branch_policy: &Value,
    template: &str,
) -> bool {
    if !crate::is_repository_name(repository) || pr_number < 1 || !is_sha(base_sha) || !is_sha(head_sha)
    {
        return false;
    }
    let root = format!("repos/{repository}");
    let base_caller = reader
        .get(&format!("{root}/contents/{SOURCE_CI_WORKFLOW}?ref={base_sha}"))
        .ok();
    let is_upgrade = base_caller.is_some();
    if let Some(base_caller) = &base_caller {
        // The policy is read by the caller; a missing policy means no approval.
        let policy = match std::fs::read_to_string("policies/security.json") {
            Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or(Value::Null),
            Err(_) => Value::Null,
        };
        if text(base_caller, "type") != "file"
            || !has_approved_private_ci_caller(reader, repository, base_sha, &policy)
        {
            return false;
        }
        let previous = decode_content(base_caller).unwrap_or_default();
        let pin = regex::Regex::new(r"private-source-ci\.yml@([a-f0-9]{40})")
            .ok()
            .and_then(|pattern| pattern.captures(&previous))
            .and_then(|captures| captures.get(1).map(|item| item.as_str().to_string()));
        let Some(pin) = pin else {
            return false;
        };
        let caller_pattern =
            regex::Regex::new(r"private-source-ci\.yml@[a-f0-9]{40}").expect("caller pin");
        let worker_pattern = regex::Regex::new(r"action_worker_sha: [a-f0-9]{40}").expect("worker pin");
        let expected = worker_pattern
            .replace(
                &caller_pattern
                    .replace(template, format!("private-source-ci.yml@{pin}").as_str()),
                format!("action_worker_sha: {pin}").as_str(),
            )
            .to_string();
        if previous == template || previous != expected {
            return false;
        }
    }
    let pull = match reader.get(&format!("{root}/pulls/{pr_number}")) {
        Ok(pull) => pull,
        Err(_) => return false,
    };
    let base = pull.get("base").unwrap_or(&Value::Null);
    let head = pull.get("head").unwrap_or(&Value::Null);
    let names = match crate::policy::branch_names(branch_policy) {
        Ok(names) => names,
        Err(_) => return false,
    };
    let stable = names.stable.clone();
    let development = names.development.clone();
    let managed = names.all();
    let head_ref = text(head, "ref");
    let direction_ok = if is_managed_transfer {
        text(base, "ref") == stable
            && head_ref == development
            && pull.get("draft").and_then(Value::as_bool) == Some(false)
    } else {
        text(base, "ref") == development
            && !head_ref.is_empty()
            && !managed.contains(&head_ref)
            && !regex::Regex::new(r"^aw-transfer(?:/.*)?$")
                .expect("transfer ref")
                .is_match(head_ref)
    };
    let pull_valid = pull.is_object()
        && text(&pull, "state") == "open"
        && pull.get("number").and_then(Value::as_f64) == Some(pr_number as f64)
        && base.is_object()
        && head.is_object()
        && base.get("repo").is_some_and(Value::is_object)
        && base.get("repo").and_then(|repo| repo.get("private")).and_then(Value::as_bool)
            == Some(true)
        && text(base.get("repo").unwrap_or(&Value::Null), "full_name") == repository
        && text(head.get("repo").unwrap_or(&Value::Null), "full_name") == repository
        && text(base, "sha") == base_sha
        && text(head, "sha") == head_sha
        && direction_ok;
    if !pull_valid {
        return false;
    }
    match evaluate_pr_trust(&pull, head_sha) {
        Ok(decision) if decision.trusted => {}
        _ => return false,
    }
    let commit = match reader.get(&format!("{root}/git/commits/{head_sha}")) {
        Ok(commit) => commit,
        Err(_) => return false,
    };
    let parents = commit.get("parents").and_then(Value::as_array);
    if !commit.is_object() || parents.map(Vec::len) != Some(1) {
        return false;
    }
    let parent = parents
        .and_then(|items| items.first())
        .and_then(|item| item.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha(parent) {
        return false;
    }
    if parent != base_sha {
        if !is_upgrade || !is_managed_transfer {
            return false;
        }
        let basis = reader.get(&format!("{root}/git/commits/{parent}")).ok();
        let target = reader.get(&format!("{root}/git/commits/{base_sha}")).ok();
        let basis = basis.unwrap_or(Value::Null);
        let target = target.unwrap_or(Value::Null);
        let basis_tree = basis
            .get("tree")
            .and_then(|tree| tree.get("sha"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !basis.is_object()
            || basis.get("sha").and_then(Value::as_str) != Some(parent)
            || !target.is_object()
            || target.get("sha").and_then(Value::as_str) != Some(base_sha)
            || !is_sha(basis_tree)
            || target.get("tree").and_then(|tree| tree.get("sha")).and_then(Value::as_str)
                != Some(basis_tree)
        {
            return false;
        }
    }
    let comparison = match reader.get(&format!("{root}/compare/{parent}...{head_sha}")) {
        Ok(comparison) => comparison,
        Err(_) => return false,
    };
    let comparison_files = comparison.get("files").and_then(Value::as_array);
    let comparison_parents = commit.get("parents").and_then(Value::as_array);
    if !comparison.is_object()
        || text(&comparison, "status") != "ahead"
        || comparison.get("ahead_by").and_then(Value::as_i64) != Some(1)
        || comparison.get("behind_by").and_then(Value::as_i64) != Some(0)
        || comparison
            .get("merge_base_commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            != Some(parent)
        || commit.get("sha").and_then(Value::as_str) != Some(head_sha)
        || comparison_parents.map(Vec::len) != Some(1)
        || comparison_parents
            .and_then(|items| items.first())
            .and_then(|item| item.get("sha"))
            .and_then(Value::as_str)
            != Some(parent)
        || comparison_files.map(Vec::len) != Some(1)
    {
        return false;
    }
    let expected_file_status = if is_upgrade { "modified" } else { "added" };
    if !comparison_files.unwrap_or(&Vec::new()).iter().any(|file| {
        text(file, "filename") == SOURCE_CI_WORKFLOW && text(file, "status") == expected_file_status
    }) {
        return false;
    }
    let tree = reader
        .get(&format!("{root}/git/trees/{head_sha}?recursive=1"))
        .ok();
    let caller = reader
        .get(&format!("{root}/contents/{SOURCE_CI_WORKFLOW}?ref={head_sha}"))
        .ok();
    let Some(tree) = tree else { return false };
    let Some(caller) = caller else { return false };
    if tree.get("truncated").and_then(Value::as_bool) != Some(false)
        || !tree.get("tree").is_some_and(Value::is_array)
        || !tree
            .get("tree")
            .and_then(Value::as_array)
            .unwrap_or(&Vec::new())
            .iter()
            .any(|entry| {
                text(entry, "path") == SOURCE_CI_WORKFLOW
                    && text(entry, "type") == "blob"
                    && text(entry, "mode") == "100644"
            })
        || text(&caller, "type") != "file"
    {
        return false;
    }
    decode_content(&caller).as_deref() == Some(template)
        && {
            let policy = match std::fs::read_to_string("policies/security.json") {
                Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or(Value::Null),
                Err(_) => Value::Null,
            };
            has_approved_private_ci_caller(reader, repository, head_sha, &policy)
        }
}

#[allow(clippy::too_many_arguments)]
pub fn has_admitted_private_dev_ci(
    reader: &dyn GithubRead,
    repository: &str,
    pr_number: u64,
    base_sha: &str,
    head_sha: &str,
    branch_policy: &Value,
    security_policy: &Value,
    template: &str,
) -> bool {
    has_approved_private_ci_caller(reader, repository, base_sha, security_policy)
        || is_approved_private_ci_bootstrap(
            reader,
            repository,
            pr_number,
            base_sha,
            head_sha,
            false,
            branch_policy,
            template,
        )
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
