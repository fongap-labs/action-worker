//! Release build ingress: resolves the request of one manual or dispatched release.

use serde_json::{json, Value};

use crate::github::GithubRead;
use crate::policy::{
    assert_branch_release_version, assert_stable_publication_branch, branch_names,
    validate_repository_capability, PolicyError, PolicyResult,
};
use crate::release::{
    normalize_release_version, parse_release_build_request, resolve_release_build_product,
    ReleaseBuildRequest,
};
use crate::release_version::{bump_for_changes, load_release_span, next_version, LoadReleaseSpanOptions};

pub const PLUGINS_REPOSITORY: &str = "fongap-labs/plugins";

pub fn source_repository_visibility(value: &Value) -> PolicyResult<bool> {
    value
        .get("private")
        .and_then(Value::as_bool)
        .ok_or_else(|| {
            PolicyError::new("Release source repository visibility is unavailable.", 65)
        })
}

/// The shared plugins repository never derives release versions from commits,
/// tags or source manifests. Only a human workflow_dispatch with an explicit
/// version may initiate a release.
pub fn enforce_plugins_manual_version(
    repository: &str,
    entered_version: &str,
    event_name: &str,
) -> PolicyResult<()> {
    if repository != PLUGINS_REPOSITORY {
        return Ok(());
    }
    if event_name != "workflow_dispatch" {
        return Err(PolicyError::new(
            "plugins repository releases require manual workflow_dispatch; automated release dispatch is disabled.",
            65,
        ));
    }
    if entered_version.trim().is_empty() {
        return Err(PolicyError::new(
            "plugins requested_version is required for manual releases; no automatic version calculation.",
            65,
        ));
    }
    Ok(())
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
    enforce_plugins_manual_version(repository, requested_version_raw, "workflow_dispatch")?;
    validate_repository_capability(repository, policy, "release-source")?;
    let repo = reader
        .get(&format!("repos/{repository}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    if !repo.is_object() {
        return Err(PolicyError::new("GitHub repository response is invalid.", 65));
    }
    let is_private = source_repository_visibility(&repo)?;
    let default_branch = repo.get("default_branch").and_then(Value::as_str).unwrap_or("");
    assert_stable_publication_branch(branch_policy, default_branch)?;
    let names = branch_names(branch_policy)?;
    let source_role = names.role_of(source_branch);
    if source_role.is_none() {
        return Err(PolicyError::new("Invalid release source branch.", 64));
    }
    if source_role != Some("stable") && source_role != Some("beta") {
        return Err(PolicyError::new(
            "Release builds must use the stable or beta branch.",
            65,
        ));
    }
    let is_beta_source = source_role == Some("beta");
    if is_beta_source
        && (repo.get("private").and_then(Value::as_bool).is_none()
            || requested_version_raw.trim().is_empty())
    {
        return Err(PolicyError::new(
            "Beta build requires known source visibility and an explicit version.",
            65,
        ));
    }
    if !requested_version_raw.is_empty() {
        assert_branch_release_version(
            branch_policy,
            source_branch,
            &normalize_release_version(requested_version_raw)?,
            is_beta_source,
        )?;
    }
    let commit = reader
        .get(&format!("repos/{repository}/commits/{source_branch}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let source_sha = commit.get("sha").and_then(Value::as_str).unwrap_or("");
    let request_id = format!(
        "manual:{}:{run_id}:{run_attempt}",
        repository.replace('/', "-")
    );
    let requested_version = if requested_version_raw.is_empty() {
        "0.0.0".to_string()
    } else {
        normalize_release_version(requested_version_raw)?
    };
    let mut request = json!({
        "schema_version": "1",
        "request_id": request_id,
        "source_repository": repository,
        "source_sha": source_sha,
        "requested_version": requested_version
    });
    if is_beta_source {
        request["source_branch"] = json!(source_branch);
    }
    if !product.is_empty() {
        request["product"] = json!(product);
    }
    let product_resolution = resolve_release_build_product(reader, &{
        // Product resolution reads only the manifest; the placeholder version is
        // replaced before the request is parsed.
        let provisional = parse_release_build_request(&request, branch_policy)?;
        provisional
    }, contract)?;
    let manifest = product_resolution.manifest;
    if requested_version_raw.is_empty() {
        let span = load_release_span(
            reader,
            &LoadReleaseSpanOptions {
                target_repository: &manifest.target_repository,
                source_repository: repository,
                source_sha,
                default_branch,
                release_key: &manifest.release_key,
                root: manifest.root.as_deref().unwrap_or(""),
                files_for_commit: None,
            },
        )?;
        let bump = bump_for_changes(&span.changes)?.ok_or_else(|| {
            let base = match &span.base_version {
                Some(version) => format!("release {}-v{version}", manifest.release_key),
                None => "the first release".to_string(),
            };
            PolicyError::new(
                format!(
                    "::error::No release-worthy Conventional Commits since {base}. Cut a change or enter an explicit requested_version."
                ),
                65,
            )
        })?;
        request["requested_version"] =
            json!(next_version(span.base_version.as_deref(), bump)?);
    }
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
        enforce_plugins_manual_version(
            &request.source_repository,
            &request.requested_version,
            &event_name,
        )?;
        let names = branch_names(branch_policy)?;
        assert_stable_publication_branch(branch_policy, &names.stable)?;
        assert_branch_release_version(
            branch_policy,
            &names.stable,
            &request.requested_version,
            false,
        )?;
        let repository = reader
            .get(&format!("repos/{}", request.source_repository))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let default_branch = repository
            .get("default_branch")
            .and_then(Value::as_str)
            .unwrap_or("");
        assert_stable_publication_branch(branch_policy, default_branch)?;
        return Ok(IngressResult {
            request,
            request_json: payload,
            is_private: source_repository_visibility(&repository)?,
        });
    }
    if event_name == "workflow_dispatch" {
        let names = branch_names(branch_policy)?;
        let branch = std::env::var("RELEASE_SOURCE_BRANCH")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or(names.stable);
        return resolve_manual_release_build(
            &std::env::var("RELEASE_SOURCE_REPOSITORY").unwrap_or_default(),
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
        json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}})
    }

    #[test]
    fn plugins_require_a_manual_explicit_version() {
        assert!(enforce_plugins_manual_version(PLUGINS_REPOSITORY, "1.2.3", "workflow_dispatch").is_ok());
        assert!(enforce_plugins_manual_version(PLUGINS_REPOSITORY, "1.2.3", "repository_dispatch").is_err());
        assert!(enforce_plugins_manual_version(PLUGINS_REPOSITORY, "  ", "workflow_dispatch").is_err());
        assert!(enforce_plugins_manual_version("fongap-labs/other", "", "repository_dispatch").is_ok());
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
