//! Release target resolution from an approved artifact and repository policy.

use serde_json::Value;

use crate::policy::{
    assert_default_publication_branch, assert_release_tag, parse_branch_policy,
    resolve_github_api_scope, validate_repository_capability, PolicyError, PolicyResult,
};
use crate::release::{validate_release, validate_release_provenance};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseTarget {
    pub owner: String,
    pub repository_name: String,
    pub target_repository: String,
}

pub fn release_target_from_artifact(
    request: &Value,
    manifest: &Value,
    provenance: &Value,
    policy: &Value,
    control_repository: &str,
    branch_policy: &Value,
) -> PolicyResult<ReleaseTarget> {
    validate_release(request, None, policy, branch_policy)?;
    validate_release_provenance(request, provenance, branch_policy)?;
    let target = manifest
        .get("target_repository")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PolicyError::new("::error::Release manifest has no target repository.", 65)
        })?;
    let release_key = manifest.get("release_key").and_then(Value::as_str).unwrap_or("");
    let version = manifest.get("version").and_then(Value::as_str).unwrap_or("");
    let source_repository = request
        .get("source_repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    let parsed = parse_branch_policy(branch_policy)?;
    let branch = request
        .get("source_branch")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && parsed.is_governed(source_repository, value))
        .map(str::to_string)
        .ok_or_else(|| PolicyError::new("Release source branch is not governed.", 65))?;
    assert_release_tag(
        branch_policy,
        source_repository,
        &branch,
        release_key,
        version,
        manifest.get("prerelease").and_then(Value::as_bool) == Some(true),
        &format!("v{version}"),
    )?;
    let scope = resolve_github_api_scope(target, control_repository, policy, "release-target")?;
    Ok(ReleaseTarget {
        owner: scope.owner,
        repository_name: scope.repository_name,
        target_repository: target.to_string(),
    })
}

/// The artifact is uploaded before the producing workflow has necessarily
/// finished; an in-progress producer is not a permanent failure.
pub fn wait_for_successful_artifact_run(
    read_run: &dyn Fn() -> PolicyResult<Value>,
    artifact_repository: &str,
    max_attempts: u32,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<()> {
    if max_attempts < 1 {
        return Err(PolicyError::new(
            "::error::Release artifact run poll budget is invalid.",
            64,
        ));
    }
    for attempt in 0..max_attempts {
        let run = read_run()?;
        if !run.is_object()
            || run
                .get("repository")
                .and_then(|repository| repository.get("full_name"))
                .and_then(Value::as_str)
                != Some(artifact_repository)
        {
            return Err(PolicyError::new(
                "::error::Release artifact run repository does not match.",
                75,
            ));
        }
        match run.get("status").and_then(Value::as_str).unwrap_or("") {
            "completed" => {
                if run.get("conclusion").and_then(Value::as_str) != Some("success") {
                    return Err(PolicyError::new(
                        "::error::Release artifact producer run did not succeed.",
                        75,
                    ));
                }
                return Ok(());
            }
            "queued" | "requested" | "waiting" | "pending" | "in_progress" => {}
            _ => {
                return Err(PolicyError::new(
                    "::error::Release artifact producer run status is invalid.",
                    75,
                ))
            }
        }
        if attempt + 1 < max_attempts {
            wait(5_000);
        }
    }
    Err(PolicyError::new(
        "::error::Release artifact producer run did not complete in time.",
        75,
    ))
}

/// The artifact repository must be the release source or the control plane.
pub fn assert_artifact_repository(
    artifact_repository: &str,
    source_repository: &str,
    control_repository: &str,
) -> PolicyResult<()> {
    if artifact_repository != source_repository && artifact_repository != control_repository {
        return Err(PolicyError::new(
            "::error::Release artifact repository is not an approved source.",
            77,
        ));
    }
    Ok(())
}

pub fn assert_stable_publication(
    branch_policy: &Value,
    repository: &str,
    metadata: &Value,
) -> PolicyResult<()> {
    let default_branch = metadata
        .get("default_branch")
        .and_then(Value::as_str)
        .unwrap_or("");
    assert_default_publication_branch(branch_policy, repository, default_branch)
}

pub fn npm_required(
    source_repository: &str,
    target_repository: &str,
    version: &str,
    is_prerelease: bool,
) -> bool {
    source_repository == crate::release::NPM_RELEASE_REPOSITORY
        && target_repository == crate::release::NPM_RELEASE_REPOSITORY
        && crate::release::is_stable_npm_release(version, is_prerelease)
}

#[allow(dead_code)]
fn _capability(policy: &Value, repository: &str) -> PolicyResult<()> {
    validate_repository_capability(repository, policy, "release-target")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/source": {
                    "release_key": "source",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect next", "template": "protected"}}
                    }
                }
            }
        })
    }

    fn policy() -> Value {
        json!({
            "fongap-labs/source": ["release-source"],
            "fongap-labs/target": ["release-target"]
        })
    }

    fn request() -> Value {
        json!({
            "schema_version": "2",
            "request_id": "release:1",
            "requested_version": "1.2.3",
            "source_repository": "fongap-labs/source",
            "source_branch": "main",
            "source_sha": "a".repeat(40),
            "artifact_repository": "fongap-labs/action-worker",
            "artifact_run_id": 123,
            "artifact_name": "release"
        })
    }

    fn manifest() -> Value {
        json!({
            "schema_version": "1",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "version": "1.2.3",
            "assets": [{"name": "example.zip", "sha256": "b".repeat(64)}]
        })
    }

    fn provenance() -> Value {
        let request = request();
        json!({
            "schema_version": "1",
            "source_repository": request["source_repository"],
            "source_branch": request["source_branch"],
            "source_sha": request["source_sha"],
            "artifact_repository": request["artifact_repository"],
            "artifact_run_id": request["artifact_run_id"]
        })
    }

    #[test]
    fn release_targets_bind_the_artifact_and_policy() {
        let target = release_target_from_artifact(
            &request(),
            &manifest(),
            &provenance(),
            &policy(),
            "fongap-labs/action-worker",
            &branch_policy(),
        )
        .unwrap();
        assert_eq!(target.target_repository, "fongap-labs/target");
        assert_eq!(target.repository_name, "target");
        let mut tampered = provenance();
        tampered["source_sha"] = json!("c".repeat(40));
        assert!(release_target_from_artifact(
            &request(),
            &manifest(),
            &tampered,
            &policy(),
            "fongap-labs/action-worker",
            &branch_policy()
        )
        .is_err());
        let mut bad_tag = manifest();
        bad_tag["version"] = json!("1.2.3-beta.1");
        assert!(release_target_from_artifact(
            &request(),
            &bad_tag,
            &provenance(),
            &policy(),
            "fongap-labs/action-worker",
            &branch_policy()
        )
        .is_err());
    }

    #[test]
    fn artifact_runs_are_waited_for_and_validated() {
        let run = |status: &str, conclusion: &str| {
            json!({"repository": {"full_name": "fongap-labs/source"}, "status": status, "conclusion": conclusion})
        };
        let responses = std::cell::RefCell::new(
            vec![run("in_progress", ""), run("completed", "success")].into_iter(),
        );
        let waits = std::cell::Cell::new(0);
        wait_for_successful_artifact_run(
            &|| Ok(responses.borrow_mut().next().unwrap_or(run("completed", "success"))),
            "fongap-labs/source",
            3,
            &mut |_| waits.set(waits.get() + 1),
        )
        .unwrap();
        assert_eq!(waits.get(), 1);
        assert!(wait_for_successful_artifact_run(
            &|| Ok(run("completed", "failure")),
            "fongap-labs/source",
            1,
            &mut |_| {}
        )
        .is_err());
        assert!(wait_for_successful_artifact_run(
            &|| Ok(run("completed", "success")),
            "fongap-labs/other",
            1,
            &mut |_| {}
        )
        .is_err());
        assert!(wait_for_successful_artifact_run(
            &|| Ok(run("completed", "success")),
            "fongap-labs/source",
            0,
            &mut |_| {}
        )
        .is_err());
    }

    #[test]
    fn artifact_identity_and_npm_scope_are_checked() {
        assert!(assert_artifact_repository("fongap-labs/source", "fongap-labs/source", "fongap-labs/action-worker").is_ok());
        assert!(assert_artifact_repository("fongap-labs/action-worker", "fongap-labs/source", "fongap-labs/action-worker").is_ok());
        assert!(assert_artifact_repository("fongap-labs/other", "fongap-labs/source", "fongap-labs/action-worker").is_err());
        assert!(npm_required("fongap-labs/plugins", "fongap-labs/plugins", "1.2.3", false));
        assert!(!npm_required("fongap-labs/plugins", "fongap-labs/plugins", "1.2.3-beta.1", true));
        assert!(!npm_required("fongap-labs/other", "fongap-labs/plugins", "1.2.3", false));
    }
}
