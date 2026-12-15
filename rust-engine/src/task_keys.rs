//! Private task transfer key identity.
//!
//! Names are derived from a hash of the exact repository and project pair so
//! two independent projects can never alias. Policy errors never echo private
//! repository or project identifiers into public CI.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::policy::{PolicyError, PolicyResult};

const MAX_POLICY_BYTES: usize = 32 * 1024;

fn is_identity(value: &str) -> bool {
    let mut parts = value.split('/');
    let owner = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    parts.next().is_none()
        && owner == "fongap-labs"
        && !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn is_project(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && (bytes[0].is_ascii_alphanumeric())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn is_fingerprint(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn reject() -> PolicyError {
    PolicyError::new(
        "Private transfer key enrollment is missing or invalid.",
        77,
    )
}

fn hex_upper(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02X}")).collect()
}

pub fn private_task_key_prefix(repository: &str, project: &str) -> PolicyResult<String> {
    if !is_identity(repository) || !is_project(project) {
        return Err(reject());
    }
    let mut hasher = Sha256::new();
    hasher.update(repository.as_bytes());
    hasher.update([0u8]);
    hasher.update(project.as_bytes());
    let digest = hasher.finalize();
    Ok(format!("AW_PRIVATE_{}", hex_upper(&digest[..12])))
}

pub type ProjectTransferKeyPlan = Vec<(&'static str, String)>;

pub fn resolve_project_transfer_key_plan(
    repository: &str,
    project: &str,
    contents: &str,
) -> PolicyResult<ProjectTransferKeyPlan> {
    let prefix = private_task_key_prefix(repository, project)?;
    if contents.len() > MAX_POLICY_BYTES {
        return Err(reject());
    }
    let policy: Value = serde_json::from_str(contents).map_err(|_| reject())?;
    let object = policy.as_object().ok_or_else(reject)?;
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    if keys != ["projects", "schema_version"]
        || object.get("schema_version").and_then(Value::as_i64) != Some(1)
    {
        return Err(reject());
    }
    let projects = object
        .get("projects")
        .and_then(Value::as_object)
        .ok_or_else(reject)?;
    let pair = projects
        .get(&format!("{repository}:{project}"))
        .and_then(Value::as_object)
        .ok_or_else(reject)?;
    let mut pair_keys: Vec<&str> = pair.keys().map(String::as_str).collect();
    pair_keys.sort_unstable();
    if pair_keys != ["inbound_fingerprint", "outbound_fingerprint"] {
        return Err(reject());
    }
    let inbound = pair
        .get("inbound_fingerprint")
        .and_then(Value::as_str)
        .ok_or_else(reject)?;
    let outbound = pair
        .get("outbound_fingerprint")
        .and_then(Value::as_str)
        .ok_or_else(reject)?;
    if !is_fingerprint(inbound) || !is_fingerprint(outbound) || inbound == outbound {
        return Err(reject());
    }
    Ok(vec![
        ("inbound_public_var", format!("{prefix}_INBOUND_PUBLIC_KEY")),
        (
            "inbound_private_secret",
            format!("{prefix}_INBOUND_PRIVATE_KEY"),
        ),
        (
            "outbound_public_var",
            format!("{prefix}_OUTBOUND_PUBLIC_KEY"),
        ),
        (
            "outbound_private_secret",
            format!("{prefix}_OUTBOUND_PRIVATE_KEY"),
        ),
        ("inbound_fingerprint", inbound.to_string()),
        ("outbound_fingerprint", outbound.to_string()),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PAIR: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn policy() -> String {
        json!({
            "schema_version": 1,
            "projects": {
                "fongap-labs/source:demo": {
                    "inbound_fingerprint": PAIR,
                    "outbound_fingerprint": "f".repeat(64)
                }
            }
        })
        .to_string()
    }

    #[test]
    fn prefix_binds_the_exact_repository_and_project_pair() {
        let first = private_task_key_prefix("fongap-labs/source", "demo").unwrap();
        let second = private_task_key_prefix("fongap-labs/source", "other").unwrap();
        let third = private_task_key_prefix("fongap-labs/other", "demo").unwrap();
        assert!(first.starts_with("AW_PRIVATE_"));
        assert_eq!(first.len(), "AW_PRIVATE_".len() + 24);
        assert!(first.bytes().skip(11).all(|byte| byte.is_ascii_digit() || (b'A'..=b'F').contains(&byte)));
        assert_ne!(first, second);
        assert_ne!(first, third);
    }

    #[test]
    fn plan_resolves_only_the_exact_policy_pair() {
        let plan =
            resolve_project_transfer_key_plan("fongap-labs/source", "demo", &policy()).unwrap();
        let fields: Vec<&str> = plan.iter().map(|(key, _)| *key).collect();
        assert_eq!(
            fields,
            [
                "inbound_public_var",
                "inbound_private_secret",
                "outbound_public_var",
                "outbound_private_secret",
                "inbound_fingerprint",
                "outbound_fingerprint"
            ]
        );
        assert!(plan[0].1.ends_with("_INBOUND_PUBLIC_KEY"));
        assert_eq!(plan[4].1, PAIR);
    }

    #[test]
    fn malformed_identity_or_policy_fails_closed() {
        for (repository, project) in [
            ("other/source", "demo"),
            ("fongap-labs/source", "demo/extra"),
            ("fongap-labs/source", ""),
        ] {
            assert_eq!(
                resolve_project_transfer_key_plan(repository, project, &policy())
                    .unwrap_err()
                    .code,
                77
            );
        }
        for invalid in [
            "{}".to_string(),
            json!({"schema_version": 2, "projects": {}}).to_string(),
            json!({"schema_version": 1, "projects": {"fongap-labs/source:demo": {"inbound_fingerprint": PAIR}}}).to_string(),
            json!({"schema_version": 1, "projects": {"fongap-labs/source:demo": {"inbound_fingerprint": PAIR, "outbound_fingerprint": PAIR}}}).to_string(),
            json!({"schema_version": 1, "projects": {"fongap-labs/source:demo": {"inbound_fingerprint": "main", "outbound_fingerprint": "f".repeat(64)}}}).to_string(),
        ] {
            assert_eq!(
                resolve_project_transfer_key_plan("fongap-labs/source", "demo", &invalid)
                    .unwrap_err()
                    .code,
                77
            );
        }
    }
}
