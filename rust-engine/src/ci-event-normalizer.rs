use serde_json::Value;

use crate::{is_full_sha, is_governed_branch, is_repository_name, parse_queue_head};

const BRANCH_REF_PREFIX: &str = "refs/heads/";

fn object<'a>(value: &'a Value, field: &str) -> Result<&'a Value, String> {
    if value.is_object() {
        Ok(value)
    } else {
        Err(format!("Untrusted CI event: {field} is missing."))
    }
}

fn text(value: &Value, field: &str) -> Result<String, String> {
    if let Some(value) = value.as_str() {
        Ok(value.to_string())
    } else {
        Err(format!("Untrusted CI event: {field} is missing."))
    }
}

fn optional_text(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn require_sha(value: &Value, field: &str) -> Result<String, String> {
    let sha = text(value, field)?;
    if is_full_sha(&sha) {
        Ok(sha)
    } else {
        Err(format!(
            "Untrusted CI event: {field} must be a full commit SHA."
        ))
    }
}

fn require_branch(repository: &str, value: &str, field: &str) -> Result<String, String> {
    if is_governed_branch(repository, value) {
        Ok(value.to_string())
    } else {
        Err(format!(
            "Untrusted CI event: {field} is not a governed branch of the repository."
        ))
    }
}

fn repository_name(value: &Value) -> Result<String, String> {
    let name = optional_text(value, "full_name");
    if is_repository_name(&name) {
        Ok(name)
    } else {
        Err("Untrusted CI event: repository is invalid.".to_string())
    }
}

fn gate_context(contract: &Value, repository: &str, branch: &str) -> Result<String, String> {
    let contexts = object(
        contract
            .get("branch_status_contexts")
            .and_then(|value| value.get(repository))
            .and_then(|value| value.get(branch))
            .ok_or("Invalid gate contract.")?,
        "branch_status_contexts",
    )?;
    contexts
        .get("merge_validation")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| "Invalid gate contract.".to_string())
}

fn event_facts(
    event_name: &str,
    payload: &Value,
    ref_name: &str,
    run_sha: &str,
    repository: &str,
) -> Result<Value, String> {
    match event_name {
        "pull_request" => {
            let pull = object(
                payload
                    .get("pull_request")
                    .ok_or("pull_request is missing.")?,
                "pull_request",
            )?;
            let base = object(
                pull.get("base").ok_or("pull_request.base is missing.")?,
                "pull_request.base",
            )?;
            let head = object(
                pull.get("head").ok_or("pull_request.head is missing.")?,
                "pull_request.head",
            )?;
            if repository_name(base.get("repo").unwrap_or(&Value::Null))? != repository {
                return Err("Untrusted CI event: pull request base repository does not match the run repository.".to_string());
            }
            let branch =
                require_branch(repository, &optional_text(base, "ref"), "pull_request.base.ref")?;
            Ok(serde_json::json!({
                "event_type": "pull_request",
                "target_branch": branch,
                "base_sha": require_sha(base.get("sha").unwrap_or(&Value::Null), "pull_request.base.sha")?,
                "head_sha": require_sha(head.get("sha").unwrap_or(&Value::Null), "pull_request.head.sha")?,
                "validation_sha": run_sha,
                "validation_scope": "pull-request-merge",
            }))
        }
        "merge_group" => {
            if optional_text(payload, "action") != "checks_requested" {
                return Err(
                    "Untrusted CI event: merge group action must be checks_requested.".to_string(),
                );
            }
            let group = object(
                payload
                    .get("merge_group")
                    .ok_or("merge_group is missing.")?,
                "merge_group",
            )?;
            let head_ref = optional_text(group, "head_ref");
            let queue = parse_queue_head(&head_ref)
                .ok_or("Untrusted CI event: merge group head ref is not managed.")?;
            if !crate::is_queue_branch(repository, queue.target_branch) {
                return Err(
                    "Untrusted CI event: merge group target branch is not governed.".to_string(),
                );
            }
            if optional_text(group, "base_ref")
                != format!("{BRANCH_REF_PREFIX}{}", queue.target_branch)
            {
                return Err(
                    "Untrusted CI event: merge group base ref does not match the queue target."
                        .to_string(),
                );
            }
            if ref_name != head_ref {
                return Err(
                    "Untrusted CI event: run ref does not match the merge group head ref."
                        .to_string(),
                );
            }
            let head_sha = require_sha(
                group.get("head_sha").unwrap_or(&Value::Null),
                "merge_group.head_sha",
            )?;
            let commit = object(
                group.get("head_commit").unwrap_or(&Value::Null),
                "merge_group.head_commit",
            )?;
            if optional_text(commit, "id") != head_sha {
                return Err(
                    "Untrusted CI event: merge group head commit does not match its head SHA."
                        .to_string(),
                );
            }
            if run_sha != head_sha {
                return Err(
                    "Untrusted CI event: run commit is not the merge group head.".to_string(),
                );
            }
            Ok(serde_json::json!({
                "event_type": "merge_group",
                "target_branch": queue.target_branch,
                "base_sha": require_sha(group.get("base_sha").unwrap_or(&Value::Null), "merge_group.base_sha")?,
                "head_sha": head_sha,
                "validation_sha": head_sha,
                "validation_scope": "merge-group",
            }))
        }
        "push" => {
            if optional_text(payload, "ref") != ref_name || !ref_name.starts_with(BRANCH_REF_PREFIX)
            {
                return Err("Untrusted CI event: push ref is not the run branch.".to_string());
            }
            let branch =
                require_branch(repository, &ref_name[BRANCH_REF_PREFIX.len()..], "push ref")?;
            let head_sha = require_sha(payload.get("after").unwrap_or(&Value::Null), "push after")?;
            if head_sha != run_sha {
                return Err("Untrusted CI event: run commit is not the pushed head.".to_string());
            }
            Ok(serde_json::json!({
                "event_type": "push",
                "target_branch": branch,
                "base_sha": require_sha(payload.get("before").unwrap_or(&Value::Null), "push before")?,
                "head_sha": head_sha,
                "validation_sha": head_sha,
                "validation_scope": "branch-push",
            }))
        }
        _ => Err("Untrusted CI event: event type is not a validation event.".to_string()),
    }
}

pub fn normalize_ci_event(
    event_name: &str,
    payload: &Value,
    repository: &str,
    ref_name: &str,
    run_sha: &str,
    policy_revision: &str,
    contract: &Value,
) -> Result<Value, String> {
    if !is_repository_name(repository) {
        return Err("Untrusted CI event: repository must use owner/name format.".to_string());
    }
    let run_sha = require_sha(&Value::String(run_sha.to_string()), "run commit")?;
    let policy_revision = require_sha(
        &Value::String(policy_revision.to_string()),
        "policy revision",
    )?;
    object(payload, "event payload")?;
    if repository_name(object(
        payload.get("repository").unwrap_or(&Value::Null),
        "event repository",
    )?)? != repository
    {
        return Err(
            "Untrusted CI event: payload repository does not match the run repository.".to_string(),
        );
    }
    let mut event = event_facts(event_name, payload, ref_name, &run_sha, repository)?;
    let branch = optional_text(&event, "target_branch");
    event
        .as_object_mut()
        .expect("event facts are an object")
        .insert(
            "repository".to_string(),
            Value::String(repository.to_string()),
        );
    event
        .as_object_mut()
        .expect("event facts are an object")
        .insert(
            "policy_revision".to_string(),
            Value::String(policy_revision),
        );
    event
        .as_object_mut()
        .expect("event facts are an object")
        .insert(
            "check_context".to_string(),
            Value::String(gate_context(contract, repository, &branch)?),
        );
    Ok(event)
}

pub fn output_lines(event: &Value) -> Vec<String> {
    let keys = [
        "repository",
        "event_type",
        "target_branch",
        "base_sha",
        "head_sha",
        "validation_sha",
        "validation_scope",
        "policy_revision",
        "check_context",
    ];
    keys.iter()
        .map(|key| format!("{key}={}", optional_text(event, key)))
        .collect()
}
