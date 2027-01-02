//! Release target resolution from an approved artifact and repository policy.

use serde_json::Value;

use crate::policy::{
    assert_default_publication_branch, assert_release_tag, assert_release_version, parse_branch_policy, release_tag,
    resolve_github_api_scope, validate_repository_capability, PolicyError, PolicyResult,
};
use crate::release::{validate_release, validate_release_provenance};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseTarget {
    pub owner: String,
    pub repository_name: String,
    pub target_repository: String,
    pub release_tag: String,
}

pub fn release_target_from_artifact(
    request: &Value,
    manifest: &Value,
    provenance: &Value,
    policy: &Value,
    control_repository: &str,
    branch_policy: &Value,
) -> PolicyResult<ReleaseTarget> {
    validate_release(request, Some(manifest), policy, branch_policy)?;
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
    // Ordinary releases retain the frozen branch namespace. The sole scheduled
    // data-release route has its own verified product identity.
    let tag = if is_adfilter_release_request(request) {
        assert_adfilter_manifest(request, manifest)?;
        assert_release_version(branch_policy, source_repository, &branch, version, false)?;
        format!("adfilter-v{version}")
    } else {
        let tag = release_tag(branch_policy, source_repository, &branch, version)?;
        assert_release_tag(
            branch_policy,
            source_repository,
            &branch,
            release_key,
            version,
            manifest.get("prerelease").and_then(Value::as_bool) == Some(true),
            &tag,
        )?;
        tag
    };
    let scope = resolve_github_api_scope(target, control_repository, policy, "release-target")?;
    Ok(ReleaseTarget {
        owner: scope.owner,
        repository_name: scope.repository_name,
        target_repository: target.to_string(),
        release_tag: tag,
    })
}

/// The artifact is uploaded before the producing workflow has necessarily
/// finished; an in-progress producer is not a permanent failure.
pub fn wait_for_successful_artifact_run(
    read_run: &dyn Fn() -> PolicyResult<Value>,
    artifact_repository: &str,
    max_attempts: u32,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<Value> {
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
                return Ok(run);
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

/// Release versions and artifacts come from the central release workflows.
pub fn assert_artifact_repository(
    artifact_repository: &str,
    control_repository: &str,
) -> PolicyResult<()> {
    if control_repository.is_empty() || artifact_repository != control_repository {
        return Err(PolicyError::new(
            "::error::Release artifact repository is not an approved source.",
            77,
        ));
    }
    Ok(())
}

pub fn assert_manual_artifact_producer(
    request: &Value,
    run: &Value,
    control_default_branch: &str,
) -> PolicyResult<()> {
    let request_kind = match run.get("path").and_then(Value::as_str) {
        Some(".github/workflows/release-app.yml") => "release-build",
        Some(".github/workflows/release-tool.yml") => "tool-sync",
        _ => "",
    };
    let run_id = run.get("id").and_then(Value::as_u64).filter(|id| *id > 0);
    let attempt = run.get("run_attempt").and_then(Value::as_u64).filter(|attempt| *attempt > 0);
    if let (Some(id), Some(attempt)) = (run_id, attempt) {
        if !request_kind.is_empty()
            && !control_default_branch.is_empty()
            && run.get("head_branch").and_then(Value::as_str) == Some(control_default_branch)
            && run.get("event").and_then(Value::as_str) == Some("workflow_dispatch")
            && run.pointer("/actor/type").and_then(Value::as_str) == Some("User")
            && request.get("artifact_run_id").and_then(Value::as_u64) == Some(id)
            && request.get("request_id").and_then(Value::as_str)
                == Some(format!("{request_kind}-{id}-{attempt}").as_str())
        {
            return Ok(());
        }
    }
    Err(PolicyError::new(
        "Release publication requires a central release workflow manually dispatched by a user.",
        77,
    ))
}

const ADFILTER_DISTRIBUTION: &str = "fongap-labs/external-vault";

pub fn is_adfilter_release_request(request: &Value) -> bool {
    request.get("request_id").and_then(Value::as_str)
        .is_some_and(|value| value.starts_with("adfilter-task-"))
}

fn adfilter_release_error() -> PolicyError {
    PolicyError::new("AdFilter release source, date, artifact or protected producer is invalid.", 77)
}

fn adfilter_date(version: &str) -> Option<String> {
    let parts = version.split('.').collect::<Vec<_>>();
    if parts.len() != 3 { return None; }
    let year = parts[0].parse::<u32>().ok()?;
    let month = parts[1].parse::<u32>().ok()?;
    let day = parts[2].parse::<u32>().ok()?;
    if !(2000..=9999).contains(&year) || !(1..=12).contains(&month)
        || format!("{year}.{month}.{day}") != version { return None; }
    let max_day = match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    };
    if !(1..=max_day).contains(&day) { return None; }
    Some(format!("{year:04}{month:02}{day:02}"))
}

/// The public, immutable distribution commit must contain the exact manifest.
/// The protected task workflow is separately verified before a write token is minted.
pub fn assert_adfilter_manifest(request: &Value, manifest: &Value) -> PolicyResult<()> {
    let version = request.get("requested_version").and_then(Value::as_str).unwrap_or("");
    let date = adfilter_date(version).ok_or_else(adfilter_release_error)?;
    let assets = manifest.get("assets").and_then(Value::as_array)
        .ok_or_else(adfilter_release_error)?;
    let mut names: Vec<&str> = assets.iter()
        .filter_map(|asset| asset.get("name").and_then(Value::as_str)).collect();
    names.sort_unstable();
    if !is_adfilter_release_request(request)
        || request.get("source_repository").and_then(Value::as_str) != Some(ADFILTER_DISTRIBUTION)
        || request.get("source_branch").and_then(Value::as_str) != Some("main")
        || manifest.get("target_repository").and_then(Value::as_str) != Some(ADFILTER_DISTRIBUTION)
        || manifest.get("release_key").and_then(Value::as_str) != Some("adfilter")
        || manifest.get("version").and_then(Value::as_str) != Some(version)
        || manifest.get("prerelease").and_then(Value::as_bool) != Some(false)
        || manifest.get("release_name").and_then(Value::as_str) != Some(format!("AdFilter {date}").as_str())
        || manifest.pointer("/license/expression").and_then(Value::as_str) != Some("GPL-3.0-only")
        || manifest.pointer("/license/file").and_then(Value::as_str) != Some("LICENSE")
        || names.as_slice() != &["LICENSE", "THIRD_PARTY_NOTICES.md", "adfilter.txt", "adfilter.txt.license"]
        || assets.len() != names.len()
        || manifest.get("changelog_entries").is_some()
        || manifest.get("release_notes").and_then(Value::as_str).is_none_or(str::is_empty)
    {
        return Err(adfilter_release_error());
    }
    Ok(())
}

pub fn assert_adfilter_manifest_binding(
    request: &Value, manifest: &Value, expected: &Value,
) -> PolicyResult<()> {
    assert_adfilter_manifest(request, manifest)?;
    if manifest != expected {
        return Err(PolicyError::new("AdFilter artifact differs from the immutable public release manifest.", 65));
    }
    Ok(())
}

pub fn assert_adfilter_artifact_producer(
    request: &Value,
    run: &Value,
    jobs: &Value,
    control_default_branch: &str,
) -> PolicyResult<()> {
    let id = run.get("id").and_then(Value::as_u64).filter(|id| *id > 0)
        .ok_or_else(adfilter_release_error)?;
    let attempt = run.get("run_attempt").and_then(Value::as_u64).filter(|attempt| *attempt > 0)
        .ok_or_else(adfilter_release_error)?;
    let head_sha = run.get("head_sha").and_then(Value::as_str).unwrap_or("");
    if !is_adfilter_release_request(request)
        || !crate::is_full_sha(head_sha)
        || control_default_branch.is_empty()
        || run.get("head_branch").and_then(Value::as_str) != Some(control_default_branch)
        || run.get("path").and_then(Value::as_str) != Some(".github/workflows/handle-task-dispatch.yml")
        || run.get("event").and_then(Value::as_str) != Some("repository_dispatch")
        || run.pointer("/actor/type").and_then(Value::as_str) != Some("Bot")
        || run.get("status").and_then(Value::as_str) != Some("completed")
        || run.get("conclusion").and_then(Value::as_str) != Some("success")
        || request.get("artifact_run_id").and_then(Value::as_u64) != Some(id)
        || request.get("request_id").and_then(Value::as_str) != Some(format!("adfilter-task-{id}-{attempt}").as_str())
        || request.get("artifact_name").and_then(Value::as_str) != Some(format!("adfilter-release-{id}-{attempt}").as_str())
        || request.get("source_repository").and_then(Value::as_str) != Some(ADFILTER_DISTRIBUTION)
        || request.get("source_branch").and_then(Value::as_str) != Some("main")
    {
        return Err(adfilter_release_error());
    }
    let rows = jobs.get("jobs").and_then(Value::as_array).ok_or_else(adfilter_release_error)?;
    if jobs.get("total_count").and_then(Value::as_u64) != Some(rows.len() as u64) {
        return Err(adfilter_release_error());
    }
    let publishers: Vec<&Value> = rows.iter().filter(|job|
        job.get("name").and_then(Value::as_str) == Some("Governed task publication")
    ).collect();
    if publishers.len() != 1 { return Err(adfilter_release_error()); }
    let publisher = publishers[0];
    if publisher.get("run_id").and_then(Value::as_u64) != Some(id)
        || publisher.get("run_attempt").and_then(Value::as_u64) != Some(attempt)
        || publisher.get("head_sha").and_then(Value::as_str) != Some(head_sha)
        || publisher.get("head_branch").and_then(Value::as_str) != Some(control_default_branch)
        || publisher.get("status").and_then(Value::as_str) != Some("completed")
        || publisher.get("conclusion").and_then(Value::as_str) != Some("success")
    {
        return Err(adfilter_release_error());
    }
    let steps = publisher.get("steps").and_then(Value::as_array).ok_or_else(adfilter_release_error)?;
    for name in ["Prepare verified AdFilter release", "Enforce AdFilter release privacy gate",
        "Upload verified AdFilter release", "Dispatch verified AdFilter release"] {
        let found: Vec<&Value> = steps.iter().filter(|step|
            step.get("name").and_then(Value::as_str) == Some(name)
        ).collect();
        if found.len() != 1 || found[0].get("conclusion").and_then(Value::as_str) != Some("success") {
            return Err(adfilter_release_error());
        }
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
        provenance_for(&request())
    }

    fn provenance_for(request: &Value) -> Value {
        json!({
            "schema_version": "1",
            "source_repository": request["source_repository"],
            "source_branch": request["source_branch"],
            "source_sha": request["source_sha"],
            "artifact_repository": request["artifact_repository"],
            "artifact_run_id": request["artifact_run_id"]
        })
    }

    fn adfilter_request() -> Value {
        let mut request = request();
        request["source_repository"] = json!(ADFILTER_DISTRIBUTION);
        request["source_branch"] = json!("main");
        request["requested_version"] = json!("2027.1.2");
        request["request_id"] = json!("adfilter-task-123-1");
        request["artifact_name"] = json!("adfilter-release-123-1");
        request["artifact_run_id"] = json!(123);
        request
    }

    fn adfilter_manifest() -> Value {
        let assets = ["adfilter.txt", "LICENSE", "adfilter.txt.license", "THIRD_PARTY_NOTICES.md"]
            .iter().map(|name| json!({"name":name, "sha256":"a".repeat(64)})).collect::<Vec<_>>();
        json!({
            "schema_version": "1",
            "target_repository": ADFILTER_DISTRIBUTION,
            "release_key": "adfilter",
            "version": "2027.1.2",
            "release_name": "AdFilter 20270102",
            "release_notes": "Date-verified generated filter rules.",
            "prerelease": false,
            "license": {"expression": "GPL-3.0-only", "file": "LICENSE"},
            "assets": assets
        })
    }

    #[test]
    fn adfilter_release_requires_exact_public_identity_and_real_calendar_date() {
        let branches: Value = serde_json::from_str(include_str!("../../policies/rulesets.json")).unwrap();
        let policy = json!({"fongap-labs/external-vault": ["release-source", "release-target"]});
        let request = adfilter_request();
        let manifest = adfilter_manifest();
        assert!(assert_adfilter_manifest(&request, &manifest).is_ok());
        assert!(assert_adfilter_manifest_binding(&request, &manifest, &manifest).is_ok());
        let mut wrong_hash = manifest.clone();
        wrong_hash["assets"][0]["sha256"] = json!("b".repeat(64));
        assert!(assert_adfilter_manifest_binding(&request, &manifest, &wrong_hash).is_err());
        let target = release_target_from_artifact(
            &request, &manifest, &provenance_for(&request), &policy,
            "fongap-labs/action-worker", &branches,
        ).unwrap();
        assert_eq!(target.release_tag, "adfilter-v2027.1.2");
        for (field, value) in [
            ("target_repository", json!("fongap-labs/delta")),
            ("release_key", json!("other")),
            ("prerelease", json!(true)),
            ("release_name", json!("AdFilter 20261231")),
            ("license", json!({"expression":"MIT","file":"LICENSE"})),
            ("assets", json!([{"name":"adfilter.txt","sha256":"a".repeat(64)}])),
        ] {
            let mut wrong = manifest.clone();
            wrong[field] = value;
            assert!(assert_adfilter_manifest(&request, &wrong).is_err());
        }
        for version in ["2027.2.29", "2027.13.1", "2027.1.0", "2027.01.02", "2027.1.2-beta.1"] {
            let mut wrong = request.clone();
            wrong["requested_version"] = json!(version);
            assert!(assert_adfilter_manifest(&wrong, &manifest).is_err());
        }
        assert_eq!(adfilter_date("2028.2.29").as_deref(), Some("20280229"));
        let mut wrong = request.clone();
        wrong["source_repository"] = json!("fongap-labs/internal-vault");
        assert!(assert_adfilter_manifest(&wrong, &manifest).is_err());
    }

    #[test]
    fn adfilter_producer_requires_successful_protected_steps_on_exact_attempt() {
        let request = adfilter_request();
        let run = json!({
            "id":123, "run_attempt":1, "head_branch":"main", "head_sha":"a".repeat(40),
            "path":".github/workflows/handle-task-dispatch.yml",
            "event":"repository_dispatch", "actor":{"type":"Bot"},
            "status":"completed", "conclusion":"success"
        });
        let steps = ["Prepare verified AdFilter release","Enforce AdFilter release privacy gate",
              "Upload verified AdFilter release","Dispatch verified AdFilter release"]
                .iter().map(|name|json!({"name":name,"conclusion":"success"})).collect::<Vec<_>>();
        let jobs = json!({"total_count":1,"jobs":[{
            "name":"Governed task publication", "run_id":123, "run_attempt":1, "conclusion":"success",
            "head_sha":"a".repeat(40),"head_branch":"main","status":"completed",
            "steps":steps
        }]});
        assert!(assert_adfilter_artifact_producer(&request,&run,&jobs,"main").is_ok());
        assert!(assert_manual_artifact_producer(&request,&run,"main").is_err());
        for (field,value) in [
            ("path",json!(".github/workflows/release-tool.yml")),
            ("actor",json!({"type":"User"})),("run_attempt",json!(2)),
            ("conclusion",json!("failure")),("head_branch",json!("topic"))
        ] {
            let mut invalid = run.clone();
            invalid[field] = value;
            assert!(assert_adfilter_artifact_producer(&request,&invalid,&jobs,"main").is_err());
        }
        for field in ["artifact_name","request_id","source_repository","source_branch"] {
            let mut invalid = request.clone();
            invalid[field] = json!("incorrect");
            assert!(assert_adfilter_artifact_producer(&invalid,&run,&jobs,"main").is_err());
        }
        let mut incomplete = jobs.clone();
        incomplete["jobs"][0]["steps"][1]["conclusion"] = json!("skipped");
        assert!(assert_adfilter_artifact_producer(&request,&run,&incomplete,"main").is_err());
        incomplete = jobs.clone();
        incomplete["jobs"][0]["run_attempt"] = json!(2);
        assert!(assert_adfilter_artifact_producer(&request,&run,&incomplete,"main").is_err());
        incomplete = jobs.clone();
        incomplete["total_count"] = json!(2);
        assert!(assert_adfilter_artifact_producer(&request,&run,&incomplete,"main").is_err());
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
    fn release_target_uses_the_governed_delta_tag_namespace() {
        // Exercise the real central branch policy, not a fixture with an empty release_id.
        let branches: Value = serde_json::from_str(include_str!("../../policies/rulesets.json")).unwrap();
        let repository = "fongap-labs/delta";
        let policy = json!({repository: ["release-source", "release-target"]});
        let mut request = request();
        request["source_repository"] = json!(repository);
        request["requested_version"] = json!("0.1.0-beta.1");
        request["artifact_name"] = json!("main-beta-delta-release");
        let mut manifest = manifest();
        manifest["target_repository"] = json!(repository);
        manifest["release_key"] = json!("delta");
        manifest["version"] = request["requested_version"].clone();
        manifest["prerelease"] = json!(true);
        let mut provenance = provenance();
        provenance["source_repository"] = json!(repository);
        let result = release_target_from_artifact(
            &request, &manifest, &provenance, &policy, "fongap-labs/action-worker", &branches,
        ).unwrap();
        assert_eq!(result.target_repository, repository);

        // The fix must not authorize a CI-only source branch or a mismatched artifact.
        let mut ci_only = request.clone();
        ci_only["source_branch"] = json!("engine/dah");
        assert!(release_target_from_artifact(
            &ci_only, &manifest, &provenance, &policy, "fongap-labs/action-worker", &branches,
        ).is_err());
        let mut wrong_manifest = manifest.clone();
        wrong_manifest["version"] = json!("0.1.0-beta.2");
        assert!(release_target_from_artifact(
            &request, &wrong_manifest, &provenance, &policy, "fongap-labs/action-worker", &branches,
        ).is_err());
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
    fn artifact_identity_is_checked() {
        assert!(assert_artifact_repository("fongap-labs/action-worker", "fongap-labs/action-worker").is_ok());
        assert!(assert_artifact_repository("fongap-labs/source", "fongap-labs/action-worker").is_err());
    }

    #[test]
    fn publication_requires_the_matching_manually_dispatched_run() {
        let mut request = request();
        request["request_id"] = json!("release-build-123-1");
        let mut run = json!({
            "id": 123, "run_attempt": 1, "path": ".github/workflows/release-app.yml",
            "event": "workflow_dispatch", "head_branch": "main", "actor": {"type": "User"}
        });
        assert!(assert_manual_artifact_producer(&request, &run, "main").is_ok());
        for (key, value) in [
            ("path", json!(".github/workflows/business.yml")),
            ("event", json!("repository_dispatch")),
            ("head_branch", json!("topic")),
            ("actor", json!({"type": "Bot"})),
            ("id", json!(124)),
            ("run_attempt", json!(2)),
        ] {
            let mut invalid = run.clone();
            invalid[key] = value;
            assert!(assert_manual_artifact_producer(&request, &invalid, "main").is_err());
        }
        run["path"] = json!(".github/workflows/release-tool.yml");
        request["request_id"] = json!("tool-sync-123-1");
        assert!(assert_manual_artifact_producer(&request, &run, "main").is_ok());
    }
}
