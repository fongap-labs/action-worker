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
