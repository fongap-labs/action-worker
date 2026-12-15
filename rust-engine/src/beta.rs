//! Shared immutable Beta source proof. Channel-specific authorization remains
//! with each caller.

use serde_json::Value;

use crate::ci_evidence::GateContract;
use crate::github::GithubRead;
use crate::policy::{branch_names, PolicyError, PolicyResult};
use crate::status::StatusAuthority;

pub fn beta_release_mode(policy: &Value) -> PolicyResult<&'static str> {
    let object = policy
        .as_object()
        .filter(|object| {
            object.get("schema_version").and_then(Value::as_i64) == Some(1)
                && object.len() == 2
        })
        .ok_or_else(|| PolicyError::new("Invalid Beta release activation policy.", 65))?;
    match object.get("mode").and_then(Value::as_str) {
        Some("closed") => Ok("closed"),
        Some("prepare") => Ok("prepare"),
        Some("automatic") => Ok("automatic"),
        _ => Err(PolicyError::new(
            "Invalid Beta release activation policy.",
            65,
        )),
    }
}

/// Derive source and target eligibility from existing central grants.
pub fn beta_release_candidate(
    repository: &str,
    repository_policy: &Value,
    control_repository: &str,
) -> bool {
    let managed = repository
        .strip_prefix("fongap-labs/")
        .is_some_and(|name| {
            !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        });
    managed
        && repository != control_repository
        && crate::policy::has_repository_capability(repository_policy, repository, "pr")
        && crate::policy::has_repository_capability(repository_policy, repository, "release-source")
        && crate::policy::has_repository_capability(repository_policy, repository, "release-target")
}

pub fn beta_release_enabled(
    policy: &Value,
    repository: &str,
    repository_policy: &Value,
    control_repository: &str,
    target_repository: &str,
) -> PolicyResult<bool> {
    Ok(beta_release_mode(policy)? == "automatic"
        && repository.starts_with("fongap-labs/")
        && repository != control_repository
        && crate::policy::has_repository_capability(repository_policy, repository, "pr")
        && crate::policy::has_repository_capability(repository_policy, repository, "release-source")
        && beta_release_candidate(target_repository, repository_policy, control_repository))
}

#[allow(clippy::too_many_arguments)]
pub fn verify_current_beta_source(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    control_repository: &str,
    check_channel: Option<&dyn Fn() -> PolicyResult<()>>,
    is_private_allowed: bool,
    branch: &str,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    if !crate::is_repository_name(repository)
        || !crate::is_repository_name(control_repository)
        || !crate::is_full_sha(sha)
        || repository.eq_ignore_ascii_case(control_repository)
    {
        return Err(PolicyError::new("Invalid Beta source identity.", 65));
    }
    if names.role_of(branch) != Some("beta") {
        return Err(PolicyError::new(
            "Beta source must use the managed beta branch.",
            77,
        ));
    }
    let source = reader
        .get(&format!("repos/{repository}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let private = source.get("private").and_then(Value::as_bool);
    if !source.is_object()
        || (private != Some(false) && !(is_private_allowed && private == Some(true)))
        || source.get("full_name").and_then(Value::as_str) != Some(repository)
        || source.get("default_branch").and_then(Value::as_str) != Some(names.stable.as_str())
    {
        return Err(PolicyError::new(
            if is_private_allowed {
                "Beta source requires an authorized managed repository."
            } else {
                "Beta source requires a public managed repository."
            },
            75,
        ));
    }
    let assert_current = || -> PolicyResult<()> {
        let head = reader
            .get(&format!("repos/{repository}/commits/{branch}"))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        if head.get("sha").and_then(Value::as_str) != Some(sha) {
            return Err(PolicyError::new(
                format!("Beta source is no longer the current {branch} HEAD."),
                75,
            ));
        }
        Ok(())
    };
    assert_current()?;
    if let Some(check_channel) = check_channel {
        check_channel()?;
    }
    let statuses = reader
        .get(&format!("repos/{repository}/commits/{sha}/status"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let context = contract
        .contexts
        .get("beta")
        .and_then(|contexts| contexts.get("ci_evidence"))
        .cloned()
        .ok_or_else(|| PolicyError::new("Invalid gate contract.", 65))?;
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = crate::ci_evidence::VerifiedCiEvidenceOptions {
        control_repository,
        target_repository: repository,
        target_sha: sha,
        workflow_paths: &workflow_paths,
        ..Default::default()
    };
    if !crate::ci_evidence::has_verified_control_status(
        reader,
        &statuses,
        &context,
        &options,
        contract,
        branch_policy,
        authority,
        &mut |_| {},
    )? {
        return Err(PolicyError::new(
            "Beta branch lacks verified central CI evidence.",
            75,
        ));
    }
    assert_current()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{Migration, StatusAuthority};
    use serde_json::json;

    struct Reader;
    impl GithubRead for Reader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            Err(crate::github::GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn authority() -> StatusAuthority {
        StatusAuthority::new(
            Migration::from_policy(&json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        )
    }

    #[test]
    fn beta_source_identity_and_branch_are_enforced_before_reads() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let contract = GateContract::default();
        let sha = "a".repeat(40);
        for (repository, control, branch, code) in [
            ("invalid", "fongap-labs/action-worker", "next", 65),
            ("fongap-labs/example", "fongap-labs/example", "next", 65),
            ("fongap-labs/example", "fongap-labs/action-worker", "main", 77),
        ] {
            assert_eq!(
                verify_current_beta_source(
                    &Reader,
                    repository,
                    &sha,
                    control,
                    None,
                    false,
                    branch,
                    &contract,
                    &policy,
                    &authority()
                )
                .unwrap_err()
                .code,
                code
            );
        }
    }
}
