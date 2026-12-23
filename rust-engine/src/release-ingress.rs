//! Release build ingress: resolves the request of one manual or dispatched release.

use serde_json::{json, Value};

use crate::github::GithubRead;
use crate::policy::{
    assert_default_publication_branch, assert_release_version, parse_branch_policy,
    validate_repository_capability, PolicyError, PolicyResult,
};
use crate::release::{
    normalize_release_version, parse_release_build_request, resolve_release_build_product,
    ReleaseBuildRequest,
};

pub fn source_repository_visibility(value: &Value) -> PolicyResult<bool> {
    value
        .get("private")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            PolicyError::new("Release source repository visibility is unavailable.", 65)
        })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngressResult {
    pub request: ReleaseBuildRequest,
    pub request_json: Value,
    pub is_private: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_manual_release_build(
    repository: &str,
    requested_version_raw: &str,
    policy: &Value,
    reader: &dyn GithubRead,
    run_id: &str,
    run_attempt: &str,
    product: &str,
    source_branch: &str,
    branch_policy: &Value,
    contract: &Value,
) -> PolicyResult<IngressResult> {
    validate_repository_capability(repository, policy, "release-source")?;
    let repo = reader
        .get(&format!("repos/{repository}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    if !repo.is_object() {
        return Err(PolicyError::new("GitHub repository response is invalid.", 65));
    }
    let is_private = source_repository_visibility(&repo)?;
    let live_default_branch = repo.get("default_branch").and_then(Value::as_str).unwrap_or("");
    assert_default_publication_branch(branch_policy, repository, live_default_branch)?;
    let parsed = parse_branch_policy(branch_policy)?;
    let source_branch = if source_branch.is_empty() {
        live_default_branch
    } else {
        source_branch
    };
    let record = parsed
        .get(repository, source_branch)
        .ok_or_else(|| PolicyError::new("Invalid release source branch.", 64))?;
    let is_beta_source = requested_version_raw.contains("-beta.") || record.is_beta_only();
    if is_beta_source
        && (repo.get("private").and_then(Value::as_bool).is_none()
            || requested_version_raw.trim().is_empty())
    {
        return Err(PolicyError::new(
            "Beta build requires known source visibility and an explicit version.",
            65,
        ));
    }
    if !requested_version_raw.starts_with('v') {
        return Err(PolicyError::new("An explicit release version with a v prefix is required.", 64));
    }
    let requested_version = normalize_release_version(requested_version_raw)?;
    assert_release_version(
        branch_policy,
        repository,
        source_branch,
        &requested_version,
        requested_version.contains("-beta."),
    )?;
    crate::policy::assert_release_route_version(branch_policy, repository, source_branch, &requested_version)?;
    let commit = reader
        .get(&format!("repos/{repository}/commits/{source_branch}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let source_sha = commit.get("sha").and_then(Value::as_str).unwrap_or("");
    let request_id = format!(
        "manual:{}:{run_id}:{run_attempt}",
        repository.replace('/', "-")
    );
    let mut request = json!({
        "schema_version": "1",
        "request_id": request_id,
        "source_repository": repository,
        "source_sha": source_sha,
        "requested_version": requested_version
    });
    request["source_branch"] = json!(source_branch);
    if !product.is_empty() {
        request["product"] = json!(product);
    }
    let parsed = parse_release_build_request(&request, branch_policy)?;
    resolve_release_build_product(reader, &parsed, contract)?;
    Ok(IngressResult {
        request: parse_release_build_request(&request, branch_policy)?,
        request_json: request,
        is_private,
    })
}

pub fn resolve_ingress(
    reader: &dyn GithubRead,
    policy: &Value,
    branch_policy: &Value,
    contract: &Value,
) -> PolicyResult<IngressResult> {
    let event_name = std::env::var("GITHUB_EVENT_NAME").unwrap_or_default();
    if event_name == "repository_dispatch" {
        let payload: Value = serde_json::from_str(
            &std::env::var("RELEASE_DISPATCH_JSON").unwrap_or_default(),
        )
        .map_err(|_| {
            PolicyError::new("Release build dispatch payload must be valid JSON.", 64)
        })?;
        let request = parse_release_build_request(&payload, branch_policy)?;
        let source_repository = request.source_repository.clone();
        let repository = reader
            .get(&format!("repos/{source_repository}"))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let default_branch = repository
            .get("default_branch")
            .and_then(Value::as_str)
            .unwrap_or("");
        assert_default_publication_branch(branch_policy, &source_repository, default_branch)?;
        assert_release_version(
            branch_policy,
            &source_repository,
            &request.branch,
            &request.requested_version,
            request.requested_version.contains("-beta."),
        )?;
        return Ok(IngressResult {
            request,
            request_json: payload,
            is_private: source_repository_visibility(&repository)?,
        });
    }
    if event_name == "workflow_dispatch" {
        let repository = std::env::var("RELEASE_SOURCE_REPOSITORY").unwrap_or_default();
        // An omitted source branch means the live repository default branch,
        // resolved from GitHub metadata inside resolve_manual_release_build.
        let branch = std::env::var("RELEASE_SOURCE_BRANCH").unwrap_or_default();
        return resolve_manual_release_build(
            &repository,
            &std::env::var("RELEASE_REQUESTED_VERSION").unwrap_or_default(),
            policy,
            reader,
            &std::env::var("GITHUB_RUN_ID").unwrap_or_default(),
            &std::env::var("GITHUB_RUN_ATTEMPT").unwrap_or_else(|_| "1".to_string()),
            &std::env::var("RELEASE_PRODUCT").unwrap_or_default(),
            &branch,
            branch_policy,
            contract,
        );
    }
    Err(PolicyError::new(
        format!("Unsupported release ingress event: {event_name}."),
        64,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct Reader(BTreeMap<String, Value>);

    impl GithubRead for Reader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/example": {
                    "release_key": "example",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect next", "template": "protected"}}
                    }
                }
            }
        })
    }

    #[test]
    fn release_ingress_requires_an_explicit_version() {
        let repository = "fongap-labs/example";
        let reader = Reader(BTreeMap::from([(
            format!("repos/{repository}"),
            json!({"private": false, "default_branch": "main"}),
        )]));
        let policy = json!({repository: ["release-source"]});
        let error = resolve_manual_release_build(
            repository, "", &policy, &reader, "1", "1", "", "main",
            &branch_policy(), &json!({}),
        ).unwrap_err();
        assert_eq!(error.code, 64);
        assert_eq!(
            source_repository_visibility(&json!({"private": true})).unwrap(),
            true
        );
        assert!(source_repository_visibility(&json!({})).is_err());
    }

    #[test]
    fn manual_ingress_rejects_beta_without_a_version_or_visibility() {
        let repository = "fongap-labs/example";
        let reader = Reader(BTreeMap::from([(
            format!("repos/{repository}"),
            json!({"private": false, "default_branch": "main"}),
        )]));
        let policy = json!({repository: ["release-source"]});
        let error = resolve_manual_release_build(
            repository,
            "",
            &policy,
            &reader,
            "1",
            "1",
            "",
            "next",
            &branch_policy(),
            &json!({}),
        )
        .unwrap_err();
        assert_eq!(error.code, 65);
    }
}
