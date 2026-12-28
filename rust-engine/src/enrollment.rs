//! Native private CI enrollment policy.
//!
//! Enrollment is an explicit allowlist decision: a repository is admitted only
//! when the central policy names it, the event is the expected dispatch type,
//! and the governed branch record permits private execution.

use serde_json::Value;

use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};

pub const PRIVATE_REF_WORKFLOW: &str = ".github/workflows/private-ref-ci.yml";

fn is_repository(value: &str) -> bool {
    let mut parts = value.split('/');
    let owner = parts.next().unwrap_or("");
    let name = parts.next().unwrap_or("");
    parts.next().is_none()
        && !owner.is_empty()
        && !name.is_empty()
        && [owner, name].iter().all(|part| {
            part.bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        })
}

fn has_unsafe_segment(value: &str) -> bool {
    value
        .split('/')
        .any(|segment| segment == "." || segment.contains(".."))
}

fn is_digits(value: &str, allow_zero: bool) -> bool {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    if !allow_zero && value.starts_with('0') {
        return false;
    }
    true
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn resolve_native_ci_pilot(
    raw_policy: &Value,
    repository: &str,
    private_flag: &str,
    event_action: &str,
    pr_number: &str,
    target_branch: &str,
    branch_policy: &Value,
) -> PolicyResult<bool> {
    let policy = parse_branch_policy(branch_policy)?;
    let record = policy.get(repository, target_branch);
    let is_beta_only = record.is_some_and(|record| record.is_beta_only() || record.ci_only);
    if (is_beta_only && private_flag != "false")
        || !is_repository(repository)
        || !matches!(private_flag, "true" | "false")
        || !is_digits(pr_number, true)
    {
        return Err(PolicyError::new(
            "Invalid native private CI pilot identity.",
            65,
        ));
    }
    let repositories = raw_policy
        .get("repositories")
        .and_then(Value::as_array)
        .filter(|_| raw_policy.get("schema_version").and_then(Value::as_i64) == Some(1))
        .ok_or_else(|| {
            PolicyError::new("Invalid native private CI pilot policy.", 65)
        })?;
    let mut seen = std::collections::BTreeSet::new();
    for name in repositories {
        let name = name.as_str().unwrap_or("");
        if !is_repository(name) || !seen.insert(name) {
            return Err(PolicyError::new(
                "Invalid native private CI pilot policy.",
                65,
            ));
        }
    }
    Ok(record.is_some()
        && !is_beta_only
        && private_flag == "true"
        && event_action == "run-central-ci"
        && is_digits(pr_number, false)
        && seen.contains(repository))
}

pub fn resolve_native_ref_enrollment(
    policy: &Value,
    repository: &str,
    private_flag: &str,
    event_action: &str,
    pr_number: &str,
) -> PolicyResult<bool> {
    if !is_repository(repository)
        || has_unsafe_segment(repository)
        || !matches!(private_flag, "true" | "false")
        || !is_digits(pr_number, true)
    {
        return Err(PolicyError::new(
            "Invalid private main CI enrollment identity.",
            65,
        ));
    }
    let callers = policy
        .get("callers")
        .and_then(Value::as_array)
        .filter(|callers| {
            policy.get("schema_version").and_then(Value::as_i64) == Some(1)
                && callers.len() <= 20
        })
        .ok_or_else(|| {
            PolicyError::new("Invalid private main CI enrollment policy.", 65)
        })?;
    let mut seen = std::collections::BTreeSet::new();
    for item in callers {
        let caller = item
            .as_object()
            .ok_or_else(|| PolicyError::new("Private main CI caller allowlist is invalid.", 65))?;
        let name = caller.get("repository").and_then(Value::as_str).unwrap_or("");
        let path = caller.get("path").and_then(Value::as_str).unwrap_or("");
        let digest = caller.get("sha256").and_then(Value::as_str).unwrap_or("");
        if !is_repository(name)
            || has_unsafe_segment(name)
            || path != PRIVATE_REF_WORKFLOW
            || !is_sha256(digest)
            || !seen.insert(name.to_string())
        {
            return Err(PolicyError::new(
                "Private main CI caller allowlist is invalid.",
                65,
            ));
        }
    }
    Ok(private_flag == "true"
        && event_action == "run-central-ci-ref"
        && pr_number == "0"
        && seen.contains(repository))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/private-fixture": {
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "channels": ["stable"], "ruleset": {"name": "Private main", "template": "protected-branch"}},
                        "next": {"line_id": "next", "channels": ["beta"], "ruleset": {"name": "Private next", "template": "protected-branch"}}
                    }
                }
            }
        })
    }

    #[test]
    fn native_evidence_pilot_is_explicitly_enrolled_for_private_prs() {
        let policy = json!({"schema_version": 1, "repositories": ["fongap-labs/private-fixture"]});
        let resolve = |visibility, action, number, branch| {
            resolve_native_ci_pilot(
                &policy,
                "fongap-labs/private-fixture",
                visibility,
                action,
                number,
                branch,
                &branch_policy(),
            )
        };
        assert!(resolve("true", "run-central-ci", "491", "main").unwrap());
        assert!(!resolve("false", "run-central-ci", "491", "main").unwrap());
        assert!(!resolve("true", "run-central-ci-ref", "0", "main").unwrap());
        assert!(resolve("true", "run-central-ci", "491", "next").is_err());
        assert!(!resolve("true", "run-central-ci", "491", "codex/unmanaged").unwrap());
        assert!(resolve_native_ci_pilot(
            &json!({"schema_version": 1, "repositories": []}),
            "fongap-labs/private-fixture",
            "true",
            "run-central-ci",
            "491",
            "main",
            &branch_policy()
        )
        .unwrap()
            == false);
    }

    #[test]
    fn native_evidence_pilot_rejects_malformed_policies() {
        let policy = json!({"schema_version": 1, "repositories": ["fongap-labs/private-fixture"]});
        for invalid in [
            json!({"schema_version": 2, "repositories": ["fongap-labs/private-fixture"]}),
            json!({"schema_version": 1, "repositories": ["fongap-labs/private-fixture", "fongap-labs/private-fixture"]}),
            json!({"schema_version": 1, "repositories": ["untrusted"]}),
        ] {
            assert!(resolve_native_ci_pilot(
                &invalid,
                "fongap-labs/private-fixture",
                "true",
                "run-central-ci",
                "491",
                "main",
                &branch_policy()
            )
            .is_err());
        }
        assert!(resolve_native_ci_pilot(
            &policy,
            "invalid",
            "true",
            "run-central-ci",
            "491",
            "main",
            &branch_policy()
        )
        .is_err());
    }

    #[test]
    fn protected_private_main_enrollment_is_opt_in() {
        let policy = json!({"schema_version": 1, "callers": [{
            "repository": "fongap-labs/private-fixture",
            "path": PRIVATE_REF_WORKFLOW,
            "sha256": "a".repeat(64)
        }]});
        let resolve = |repo, visibility, action, number| {
            resolve_native_ref_enrollment(&policy, repo, visibility, action, number)
        };
        assert!(resolve("fongap-labs/private-fixture", "true", "run-central-ci-ref", "0").unwrap());
        for (repo, visibility, action, number) in [
            ("fongap-labs/private-fixture", "false", "run-central-ci-ref", "0"),
            ("fongap-labs/private-fixture", "true", "run-central-ci", "495"),
            ("fongap-labs/delta", "true", "run-central-ci-ref", "0"),
            ("fongap-labs/private-fixture", "true", "run-central-ci-ref", "495"),
            ("fongap-labs/private-fixture", "true", "workflow_dispatch", "0"),
        ] {
            assert!(!resolve(repo, visibility, action, number).unwrap());
        }
    }

    #[test]
    fn private_ref_enrollment_refuses_malformed_or_duplicate_policy() {
        let caller = json!({
            "repository": "fongap-labs/private-fixture",
            "path": PRIVATE_REF_WORKFLOW,
            "sha256": "a".repeat(64)
        });
        for invalid in [
            Value::Null,
            json!({"schema_version": 2, "callers": [caller]}),
            json!({"schema_version": 1, "callers": [caller, caller]}),
            json!({"schema_version": 1, "callers": [{"repository": "fongap-labs/private-fixture", "path": PRIVATE_REF_WORKFLOW, "sha256": "main"}]}),
        ] {
            assert!(resolve_native_ref_enrollment(
                &invalid,
                "fongap-labs/private-fixture",
                "true",
                "run-central-ci-ref",
                "0"
            )
            .is_err());
        }
        for malformed in ["invalid/repo/path", "../bad", "owner/..", "./bad", "owner/."] {
            assert!(resolve_native_ref_enrollment(
                &json!({"schema_version": 1, "callers": []}),
                malformed,
                "true",
                "run-central-ci-ref",
                "0"
            )
            .is_err());
        }
    }
}
