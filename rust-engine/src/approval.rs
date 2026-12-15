//! Manual branch authorization.

use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{PolicyError, PolicyResult};

pub const BRANCH_AUTHORIZATION_WORKFLOW: &str =
    ".github/workflows/authorize-branch-transfer.yml";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HumanActor {
    pub id: u64,
    pub login: String,
}

fn is_login(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 39
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

pub fn human_actor(value: &Value) -> Option<HumanActor> {
    if value.get("type").and_then(Value::as_str) != Some("User") {
        return None;
    }
    let id = value.get("id").and_then(Value::as_u64).filter(|id| *id > 0)?;
    let login = value.get("login").and_then(Value::as_str).unwrap_or("");
    if !is_login(login) {
        return None;
    }
    Some(HumanActor {
        id,
        login: login.to_string(),
    })
}

pub fn same_human_actor(left: &Value, right: &Value) -> bool {
    match (human_actor(left), human_actor(right)) {
        (Some(left), Some(right)) => left == right,
        _ => false,
    }
}

fn require_repository_administrators(
    reader: &dyn GithubRead,
    repositories: &[String],
    actor: &HumanActor,
) -> PolicyResult<()> {
    let mut targets = std::collections::BTreeSet::new();
    targets.extend(repositories.iter().cloned());
    for target in targets {
        let permission = reader
            .get(&format!(
                "repos/{target}/collaborators/{}/permission",
                actor.login
            ))
            .map_err(|_| {
                PolicyError::new(
                    "Branch authorization requires current administrator access.",
                    77,
                )
            })?;
        let user = permission.get("user").unwrap_or(&Value::Null);
        if permission.get("permission").and_then(Value::as_str) != Some("admin")
            || !same_human_actor(user, &serde_json::json!({"id": actor.id, "login": actor.login, "type": "User"}))
        {
            return Err(PolicyError::new(
                "Branch authorization requires current administrator access.",
                77,
            ));
        }
    }
    Ok(())
}

/// Explicit manual dispatch by the same current human-account administrator
/// on both repositories.
#[allow(clippy::too_many_arguments)]
pub fn assert_manual_branch_authorization(
    reader: &dyn GithubRead,
    control_repository: &str,
    repository: &str,
    run_id: u64,
    attempt: u64,
    can_self_bootstrap: bool,
    expected_workflow: &str,
    stable_branch: &str,
) -> PolicyResult<()> {
    if !crate::is_repository_name(control_repository)
        || !crate::is_repository_name(repository)
        || (repository == control_repository && !can_self_bootstrap)
        || run_id < 1
        || attempt != 1
    {
        return Err(PolicyError::new(
            "Branch authorization requires a fresh manual run.",
            75,
        ));
    }
    let run = reader
        .get(&format!(
            "repos/{control_repository}/actions/runs/{run_id}"
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    if run.get("id").and_then(Value::as_u64) != Some(run_id)
        || run.get("run_attempt").and_then(Value::as_u64) != Some(attempt)
        || run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(control_repository)
        || run.get("event").and_then(Value::as_str) != Some("workflow_dispatch")
        || run.get("head_branch").and_then(Value::as_str) != Some(stable_branch)
        || run.get("path").and_then(Value::as_str) != Some(expected_workflow)
        || run.get("status").and_then(Value::as_str) != Some("in_progress")
    {
        return Err(PolicyError::new(
            "Branch authorization requires the current trusted manual run.",
            75,
        ));
    }
    let actor = run.get("actor").unwrap_or(&Value::Null);
    let triggering = run.get("triggering_actor").unwrap_or(&Value::Null);
    let Some(human) = human_actor(actor) else {
        return Err(PolicyError::new(
            "Branch authorization requires an explicit user administrator.",
            77,
        ));
    };
    if actor.get("type").and_then(Value::as_str) != Some("User")
        || !same_human_actor(triggering, actor)
    {
        return Err(PolicyError::new(
            "Branch authorization requires an explicit user administrator.",
            77,
        ));
    }
    require_repository_administrators(
        reader,
        &[control_repository.to_string(), repository.to_string()],
        &human,
    )
}

fn is_successful_job(jobs: &Value, name: &str) -> bool {
    let Some(jobs) = jobs.as_array() else {
        return false;
    };
    let matches: Vec<&Value> = jobs
        .iter()
        .filter(|job| job.get("name").and_then(Value::as_str) == Some(name))
        .collect();
    matches.len() == 1
        && matches[0].get("status").and_then(Value::as_str) == Some("completed")
        && matches[0].get("conclusion").and_then(Value::as_str) == Some("success")
}

#[allow(clippy::too_many_arguments)]
pub fn assert_automatic_bootstrap_transfer_authorization(
    reader: &dyn GithubRead,
    control_repository: &str,
    repository: &str,
    pr_number: u64,
    source_sha: &str,
    promotion_path: &str,
    request_id: &str,
    authorization_run_id: u64,
    authorization_run_attempt: u64,
    dispatch_run_id: u64,
    dispatch_run_attempt: u64,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let names = crate::policy::branch_names(branch_policy)?;
    let request = regex::Regex::new(r"^pr-([1-9][0-9]*)-([1-9][0-9]*)-([1-9][0-9]*)-([1-9][0-9]*)$")
        .expect("bootstrap request");
    let captures = request.captures(request_id);
    let number = |index: usize| {
        captures
            .as_ref()
            .and_then(|captures| captures.get(index))
            .and_then(|item| item.as_str().parse::<u64>().ok())
            .unwrap_or(0)
    };
    if control_repository != "fongap-labs/action-worker"
        || !crate::is_repository_name(repository)
        || repository == control_repository
        || pr_number < 1
        || !crate::is_full_sha(source_sha)
        || promotion_path != crate::bootstrap::MERGE_GROUP_BOOTSTRAP_PATH
        || captures.is_none()
        || number(2) != pr_number
        || number(4) != 1
        || authorization_run_id < 1
        || authorization_run_attempt != 1
        || dispatch_run_id < 1
        || dispatch_run_attempt != 1
    {
        return Err(PolicyError::new(
            "Automatic transfer requires an exact bootstrap request.",
            75,
        ));
    }
    let dispatch_run = reader
        .get(&format!(
            "repos/{control_repository}/actions/runs/{dispatch_run_id}"
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let actor = human_actor(dispatch_run.get("actor").unwrap_or(&Value::Null));
    if dispatch_run.get("id").and_then(Value::as_u64) != Some(dispatch_run_id)
        || dispatch_run.get("run_attempt").and_then(Value::as_u64) != Some(dispatch_run_attempt)
        || dispatch_run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(control_repository)
        || dispatch_run.get("event").and_then(Value::as_str) != Some("repository_dispatch")
        || dispatch_run.get("head_branch").and_then(Value::as_str) != Some(names.stable.as_str())
        || dispatch_run.get("path").and_then(Value::as_str)
            != Some(".github/workflows/handle-pr-dispatch.yml")
        || dispatch_run.get("status").and_then(Value::as_str) != Some("completed")
        || dispatch_run.get("conclusion").and_then(Value::as_str) != Some("success")
        || actor.is_none()
        || dispatch_run
            .get("triggering_actor")
            .is_none_or(|triggering| !same_human_actor(triggering, dispatch_run.get("actor").unwrap_or(&Value::Null)))
    {
        return Err(PolicyError::new(
            "Automatic transfer requires the completed trusted dispatcher run.",
            75,
        ));
    }
    let actor_value = dispatch_run.get("actor").cloned().unwrap_or(Value::Null);
    let authorization_run = reader
        .get(&format!(
            "repos/{control_repository}/actions/runs/{authorization_run_id}"
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let authorization_actor = authorization_run.get("actor").unwrap_or(&Value::Null);
    let triggering = authorization_run
        .get("triggering_actor")
        .unwrap_or(&Value::Null);
    let trusted_human =
        same_human_actor(authorization_actor, &actor_value) && same_human_actor(triggering, &actor_value);
    let trusted_automation =
        crate::transfer::is_github_actions_bot(authorization_actor)
            && crate::transfer::is_same_github_actions_bot(authorization_actor, triggering);
    if authorization_run.get("id").and_then(Value::as_u64) != Some(authorization_run_id)
        || authorization_run.get("run_attempt").and_then(Value::as_u64)
            != Some(authorization_run_attempt)
        || authorization_run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(control_repository)
        || authorization_run.get("event").and_then(Value::as_str) != Some("workflow_dispatch")
        || authorization_run.get("head_branch").and_then(Value::as_str)
            != Some(names.stable.as_str())
        || authorization_run.get("path").and_then(Value::as_str)
            != Some(BRANCH_AUTHORIZATION_WORKFLOW)
        || authorization_run.get("status").and_then(Value::as_str) != Some("in_progress")
        || (!trusted_human && !trusted_automation)
    {
        return Err(PolicyError::new(
            "Automatic transfer requires a trusted protected-workflow dispatch.",
            75,
        ));
    }
    let dispatch_jobs_response = reader
        .get(&format!(
            "repos/{control_repository}/actions/runs/{dispatch_run_id}/jobs?per_page=100"
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let jobs = dispatch_jobs_response
        .get("jobs")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    if !is_successful_job(&jobs, "Route legacy PR notification")
        || !is_successful_job(&jobs, "Dispatch trusted bootstrap authorization")
    {
        return Err(PolicyError::new(
            "Automatic transfer requires successful trusted routing jobs.",
            75,
        ));
    }
    let pull = reader
        .get(&format!("repos/{repository}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let head = pull.get("head").unwrap_or(&Value::Null);
    let base = pull.get("base").unwrap_or(&Value::Null);
    let head_repository = head.get("repo").unwrap_or(&Value::Null);
    let base_repository = base.get("repo").unwrap_or(&Value::Null);
    let target_id = head_repository.get("id").and_then(Value::as_u64).unwrap_or(0);
    if pull.get("number").and_then(Value::as_u64) != Some(pr_number)
        || pull.get("state").and_then(Value::as_str) != Some("open")
        || pull.get("draft").and_then(Value::as_bool) != Some(false)
        || head.get("ref").and_then(Value::as_str) != Some(names.development.as_str())
        || head.get("sha").and_then(Value::as_str) != Some(source_sha)
        || base.get("ref").and_then(Value::as_str) != Some(names.stable.as_str())
        || head_repository.get("full_name").and_then(Value::as_str) != Some(repository)
        || base_repository.get("full_name").and_then(Value::as_str) != Some(repository)
        || target_id < 1
        || base_repository.get("id").and_then(Value::as_u64) != Some(target_id)
        || number(1) != target_id
        || !same_human_actor(pull.get("user").unwrap_or(&Value::Null), &actor_value)
        || !pull
            .get("body")
            .and_then(Value::as_str)
            .is_some_and(|body| {
                body.contains(crate::transfer::MERGE_GROUP_BOOTSTRAP_REQUEST_MARKER)
            })
    {
        return Err(PolicyError::new(
            "Automatic transfer PR no longer matches the authorized bootstrap request.",
            75,
        ));
    }
    let source_run_id = number(3);
    let source_run_attempt = number(4);
    if source_run_id < 1 {
        return Err(PolicyError::new(
            "Automatic transfer source run identity is invalid.",
            75,
        ));
    }
    let source_run = reader
        .get(&format!("repos/{repository}/actions/runs/{source_run_id}"))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let source_actor = human_actor(source_run.get("actor").unwrap_or(&Value::Null));
    let linked_pull = source_run
        .get("pull_requests")
        .and_then(Value::as_array)
        .is_some_and(|candidates| {
            candidates.iter().any(|candidate| {
                let source_head = candidate.get("head").unwrap_or(&Value::Null);
                let source_base = candidate.get("base").unwrap_or(&Value::Null);
                candidate.get("number").and_then(Value::as_u64) == Some(pr_number)
                    && source_head.get("ref").and_then(Value::as_str)
                        == Some(names.development.as_str())
                    && source_head.get("sha").and_then(Value::as_str) == Some(source_sha)
                    && source_base.get("ref").and_then(Value::as_str)
                        == Some(names.stable.as_str())
                    && source_head
                        .get("repo")
                        .and_then(|repo| repo.get("id"))
                        .and_then(Value::as_u64)
                        == Some(target_id)
                    && source_base
                        .get("repo")
                        .and_then(|repo| repo.get("id"))
                        .and_then(Value::as_u64)
                        == Some(target_id)
            })
        });
    if source_run.get("id").and_then(Value::as_u64) != Some(source_run_id)
        || source_run.get("run_attempt").and_then(Value::as_u64) != Some(source_run_attempt)
        || source_run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            != Some(repository)
        || source_run.get("event").and_then(Value::as_str) != Some("pull_request_target")
        || source_run.get("path").and_then(Value::as_str)
            != Some(".github/workflows/notify-action-worker.yml")
        || source_run.get("head_branch").and_then(Value::as_str)
            != Some(names.development.as_str())
        || source_run.get("head_sha").and_then(Value::as_str) != Some(source_sha)
        || source_run.get("status").and_then(Value::as_str) != Some("completed")
        || source_run.get("conclusion").and_then(Value::as_str) != Some("success")
        || source_actor.is_none()
        || !same_human_actor(
            source_run.get("triggering_actor").unwrap_or(&Value::Null),
            source_run.get("actor").unwrap_or(&Value::Null),
        )
        || !same_human_actor(source_run.get("actor").unwrap_or(&Value::Null), &actor_value)
        || !linked_pull
    {
        return Err(PolicyError::new(
            "Automatic transfer source workflow evidence is not trusted.",
            75,
        ));
    }
    require_repository_administrators(
        reader,
        &[control_repository.to_string(), repository.to_string()],
        &actor.unwrap_or(HumanActor {
            id: 0,
            login: String::new(),
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct FakeReader(BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    const CONTROL: &str = "fongap-labs/action-worker";
    const TARGET: &str = "fongap-labs/example";

    fn reader(permission: &str) -> FakeReader {
        let mut responses = BTreeMap::new();
        responses.insert(
            format!("repos/{CONTROL}/actions/runs/1"),
            json!({
                "id": 1,
                "run_attempt": 1,
                "repository": {"full_name": CONTROL},
                "event": "workflow_dispatch",
                "head_branch": "main",
                "path": BRANCH_AUTHORIZATION_WORKFLOW,
                "status": "in_progress",
                "actor": {"id": 7, "login": "admin", "type": "User"},
                "triggering_actor": {"id": 7, "login": "admin", "type": "User"}
            }),
        );
        for repository in [CONTROL, TARGET] {
            responses.insert(
                format!("repos/{repository}/collaborators/admin/permission"),
                json!({"permission": permission, "user": {"id": 7, "login": "admin", "type": "User"}}),
            );
        }
        FakeReader(responses)
    }

    #[test]
    fn automatic_authorization_requires_an_exact_request() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        assert_eq!(
            assert_automatic_bootstrap_transfer_authorization(
                &reader("admin"),
                CONTROL,
                TARGET,
                7,
                &"a".repeat(40),
                crate::bootstrap::MERGE_GROUP_BOOTSTRAP_PATH,
                "bad",
                1,
                1,
                2,
                1,
                &policy,
            )
            .unwrap_err()
            .code,
            75
        );
    }

    #[test]
    fn manual_authorization_requires_one_current_human_administrator() {
        assert!(assert_manual_branch_authorization(
            &reader("admin"),
            CONTROL,
            TARGET,
            1,
            1,
            false,
            BRANCH_AUTHORIZATION_WORKFLOW,
            "main"
        )
        .is_ok());
        assert_eq!(
            assert_manual_branch_authorization(
                &reader("write"),
                CONTROL,
                TARGET,
                1,
                1,
                false,
                BRANCH_AUTHORIZATION_WORKFLOW,
                "main"
            )
            .unwrap_err()
            .code,
            77
        );
        assert!(assert_manual_branch_authorization(
            &reader("admin"),
            CONTROL,
            CONTROL,
            1,
            1,
            false,
            BRANCH_AUTHORIZATION_WORKFLOW,
            "main"
        )
        .is_err());
        assert!(assert_manual_branch_authorization(
            &reader("admin"),
            CONTROL,
            TARGET,
            1,
            2,
            false,
            BRANCH_AUTHORIZATION_WORKFLOW,
            "main"
        )
        .is_err());
    }
}
