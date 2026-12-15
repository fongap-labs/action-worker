//! Selects managed repositories whose development protection changed.
//!
//! Audit results select targets only; the settings writer still requires live
//! enrollment proof and never expands repository permissions.

use serde_json::Value;

use crate::github::GithubRead;
use crate::policy::{branch_names, repositories_for_capability, PolicyError, PolicyResult};
use crate::status::{StatusAuthority, Subject};

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn resolve_dev_settings(
    reader: &dyn GithubRead,
    authority: &StatusAuthority,
    grants: &Value,
    control_repository: &str,
    run_id: u64,
    branch_policy: &Value,
) -> PolicyResult<Vec<String>> {
    if run_id < 1 {
        return Err(PolicyError::new("Invalid dev audit run identity.", 65));
    }
    let names = branch_names(branch_policy)?;
    let run = reader
        .get(&format!(
            "repos/{control_repository}/actions/runs/{run_id}"
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let trusted = run.is_object()
        && run.get("id").and_then(Value::as_u64) == Some(run_id)
        && run
            .get("repository")
            .and_then(|repository| repository.get("full_name"))
            .and_then(Value::as_str)
            == Some(control_repository)
        && run.get("path").and_then(Value::as_str) == Some(".github/workflows/intake.yml")
        && run.get("head_branch").and_then(Value::as_str) == Some(names.stable.as_str())
        && run.get("status").and_then(Value::as_str) == Some("completed")
        && run.get("conclusion").and_then(Value::as_str) == Some("success");
    if !trusted {
        return Err(PolicyError::new(
            "Dev settings continuation requires the trusted completed intake.",
            75,
        ));
    }
    let target = format!("https://github.com/{control_repository}/actions/runs/{run_id}");
    let repositories = repositories_for_capability(grants, "pr")?;
    let mut changed = Vec::new();
    for repository in repositories {
        let prefix = format!("repos/{repository}");
        let branch = match reader.get(&format!("{prefix}/branches/{}", names.development)) {
            Ok(value) => Some(value),
            Err(error) if error.is_missing() => None,
            Err(error) => return Err(PolicyError::new(error.message, 65)),
        };
        let Some(branch) = branch else {
            continue;
        };
        let sha = branch
            .get("commit")
            .and_then(|commit| commit.get("sha"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !is_sha(sha) {
            return Err(PolicyError::new(
                "Invalid development branch identity.",
                75,
            ));
        }
        let statuses = reader
            .get(&format!("{prefix}/commits/{sha}/status"))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let guard = authority.latest_attested(
            &statuses,
            &Subject {
                repository: repository.clone(),
                sha: sha.to_string(),
                context: "Dev Write Guard".to_string(),
            },
            None,
        );
        let guard_target = guard
            .as_ref()
            .and_then(|guard| guard.get("target_url"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if guard_target == target {
            changed.push(repository);
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
    use base64::Engine;
    use serde_json::json;
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    const CONTROL: &str = "fongap-labs/action-worker";
    const ALPHA: &str = "fongap-labs/alpha";
    const BETA: &str = "fongap-labs/beta";
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    struct FakeReader {
        responses: RefCell<BTreeMap<String, Value>>,
    }

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.responses
                .borrow()
                .get(path)
                .cloned()
                .ok_or_else(|| GithubError {
                    status: Some(404),
                    message: format!("HTTP 404 {path}"),
                })
        }
    }

    fn authority() -> StatusAuthority {
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        let migration = Migration::from_policy(&json!({
            "schema_version": 1,
            "recorded_before": "2020-01-01T00:00:00Z",
            "fingerprints": []
        }))
        .unwrap();
        StatusAuthority::new(migration, keyring)
    }

    fn attested(authority: &StatusAuthority, repository: &str, target: &str) -> Value {
        let description = authority
            .sign(
                &CommitStatus {
                    repository: repository.to_string(),
                    sha: SHA.to_string(),
                    state: "success".to_string(),
                    context: "Dev Write Guard".to_string(),
                    description: format!("init-v1={SHA}"),
                    target_url: target.to_string(),
                },
                "1",
            )
            .unwrap();
        json!({
            "context": "Dev Write Guard",
            "state": "success",
            "target_url": target,
            "description": description
        })
    }

    #[test]
    fn continuation_selects_current_signed_guards_from_the_completed_audit() {
        let authority = authority();
        let run_path = format!("repos/{CONTROL}/actions/runs/42");
        let target = format!("https://github.com/{CONTROL}/actions/runs/42");
        let run = json!({
            "id": 42,
            "repository": {"full_name": CONTROL},
            "path": ".github/workflows/intake.yml",
            "head_branch": "main",
            "status": "completed",
            "conclusion": "success"
        });
        let responses: BTreeMap<String, Value> = BTreeMap::from([
            (run_path.clone(), run),
            (format!("repos/{CONTROL}/branches/dev"), json!({"commit": {"sha": SHA}})),
            (format!("repos/{CONTROL}/commits/{SHA}/status"), json!({"statuses": []})),
            (format!("repos/{ALPHA}/branches/dev"), json!({"commit": {"sha": SHA}})),
            (format!("repos/{BETA}/branches/dev"), json!({"commit": {"sha": SHA}})),
            (
                format!("repos/{ALPHA}/commits/{SHA}/status"),
                json!({"statuses": [attested(&authority, ALPHA, &target)]}),
            ),
            (
                format!("repos/{BETA}/commits/{SHA}/status"),
                json!({"statuses": [{"context": "Dev Write Guard", "state": "success", "target_url": target, "description": "init-v1"}]}),
            ),
        ]);
        let reader = FakeReader {
            responses: RefCell::new(responses),
        };
        let policy = json!({CONTROL: ["pr"], ALPHA: ["pr"], BETA: ["pr"]});
        let branch_policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let resolve = || {
            resolve_dev_settings(&reader, &authority, &policy, CONTROL, 42, &branch_policy)
                .unwrap()
        };
        assert_eq!(resolve(), [ALPHA]);
        reader.responses.borrow_mut().insert(
            format!("repos/{CONTROL}/commits/{SHA}/status"),
            json!({"statuses": [attested(&authority, CONTROL, &target)]}),
        );
        let mut expected = vec![CONTROL.to_string(), ALPHA.to_string()];
        expected.sort();
        assert_eq!(resolve(), expected);
        reader
            .responses
            .borrow_mut()
            .insert(format!("repos/{CONTROL}/commits/{SHA}/status"), json!({"statuses": []}));
        reader
            .responses
            .borrow_mut()
            .insert(
                format!("repos/{ALPHA}/commits/{SHA}/status"),
                json!({"statuses": [attested(&authority, ALPHA, &format!("{target}1"))]}),
            );
        assert!(resolve().is_empty());
        reader.responses.borrow_mut().insert(
            run_path.clone(),
            json!({"id": 42, "repository": {"full_name": CONTROL}, "path": ".github/workflows/intake.yml", "head_branch": "main", "status": "completed", "conclusion": "failure"}),
        );
        assert!(resolve_dev_settings(&reader, &authority, &policy, CONTROL, 42, &branch_policy).is_err());
        reader.responses.borrow_mut().insert(
            run_path,
            json!({"id": 42, "repository": {"full_name": CONTROL}, "path": ".github/workflows/intake.yml", "head_branch": "dev", "status": "completed", "conclusion": "success"}),
        );
        assert!(resolve_dev_settings(&reader, &authority, &policy, CONTROL, 42, &branch_policy).is_err());
    }
}
