//! Repository settings payloads.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

/// GitHub Free organizations may reject native auto-merge on private
/// repositories. The separately attested squash-merge path still provides
/// CI-green automatic merging without relaxing any status gate.
pub fn setting_matches_platform(
    key: &str,
    expected: &Value,
    actual: &Value,
    is_private_repository: bool,
) -> bool {
    actual == expected
        || (is_private_repository
            && key == "allow_auto_merge"
            && expected == &Value::Bool(true)
            && actual == &Value::Bool(false))
}

pub fn settings_payload(
    value: &Value,
    should_preserve_managed_dev: bool,
) -> PolicyResult<Value> {
    let object = value.as_object().ok_or_else(|| {
        PolicyError::new("repository policy must be a JSON object", 2)
    })?;
    let mut payload = object.clone();
    payload.remove("schema_version");
    if should_preserve_managed_dev {
        payload.insert("delete_branch_on_merge".to_string(), Value::Bool(false));
    }
    Ok(Value::Object(payload))
}

#[derive(Debug, Clone, PartialEq)]
pub struct RulesetPayload {
    pub name: String,
    pub target: String,
    pub enforcement: String,
    pub bypass_actors: Vec<Value>,
    pub conditions: Value,
    pub rules: Vec<Value>,
    pub branch_role: Option<String>,
}

pub fn ruleset_payloads(
    value: &Value,
    branch_policy: &Value,
) -> PolicyResult<Vec<RulesetPayload>> {
    let schema = value.as_object().filter(|object| {
        object.get("schema_version").and_then(Value::as_i64) == Some(1)
    });
    let rulesets = schema
        .and_then(|object| object.get("rulesets"))
        .and_then(Value::as_array)
        .ok_or_else(|| {
            PolicyError::new(
                "ruleset policy must use schema_version 1 with a rulesets array",
                2,
            )
        })?;
    let names = crate::policy::branch_names(branch_policy)?;
    let mut seen = std::collections::BTreeSet::new();
    let mut result = Vec::new();
    for item in rulesets {
        let object = item.as_object().ok_or_else(|| {
            PolicyError::new("ruleset policy contains an invalid ruleset", 2)
        })?;
        let text = |key: &str| object.get(key).and_then(Value::as_str).unwrap_or("");
        let name = text("name");
        let target = text("target");
        let enforcement = text("enforcement");
        let bypass = object.get("bypass_actors").and_then(Value::as_array);
        let conditions = object.get("conditions").filter(|value| value.is_object());
        let rules = object.get("rules").and_then(Value::as_array);
        if name.is_empty()
            || target.is_empty()
            || enforcement.is_empty()
            || bypass.is_none()
            || conditions.is_none()
            || rules.is_none()
        {
            return Err(PolicyError::new(
                "ruleset policy contains an invalid ruleset",
                2,
            ));
        }
        if !seen.insert(name.to_string()) {
            return Err(PolicyError::new(
                format!("ruleset policy contains duplicate name: {name}"),
                2,
            ));
        }
        let role = object.get("branch_role").and_then(Value::as_str);
        if object.get("branch_role").is_some() && role.is_none() {
            return Err(PolicyError::new(
                "ruleset policy contains an unknown branch role",
                2,
            ));
        }
        if let Some(role) = role {
            if names.for_role(role).is_none() {
                return Err(PolicyError::new(
                    "ruleset policy contains an unknown branch role",
                    2,
                ));
            }
        }
        let conditions = match role {
            Some(role) => {
                let mut conditions = conditions.unwrap_or(&Value::Null).clone();
                if let Some(object) = conditions.as_object_mut() {
                    object.insert(
                        "ref_name".to_string(),
                        serde_json::json!({
                            "exclude": [],
                            "include": [format!(
                                "refs/heads/{}",
                                names.for_role(role).unwrap_or("")
                            )]
                        }),
                    );
                }
                conditions
            }
            None => conditions.unwrap_or(&Value::Null).clone(),
        };
        result.push(RulesetPayload {
            name: name.to_string(),
            target: target.to_string(),
            enforcement: enforcement.to_string(),
            bypass_actors: bypass.unwrap_or(&Vec::new()).clone(),
            conditions,
            rules: rules.unwrap_or(&Vec::new()).clone(),
            branch_role: role.map(str::to_string),
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn auto_merge_is_tolerated_only_for_private_repositories() {
        assert!(setting_matches_platform(
            "allow_auto_merge",
            &json!(true),
            &json!(true),
            false
        ));
        assert!(setting_matches_platform(
            "allow_auto_merge",
            &json!(true),
            &json!(false),
            true
        ));
        assert!(!setting_matches_platform(
            "allow_auto_merge",
            &json!(true),
            &json!(false),
            false
        ));
        assert!(!setting_matches_platform(
            "has_issues",
            &json!(true),
            &json!(false),
            true
        ));
    }

    #[test]
    fn ruleset_payloads_scope_managed_roles_and_reject_duplicates() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let ruleset = json!({
            "name": "Protect",
            "target": "branch",
            "enforcement": "active",
            "bypass_actors": [],
            "conditions": {},
            "rules": [],
            "branch_role": "stable"
        });
        let payloads =
            ruleset_payloads(&json!({"schema_version": 1, "rulesets": [ruleset]}), &policy).unwrap();
        assert_eq!(payloads[0].branch_role.as_deref(), Some("stable"));
        assert_eq!(
            payloads[0].conditions["ref_name"]["include"],
            json!(["refs/heads/main"])
        );
        for invalid in [
            json!({"schema_version": 1, "rulesets": [ruleset, ruleset]}),
            json!({"schema_version": 1, "rulesets": [{ "name": "x", "target": "branch", "enforcement": "active", "bypass_actors": [], "conditions": {}, "rules": [], "branch_role": "unknown" }]}),
            json!({"schema_version": 1, "rulesets": [{ "name": "x" }]}),
            json!({"schema_version": 2, "rulesets": []}),
        ] {
            assert!(ruleset_payloads(&invalid, &policy).is_err(), "{invalid}");
        }
    }

    #[test]
    fn payloads_drop_schema_metadata_and_can_preserve_dev() {
        assert_eq!(
            settings_payload(&json!({"schema_version": 1, "has_issues": true}), false).unwrap(),
            json!({"has_issues": true})
        );
        assert_eq!(
            settings_payload(
                &json!({"schema_version": 1, "delete_branch_on_merge": true}),
                true
            )
            .unwrap(),
            json!({"delete_branch_on_merge": false})
        );
        assert!(settings_payload(&json!([]), false).is_err());
    }
}
