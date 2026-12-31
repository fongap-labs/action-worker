//! Shared immutable Beta source proof. Channel-specific authorization remains
//! with each caller.

use serde_json::Value;

use crate::ci_evidence::GateContract;
use crate::github::GithubRead;
use crate::policy::{parse_branch_policy, PolicyError, PolicyResult};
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
    let parsed = parse_branch_policy(branch_policy)?;
    if !crate::is_repository_name(repository)
        || !crate::is_repository_name(control_repository)
        || !crate::is_full_sha(sha)
        || repository.eq_ignore_ascii_case(control_repository)
    {
        return Err(PolicyError::new("Invalid Beta source identity.", 65));
    }
    if !parsed
        .get(repository, branch)
        .is_some_and(|record| record.supports("beta"))
    {
        return Err(PolicyError::new(
            "Beta source must use the managed beta branch.",
            77,
        ));
    }
    let source = reader
        .get(&format!("repos/{repository}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let private = source.get("private").and_then(Value::as_bool);
    let live_default = source
        .get("default_branch")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !source.is_object()
        || (private != Some(false) && !(is_private_allowed && private == Some(true)))
        || source.get("full_name").and_then(Value::as_str) != Some(repository)
        || !parsed.is_governed(repository, live_default)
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
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = crate::ci_evidence::VerifiedCiEvidenceOptions {
        control_repository,
        target_repository: repository,
        target_sha: sha,
        expected_branch: Some(branch),
        workflow_paths: &workflow_paths,
        ..Default::default()
    };
    if !crate::ci_evidence::has_verified_ci_evidence_with_queue_fallback(
        reader,
        &statuses,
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

/// GitHub App contents permissions are repository-wide. Non-Beta tags require
/// live protection.
/// Match formalTagPatterns in scripts/beta-release-authorization.ts, including
/// unprefixed CI-only records. The parser enforces unique nonempty release IDs.
fn protects_formal_tags(
    value: &Value,
    repository: &str,
    policy: &crate::policy::BranchPolicy,
) -> bool {
    let branches = policy.repository_branches(repository);
    if branches.is_empty() {
        return false;
    }
    let mut expected_include = Vec::new();
    let mut expected_exclude = Vec::new();
    let mut unprefixed = false;
    for record in branches {
        let id = &record.release_id;
        if id.is_empty() {
            unprefixed = true;
        } else {
            expected_include.push(format!("refs/tags/{id}-v*"));
            expected_exclude.push(format!("refs/tags/{id}-v*-beta.*"));
        }
    }
    if unprefixed {
        expected_include = vec!["refs/tags/**".to_owned()];
        expected_exclude.extend([
            "refs/tags/v*-beta.*".to_owned(),
            "refs/tags/*-v*-beta.*".to_owned(),
        ]);
    }
    let conditions = value.get("conditions").unwrap_or(&Value::Null);
    let ref_name = conditions.get("ref_name").unwrap_or(&Value::Null);
    let include = ref_name.get("include").cloned().unwrap_or(Value::Null);
    let exclude = ref_name.get("exclude").cloned().unwrap_or(Value::Null);
    let bypass = value.get("bypass_actors").and_then(Value::as_array);
    if !value.is_object()
        || value.get("target").and_then(Value::as_str) != Some("tag")
        || value.get("enforcement").and_then(Value::as_str) != Some("active")
        || !conditions.is_object()
        || !ref_name.is_object()
        || include != Value::from(expected_include)
        || exclude != Value::from(expected_exclude)
        || !value.get("rules").is_some_and(Value::is_array)
        || bypass.map(Vec::len) != Some(1)
    {
        return false;
    }
    let empty = Vec::new();
    let actor = &bypass.unwrap_or(&empty)[0];
    if actor.get("actor_type").and_then(Value::as_str) != Some("Integration")
        || actor.get("actor_id").and_then(Value::as_i64) != Some(5_609_149)
        || actor.get("bypass_mode").and_then(Value::as_str) != Some("always")
    {
        return false;
    }
    let types: Vec<&str> = value
        .get("rules")
        .and_then(Value::as_array)
        .map(|rules| {
            rules
                .iter()
                .filter_map(|rule| rule.get("type").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    ["creation", "update", "deletion"]
        .iter()
        .all(|required| types.contains(required))
}

pub fn assert_beta_producer(
    request: &Value,
    run: &Value,
    control_repository: &str,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let parsed = parse_branch_policy(branch_policy)?;
    let source_branch = request.get("source_branch").and_then(Value::as_str);
    let artifact_repository = request
        .get("artifact_repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    let source_repository = request
        .get("source_repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    let artifact_run_id = request.get("artifact_run_id").and_then(Value::as_u64);
    let request_id = request.get("request_id").and_then(Value::as_str).unwrap_or("");
    let run_id = run.get("id").and_then(Value::as_u64);
    let run_attempt = run.get("run_attempt").and_then(Value::as_u64);
    let control_default = parsed.default_branch(control_repository).unwrap_or("");
    if source_branch.is_none_or(|branch| {
        !parsed
            .get(source_repository, branch)
            .is_some_and(|record| record.supports("beta"))
    })
        || artifact_repository != control_repository
        || source_repository == control_repository
        || !run.is_object()
        || run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(control_repository)
        || run_id.is_none()
        || run_id != artifact_run_id
        || run.get("path").and_then(Value::as_str) != Some(".github/workflows/release-app.yml")
        || run.get("event").and_then(Value::as_str) != Some("workflow_dispatch")
        || run.get("head_branch").and_then(Value::as_str) != Some(control_default)
        || run.get("status").and_then(Value::as_str) != Some("completed")
        || run.get("conclusion").and_then(Value::as_str) != Some("success")
        || run_attempt.is_none()
        || request_id
            != format!(
                "release-build-{}-{}",
                run_id.unwrap_or(0),
                run_attempt.unwrap_or(0)
            )
    {
        return Err(PolicyError::new(
            "Beta publication requires the exact successful central beta build.",
            75,
        ));
    }
    Ok(())
}

/// Read the same live rule for preparation diagnostics and actual publication.
pub fn assert_formal_tag_protection(
    reader: &dyn GithubRead,
    repository: &str,
    policy: &crate::policy::BranchPolicy,
) -> PolicyResult<()> {
    let listing = reader
        .get(&format!(
            "repos/{repository}/rulesets?includes_parents=false&per_page=100"
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let rules: Vec<&Value> = listing
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|rule| rule.get("name").and_then(Value::as_str) == Some("Protect Formal Tags"))
                .collect()
        })
        .unwrap_or_default();
    let id = rules
        .first()
        .and_then(|rule| rule.get("id"))
        .and_then(Value::as_u64);
    if rules.len() != 1 || id.is_none() || !rules[0].is_object() {
        return Err(PolicyError::new(
            "Beta publication requires exactly one Protect Formal Tags ruleset with an ID.",
            75,
        ));
    }
    let detail = reader
        .get(&format!(
            "repos/{repository}/rulesets/{}?includes_parents=false",
            id.unwrap_or(0)
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    if !protects_formal_tags(&detail, repository, policy) {
        return Err(PolicyError::new(
            "Live formal tag protection does not match the target namespaces, enforcement, rules or App bypass policy.",
            75,
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn verify_beta_release_source(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    branch: &str,
    control_repository: &str,
    policy: &Value,
    repository_policy: &Value,
    target_repository: &str,
    branch_policy: &Value,
    contract: &GateContract,
    authority: &StatusAuthority,
) -> PolicyResult<()> {
    if !beta_release_enabled(
        policy,
        repository,
        repository_policy,
        control_repository,
        target_repository,
    )? {
        return Err(PolicyError::new(
            "Beta publication is disabled for this repository.",
            75,
        ));
    }
    let parsed = parse_branch_policy(branch_policy)?;
    let check_channel = || assert_formal_tag_protection(reader, target_repository, &parsed);
    verify_current_beta_source(
        reader,
        repository,
        sha,
        control_repository,
        Some(&check_channel),
        true,
        branch,
        contract,
        branch_policy,
        authority,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{Migration, StatusAuthority};
    use serde_json::json;

    #[test]
    fn formal_tags_follow_target_namespaces_without_relaxing_protection() {
        let repo = "fongap-labs/example";
        let mut config = json!({"schema_version":2,"repositories":{(repo):{
            "default_branch":"main", "release_key":"example",
            "governed_branches":{
                "main":{"line_id":"main","release_id":"example","channels":["stable","beta"],
                        "ruleset":{"name":"Protect main","template":"protected"}},
                "tools":{"line_id":"tools","release_id":"","ci_only":true,"channels":[],
                         "ruleset":{"name":"Protect tools","template":"protected"}}
            }
        }}});
        let policy = parse_branch_policy(&config).unwrap();
        let mut rule = json!({
            "target":"tag","enforcement":"active",
            "conditions":{"ref_name":{"include":["refs/tags/**"],
                "exclude":["refs/tags/example-v*-beta.*","refs/tags/v*-beta.*","refs/tags/*-v*-beta.*"]}},
            "bypass_actors":[{"actor_type":"Integration","actor_id":5609149,"bypass_mode":"always"}],
            "rules":[{"type":"creation"},{"type":"update"},{"type":"deletion"}]
        });
        assert!(protects_formal_tags(&rule, repo, &policy));
        assert!(!protects_formal_tags(&rule, "fongap-labs/unknown", &policy));
        for path in [
            "/enforcement",
            "/rules/1/type",
            "/bypass_actors/0/actor_id",
            "/conditions/ref_name/exclude/0",
            "/conditions/ref_name/include/0",
        ] {
            let mut invalid = rule.clone();
            *invalid.pointer_mut(path).unwrap() = json!("unexpected");
            assert!(!protects_formal_tags(&invalid, repo, &policy));
        }
        let records = &mut config["repositories"][repo]["governed_branches"];
        records.as_object_mut().unwrap().remove("tools");
        let prefixed = parse_branch_policy(&config).unwrap();
        assert!(!protects_formal_tags(&rule, repo, &prefixed));
        rule["conditions"]["ref_name"] = json!({"include":["refs/tags/example-v*"],
                                               "exclude":["refs/tags/example-v*-beta.*"]});
        assert!(protects_formal_tags(&rule, repo, &prefixed));
        config["repositories"][repo]["governed_branches"]["main"]["release_id"] = json!("");
        rule["conditions"]["ref_name"] = json!({"include":["refs/tags/**"],
            "exclude":["refs/tags/v*-beta.*","refs/tags/*-v*-beta.*"]});
        assert!(protects_formal_tags(
            &rule,
            repo,
            &parse_branch_policy(&config).unwrap()
        ));
        assert!(!protects_formal_tags(&rule, repo, &policy));
    }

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
        let policy = json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/action-worker": {
                    "release_key": "action-worker",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect next", "template": "protected"}}
                    }
                },
                "fongap-labs/example": {
                    "release_key": "example",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect example main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect example next", "template": "protected"}}
                    }
                }
            }
        });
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
