//! Central Secret policy ceiling and aliases.
//!
//! The policy is a ceiling: a source may declare fewer secrets than listed,
//! never more. An alias maps a declared name to the stored secret that
//! supplies its value; the declared name's own stored secret is never a
//! fallback.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

const ENV_NAME: fn(&str) -> bool = |name| {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_')
};

pub fn is_reserved(name: &str) -> bool {
    name.starts_with("AW_")
        || name.starts_with("GITHUB_")
        || name.starts_with("RUNNER_")
        || name.starts_with("ACTIONS_")
        || name == "NODE_OPTIONS"
        || name == "GH_TOKEN"
}

fn policy_names(value: Option<&Value>, label: &str) -> PolicyResult<Vec<String>> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let items = value.as_array().ok_or_else(|| {
        PolicyError::new(format!("Task secret policy list is invalid: {label}."), 65)
    })?;
    let mut names = Vec::new();
    for item in items {
        let name = item.as_str().unwrap_or("");
        if !ENV_NAME(name) || is_reserved(name) {
            return Err(PolicyError::new(
                format!("Task secret policy name is invalid or reserved: {label}."),
                65,
            ));
        }
        names.push(name.to_string());
    }
    Ok(names)
}

pub fn read_task_secret_ceiling(
    policy: &Value,
    repository: &str,
    project: &str,
    declared_names: &[String],
) -> PolicyResult<BTreeSet<String>> {
    if policy.get("schema_version").and_then(Value::as_i64) != Some(1)
        || !policy.get("tasks").is_some_and(Value::is_object)
    {
        return Err(PolicyError::new("Task secret policy is invalid.", 65));
    }
    let tasks = policy.get("tasks").unwrap_or(&Value::Null);
    let entry = tasks
        .get(repository)
        .and_then(|repository_entry| repository_entry.get(project));
    let Some(entry) = entry.filter(|entry| entry.is_object()) else {
        if !declared_names.is_empty() {
            let mut sorted = declared_names.to_vec();
            sorted.sort();
            let suggested = serde_json::json!({
                "tasks": {
                    repository: {
                        project: {"required": [], "allowed": sorted}
                    }
                }
            });
            return Err(PolicyError::new(
                format!(
                    "Task secret policy has no entry for {repository} {project}, so the task is refused.\nAdd this to policies/task-secrets.json, then run the task again:\n{}",
                    serde_json::to_string_pretty(&suggested).unwrap_or_default()
                ),
                77,
            ));
        }
        return Ok(BTreeSet::new());
    };
    let mut names = BTreeSet::new();
    names.extend(policy_names(entry.get("required"), "required")?);
    names.extend(policy_names(entry.get("allowed"), "allowed")?);
    Ok(names)
}

pub fn read_secret_aliases(
    policy: &Value,
    kind: &str,
    repository: &str,
    key: &str,
) -> PolicyResult<BTreeMap<String, String>> {
    let section = policy.get(if kind == "deploy" {
        "deployments"
    } else {
        "tasks"
    });
    let entry = section
        .and_then(|section| section.get(repository))
        .and_then(|repository_entry| repository_entry.get(key));
    let mut aliases = BTreeMap::new();
    let Some(entry) = entry.filter(|entry| entry.is_object()) else {
        return Ok(aliases);
    };
    let Some(alias_value) = entry.get("aliases") else {
        return Ok(aliases);
    };
    let alias_object = alias_value.as_object().ok_or_else(|| {
        PolicyError::new(
            format!("Secret policy aliases are invalid: {repository} {key}."),
            65,
        )
    })?;
    let mut declared = BTreeSet::new();
    declared.extend(policy_names(entry.get("required"), "required")?);
    declared.extend(policy_names(entry.get("allowed"), "allowed")?);
    let mut sources = BTreeSet::new();
    for (name, from) in alias_object {
        let from = from.as_str().unwrap_or("");
        if !ENV_NAME(name)
            || is_reserved(name)
            || from.is_empty()
            || !ENV_NAME(from)
            || is_reserved(from)
            || from == name
            || declared.contains(from)
            || !sources.insert(from.to_string())
            || !declared.contains(name)
        {
            return Err(PolicyError::new(
                format!("Secret policy alias is invalid: {name} in {repository} {key}."),
                65,
            ));
        }
        aliases.insert(name.clone(), from.to_string());
    }
    Ok(aliases)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn policy() -> Value {
        json!({
            "schema_version": 1,
            "tasks": {
                "fongap-labs/source": {
                    "demo": {
                        "required": ["ALPHA_TOKEN"],
                        "allowed": ["BETA_TOKEN"],
                        "aliases": {"BETA_TOKEN": "BETA_STORED"}
                    }
                }
            }
        })
    }

    #[test]
    fn ceiling_is_the_union_of_required_and_allowed() {
        let ceiling =
            read_task_secret_ceiling(&policy(), "fongap-labs/source", "demo", &[]).unwrap();
        assert_eq!(
            ceiling,
            BTreeSet::from(["ALPHA_TOKEN".to_string(), "BETA_TOKEN".to_string()])
        );
        assert!(read_task_secret_ceiling(&policy(), "fongap-labs/source", "missing", &[]).unwrap().is_empty());
        let declared = vec!["NEW_TOKEN".to_string()];
        assert_eq!(
            read_task_secret_ceiling(&policy(), "fongap-labs/source", "missing", &declared)
                .unwrap_err()
                .code,
            77
        );
    }

    #[test]
    fn malformed_policy_names_are_rejected() {
        for invalid in [
            json!({"schema_version": 2, "tasks": {}}),
            json!({"schema_version": 1}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"required": ["bad-name"]}}}}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"allowed": ["AW_RESERVED"]}}}}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"required": "ALPHA"}}}}),
        ] {
            assert!(read_task_secret_ceiling(&invalid, "a/b", "p", &[]).is_err());
        }
    }

    #[test]
    fn aliases_must_be_unique_and_within_the_declared_set() {
        let aliases = read_secret_aliases(&policy(), "task", "fongap-labs/source", "demo").unwrap();
        assert_eq!(aliases.get("BETA_TOKEN"), Some(&"BETA_STORED".to_string()));
        for invalid in [
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"allowed": ["ALPHA"], "aliases": {"ALPHA": "ALPHA"}}}}}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"allowed": ["ALPHA"], "aliases": {"OTHER": "ALPHA"}}}}}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"allowed": ["ALPHA"], "aliases": {"AW_RESERVED": "OTHER"}}}}}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"allowed": ["ALPHA", "BETA"], "aliases": {"ALPHA": "SOURCE", "BETA": "SOURCE"}}}}}),
            json!({"schema_version": 1, "tasks": {"a/b": {"p": {"allowed": ["ALPHA"], "aliases": "nope"}}}}),
        ] {
            assert!(read_secret_aliases(&invalid, "task", "a/b", "p").is_err(), "{invalid}");
        }
    }
}
