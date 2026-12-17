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
    preserve_managed_branches: bool,
) -> PolicyResult<Value> {
    let object = value.as_object().ok_or_else(|| {
        PolicyError::new("repository policy must be a JSON object", 2)
    })?;
    let mut payload = object.clone();
    payload.remove("schema_version");
    if preserve_managed_branches {
        payload.insert("delete_branch_on_merge".to_string(), Value::Bool(false));
    }
    Ok(Value::Object(payload))
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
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

pub fn with_branch_merge_gate(
    template: &RulesetPayload,
    branch: &str,
    integration_id: Option<i64>,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
) -> PolicyResult<RulesetPayload> {
    let names = crate::policy::branch_names(branch_policy)?;
    let role = names.role_of(branch).ok_or_else(|| {
        PolicyError::new("Invalid gate target branch.", 65)
    })?;
    let context = contract
        .contexts
        .get(role)
        .and_then(|contexts| contexts.get("merge_validation"))
        .cloned()
        .ok_or_else(|| PolicyError::new("Invalid gate contract.", 65))?;
    let mut updated = template.clone();
    let mut rules = Vec::new();
    for rule in &template.rules {
        if !rule.is_object() || rule.get("type").and_then(Value::as_str) != Some("required_status_checks") {
            rules.push(rule.clone());
            continue;
        }
        let parameters = rule.get("parameters").filter(|value| value.is_object()).ok_or_else(|| {
            PolicyError::new("Invalid check parameters.", 65)
        })?;
        let checks = parameters.get("required_status_checks").and_then(Value::as_array);
        let first = checks.and_then(|checks| checks.first());
        let existing = first.and_then(|check| check.get("integration_id")).and_then(Value::as_i64);
        if checks.map(Vec::len) != Some(1) || !first.is_some_and(Value::is_object) || existing.is_none() {
            return Err(PolicyError::new("Invalid merge gate.", 65));
        }
        let mut rule = rule.clone();
        let mut parameters = parameters.clone();
        parameters["required_status_checks"] = serde_json::json!([{
            "context": context,
            "integration_id": integration_id.or(existing).unwrap_or(0)
        }]);
        rule["parameters"] = parameters;
        rules.push(rule);
    }
    updated.rules = rules;
    Ok(updated)
}

pub fn rulesets_for_repository(
    rulesets: &[RulesetPayload],
    repository: &str,
    control_repository: &str,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
) -> PolicyResult<Vec<RulesetPayload>> {
    if !crate::is_repository_name(control_repository) {
        return Err(PolicyError::new(
            "Trusted control repository is required for ruleset scoping.",
            2,
        ));
    }
    let mut result = Vec::new();
    for ruleset in rulesets {
        match &ruleset.branch_role {
            Some(role) => {
                let is_control_gate = repository == control_repository;
                result.push(with_branch_merge_gate(
                    ruleset,
                    &crate::policy::branch_names(branch_policy)?
                        .for_role(role)
                        .unwrap_or("")
                        .to_string(),
                    if is_control_gate { Some(15368) } else { None },
                    contract,
                    branch_policy,
                )?);
            }
            None => result.push(ruleset.clone()),
        }
    }
    Ok(result)
}

pub fn merge_queue_rule(
    policy: &Value,
    repository: &str,
    _branch: &str,
    grants: &Value,
    is_private: bool,
    supported: bool,
) -> PolicyResult<Option<Value>> {
    let Some(queue) = policy.get("merge_queue") else {
        return Ok(None);
    };
    let queue = queue.as_object().filter(|object| object.len() == 3).ok_or_else(|| {
        PolicyError::new("The merge queue policy is invalid.", 65)
    })?;
    let parameters = queue.get("parameters").filter(|value| value.is_object()).ok_or_else(|| {
        PolicyError::new(
            "Merge queue policy requires single-PR squash and bounded checks.",
            65,
        )
    })?;
    let valid = parameters.as_object().map(|object| object.len()) == Some(7)
        && parameters.get("grouping_strategy").and_then(Value::as_str) == Some("ALLGREEN")
        && parameters.get("merge_method").and_then(Value::as_str) == Some("SQUASH")
        && parameters.get("max_entries_to_build").and_then(Value::as_i64) == Some(1)
        && parameters.get("max_entries_to_merge").and_then(Value::as_i64) == Some(1)
        && parameters.get("min_entries_to_merge").and_then(Value::as_i64) == Some(1)
        && parameters.get("min_entries_to_merge_wait_minutes").and_then(Value::as_i64) == Some(0)
        && parameters.get("check_response_timeout_minutes").and_then(Value::as_i64) == Some(30);
    if !valid {
        return Err(PolicyError::new(
            "Merge queue policy requires single-PR squash and bounded checks.",
            65,
        ));
    }
    let invalid = || PolicyError::new("The merge queue visibility policy is invalid.", 65);
    let public = queue.get("public_parameters").and_then(Value::as_object).ok_or_else(invalid)?;
    let overrides = queue.get("repository_overrides").and_then(Value::as_object).ok_or_else(invalid)?;
    let valid_sizes = |sizes: &serde_json::Map<String, Value>| {
        !sizes.is_empty() && sizes.iter().all(|(key, value)| {
            ["max_entries_to_build", "max_entries_to_merge"].contains(&key.as_str())
                && value.as_u64().is_some_and(|size| (1..=100).contains(&size))
        })
    };
    if public.len() != 2 || !valid_sizes(public) || overrides.iter().any(|(name, value)| {
        !crate::is_repository_name(name) || !value.as_object().is_some_and(valid_sizes)
    }) {
        return Err(invalid());
    }
    let override_values = overrides.get(repository).and_then(Value::as_object);
    if !supported || !crate::policy::has_repository_capability(grants, repository, "merge-queue") {
        return Ok(None);
    }
    if is_private && override_values.is_some_and(|values| values.values().any(|v| v.as_i64() != Some(1))) {
        return Err(PolicyError::new("Private merge queues require single-PR settings.", 65));
    }
    let mut selected = parameters.as_object().ok_or_else(invalid)?.clone();
    if !is_private {
        selected.extend(public.clone());
    }
    if let Some(values) = override_values {
        selected.extend(values.clone());
    }
    Ok(Some(serde_json::json!({"type": "merge_queue", "parameters": selected})))
}

#[allow(clippy::too_many_arguments)]
pub fn managed_repository_rulesets(
    policy: &Value,
    repository: &str,
    control_repository: &str,
    grants: &Value,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
    is_private: bool,
    queue_supported: bool,
) -> PolicyResult<Vec<RulesetPayload>> {
    let mut rulesets = ruleset_payloads(policy, branch_policy)?;
    let reserved = policy
        .get("reserved_branch_rulesets")
        .and_then(Value::as_array)
        .ok_or_else(|| PolicyError::new("Invalid branch policy.", 65))?;
    let names = crate::policy::branch_names(branch_policy)?;
    let mut existing_names: std::collections::BTreeSet<String> =
        rulesets.iter().map(|rule| rule.name.clone()).collect();
    let mut refs: std::collections::BTreeSet<String> =
        names.all().into_iter().map(|branch| format!("refs/heads/{branch}")).collect();
    for reserved in reserved {
        let name = reserved.get("name").and_then(Value::as_str).unwrap_or("");
        let reference = reserved.get("ref").and_then(Value::as_str).unwrap_or("");
        let valid_ref = reference
            .strip_prefix("refs/heads/")
            .is_some_and(|name| {
                !name.is_empty()
                    && name.as_bytes()[0].is_ascii_lowercase()
                    && name
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            });
        if !reserved.is_object()
            || name.trim().is_empty()
            || existing_names.contains(name)
            || !valid_ref
            || refs.contains(reference)
        {
            return Err(PolicyError::new("Invalid or duplicate branch.", 65));
        }
        existing_names.insert(name.to_string());
        refs.insert(reference.to_string());
        let rule = RulesetPayload {
            name: name.to_string(),
            target: "branch".to_string(),
            enforcement: "active".to_string(),
            bypass_actors: Vec::new(),
            conditions: serde_json::json!({"ref_name": {"exclude": [], "include": [reference]}}),
            rules: ["creation", "deletion", "non_fast_forward", "update"]
                .iter()
                .map(|kind| serde_json::json!({"type": kind}))
                .collect(),
            branch_role: None,
        };
        rulesets.push(rule);
    }
    let branch_queue = |role: Option<&str>| -> PolicyResult<Option<Value>> {
        if repository == control_repository {
            return Ok(None);
        }
        match role {
            Some(role) => {
                let branch = names.for_role(role).unwrap_or("");
                merge_queue_rule(policy, repository, branch, grants, is_private, queue_supported)
            }
            None => Ok(None),
        }
    };
    let mut scoped = rulesets_for_repository(
        &rulesets,
        repository,
        control_repository,
        contract,
        branch_policy,
    )?;
    for rule in &mut scoped {
        if let Some(queued) = branch_queue(rule.branch_role.as_deref())? {
            rule.rules.push(queued);
            relax_strict_checks_for_queue(&mut rule.rules);
        }
    }
    Ok(scoped)
}

fn relax_strict_checks_for_queue(rules: &mut [Value]) {
    for rule in rules {
        if rule.get("type").and_then(Value::as_str) != Some("required_status_checks") {
            continue;
        }
        if let Some(parameters) = rule.get_mut("parameters").and_then(Value::as_object_mut) {
            parameters.insert("strict_required_status_checks_policy".to_string(), Value::Bool(false));
        }
    }
}

fn rule_type(rule: &Value) -> &str {
    rule.get("type").and_then(Value::as_str).unwrap_or("")
}

pub const MERGE_APP_ID: i64 = 5_609_149;
pub const CONTROL_MERGE_APP_ID: i64 = 15_368;

/// The central ruleset, not an environment flag or a dispatch payload, controls activation.
pub fn protected_merge_ruleset(
    value: &Value,
    branch: &str,
    is_controller: bool,
    queue: Option<&Value>,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
) -> PolicyResult<bool> {
    let names = crate::policy::branch_names(branch_policy)?;
    let Some(role) = names.role_of(branch) else {
        return Ok(false);
    };
    let conditions = value.get("conditions").unwrap_or(&Value::Null);
    let ref_name = conditions.get("ref_name").unwrap_or(&Value::Null);
    let include = ref_name.get("include").and_then(Value::as_array);
    let exclude = ref_name.get("exclude").and_then(Value::as_array);
    let rules: Vec<&Value> = value
        .get("rules")
        .and_then(Value::as_array)
        .map(|rules| rules.iter().filter(|rule| rule.is_object()).collect())
        .unwrap_or_default();
    if !value.is_object()
        || value.get("target").and_then(Value::as_str) != Some("branch")
        || value.get("enforcement").and_then(Value::as_str) != Some("active")
        || value.get("bypass_actors").and_then(Value::as_array).map(Vec::len) != Some(0)
        || !conditions.is_object()
        || !ref_name.is_object()
        || include.map(Vec::len) != Some(1)
        || include.and_then(|items| items.first()).and_then(Value::as_str)
            != Some(format!("refs/heads/{branch}").as_str())
        || exclude.map(Vec::len) != Some(0)
        || value.get("rules").and_then(Value::as_array).is_none()
    {
        return Ok(false);
    }
    if rules.iter().any(|rule| rule_type(rule) == "update") {
        return Ok(false);
    }
    let queues: Vec<&&Value> = rules
        .iter()
        .filter(|rule| rule_type(rule) == "merge_queue")
        .collect();
    if match queue {
        Some(queue) => queues.len() != 1 || *queues[0] != queue,
        None => !queues.is_empty(),
    } {
        return Ok(false);
    }
    for required in ["deletion", "non_fast_forward", "required_linear_history"] {
        if !rules.iter().any(|rule| rule_type(rule) == required) {
            return Ok(false);
        }
    }
    let parameters = |name: &str| {
        rules
            .iter()
            .find(|rule| rule_type(rule) == name)
            .and_then(|rule| rule.get("parameters"))
    };
    let pr = parameters("pull_request").unwrap_or(&Value::Null);
    let checks = parameters("required_status_checks").unwrap_or(&Value::Null);
    let context = contract
        .contexts
        .get(role)
        .and_then(|contexts| contexts.get("merge_validation"))
        .cloned()
        .unwrap_or_default();
    let integration_id = if role == "stable" && is_controller {
        CONTROL_MERGE_APP_ID
    } else {
        MERGE_APP_ID
    };
    let methods = pr.get("allowed_merge_methods").and_then(Value::as_array);
    Ok(methods.map(Vec::len) == Some(1)
        && methods.and_then(|items| items.first()).and_then(Value::as_str) == Some("squash")
        && pr.get("strict_required_status_checks_policy").is_none()
        && checks.get("strict_required_status_checks_policy").and_then(Value::as_bool)
            == Some(queue.is_none())
        && checks
            .get("required_status_checks")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items.iter().any(|check| {
                    check.get("context").and_then(Value::as_str) == Some(context.as_str())
                        && check.get("integration_id").and_then(Value::as_i64)
                            == Some(integration_id)
                })
            }))
}

pub fn branch_ruleset_name(role: &str, branch_policy: &Value) -> PolicyResult<String> {
    let name = branch_policy
        .get("rulesets")
        .and_then(Value::as_array)
        .and_then(|rulesets| {
            rulesets.iter().find(|item| {
                item.get("branch_role").and_then(Value::as_str) == Some(role)
            })
        })
        .and_then(|rule| rule.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if name.is_empty() {
        return Err(PolicyError::new(
            format!("Missing {role} branch ruleset policy."),
            65,
        ));
    }
    Ok(name.to_string())
}

pub fn require_live_protection(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    control_repository: &str,
    is_private: bool,
    stable_queue: Option<&Value>,
    managed_queue: Option<&Value>,
    contract: &crate::ci_evidence::GateContract,
    branch_policy: &Value,
) -> PolicyResult<()> {
    if is_private && (stable_queue.is_some() || managed_queue.is_some()) {
        return Err(PolicyError::new(
            "The merge queue is only available for public repositories.",
            75,
        ));
    }
    let listing = reader
        .get(&format!(
            "repos/{repository}/rulesets?includes_parents=false&per_page=100"
        ))
        .map_err(|error| match error.status {
            // Private repositories may not expose native protection. Central
            // signed admission and the write audit remain required, but a
            // permission failure must stay visible.
            Some(403) if is_private => PolicyError::new(error.message, 75),
            _ => PolicyError::new(error.message, 65),
        })?;
    let rulesets = listing.as_array().ok_or_else(|| {
        PolicyError::new("GitHub API returned an invalid response.", 65)
    })?;
    let names = crate::policy::branch_names(branch_policy)?;
    for role in names.roles() {
        let branch = names.for_role(role).unwrap_or("").to_string();
        let name = branch_ruleset_name(role, branch_policy)?;
        let candidates: Vec<&Value> = rulesets
            .iter()
            .filter(|rule| rule.get("name").and_then(Value::as_str) == Some(name.as_str()))
            .collect();
        let id = candidates
            .first()
            .and_then(|rule| rule.get("id"))
            .and_then(Value::as_i64);
        if candidates.len() != 1 || id.is_none() || !candidates[0].is_object() {
            return Err(PolicyError::new(
                "Required live branch protection is missing.",
                75,
            ));
        }
        let detail = reader
            .get(&format!(
                "repos/{repository}/rulesets/{}?includes_parents=false",
                id.unwrap_or(0)
            ))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        let queue = if role == "stable" {
            stable_queue
        } else {
            managed_queue
        };
        if !protected_merge_ruleset(
            &detail,
            &branch,
            repository == control_repository,
            queue,
            contract,
            branch_policy,
        )? {
            return Err(PolicyError::new(
                "Live branch protection does not match the reviewed merge boundary.",
                75,
            ));
        }
    }
    Ok(())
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

    fn gate_contract() -> crate::ci_evidence::GateContract {
        let mut contexts = std::collections::BTreeMap::new();
        for role in ["stable", "development", "beta"] {
            contexts.insert(
                role.to_string(),
                [
                    (
                        "merge_validation".to_string(),
                        match role {
                            "stable" => "validate-merge",
                            "development" => "validate-merge-dev",
                            _ => "validate-merge-next",
                        }
                        .to_string(),
                    ),
                ]
                .into_iter()
                .collect(),
            );
        }
        crate::ci_evidence::GateContract {
            contexts,
            trusted_workflows: std::collections::BTreeMap::new(),
        }
    }

    #[test]
    fn repository_rulesets_bind_the_merge_gate_and_control_app() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let payload = RulesetPayload {
            name: "P".to_string(),
            target: "branch".to_string(),
            enforcement: "active".to_string(),
            bypass_actors: vec![],
            conditions: json!({}),
            rules: vec![json!({
                "type": "required_status_checks",
                "parameters": {"required_status_checks": [{"context": "old", "integration_id": 123}]}
            })],
            branch_role: Some("stable".to_string()),
        };
        let control = rulesets_for_repository(
            std::slice::from_ref(&payload),
            "fongap-labs/action-worker",
            "fongap-labs/action-worker",
            &gate_contract(),
            &policy,
        )
        .unwrap();
        assert_eq!(control[0].rules[0]["parameters"]["required_status_checks"][0]["context"], "validate-merge");
        assert_eq!(control[0].rules[0]["parameters"]["required_status_checks"][0]["integration_id"], 15368);
        let downstream = rulesets_for_repository(
            std::slice::from_ref(&payload),
            "fongap-labs/delta",
            "fongap-labs/action-worker",
            &gate_contract(),
            &policy,
        )
        .unwrap();
        assert_eq!(downstream[0].rules[0]["parameters"]["required_status_checks"][0]["integration_id"], 123);
        let mut invalid = payload;
        invalid.rules = vec![json!({"type": "required_status_checks"})];
        assert!(rulesets_for_repository(&[invalid], "a/b", "a/b", &gate_contract(), &policy).is_err());
        assert!(rulesets_for_repository(&[], "a/b", "invalid", &gate_contract(), &policy).is_err());
    }

    #[test]
    fn protected_merge_ruleset_requires_the_reviewed_boundary() {
        let policy = json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}});
        let contract = gate_contract();
        let ruleset = json!({
            "target": "branch",
            "enforcement": "active",
            "bypass_actors": [],
            "conditions": {"ref_name": {"include": ["refs/heads/main"], "exclude": []}},
            "rules": [
                {"type": "deletion"},
                {"type": "non_fast_forward"},
                {"type": "required_linear_history"},
                {"type": "pull_request", "parameters": {"allowed_merge_methods": ["squash"]}},
                {"type": "required_status_checks", "parameters": {
                    "strict_required_status_checks_policy": true,
                    "required_status_checks": [{"context": "validate-merge", "integration_id": 15368}]
                }}
            ]
        });
        assert!(protected_merge_ruleset(&ruleset, "main", true, None, &contract, &policy).unwrap());
        assert!(!protected_merge_ruleset(&ruleset, "main", false, None, &contract, &policy).unwrap());
        let mut with_update = ruleset.clone();
        with_update["rules"].as_array_mut().unwrap().push(json!({"type": "update"}));
        assert!(!protected_merge_ruleset(&with_update, "main", true, None, &contract, &policy).unwrap());
        let queue = json!({"type": "merge_queue", "parameters": {}});
        assert!(!protected_merge_ruleset(&ruleset, "main", true, Some(&queue), &contract, &policy).unwrap());
        let mut queued_ruleset = ruleset.clone();
        queued_ruleset["rules"].as_array_mut().unwrap().push(queue.clone());
        queued_ruleset["rules"][4]["parameters"]["strict_required_status_checks_policy"] = json!(false);
        assert!(protected_merge_ruleset(&queued_ruleset, "main", true, Some(&queue), &contract, &policy).unwrap());
        let unmanaged = json!({
            "target": "branch",
            "enforcement": "active",
            "bypass_actors": [],
            "conditions": {"ref_name": {"include": ["refs/heads/feature"], "exclude": []}},
            "rules": [
                {"type": "deletion"},
                {"type": "non_fast_forward"},
                {"type": "required_linear_history"},
                {"type": "pull_request", "parameters": {"allowed_merge_methods": ["squash"]}},
                {"type": "required_status_checks", "parameters": {
                    "strict_required_status_checks_policy": true,
                    "required_status_checks": [{"context": "validate-merge-dev", "integration_id": 5609149}]
                }}
            ]
        });
        assert!(!protected_merge_ruleset(&unmanaged, "feature", false, None, &contract, &policy).unwrap());
        let mut extended = policy.clone();
        extended["branch_roles"]["canary"] = json!("canary");
        let mut extended_contract = contract.clone();
        extended_contract.contexts.insert(
            "canary".to_string(),
            [("merge_validation".to_string(), "validate-merge-canary".to_string())]
                .into_iter()
                .collect(),
        );
        let mut canary = unmanaged;
        canary["conditions"]["ref_name"]["include"] = json!(["refs/heads/canary"]);
        canary["rules"][4]["parameters"]["required_status_checks"][0] = json!({
            "context": "validate-merge-canary",
            "integration_id": 5609149
        });
        assert!(protected_merge_ruleset(&canary, "canary", false, None, &extended_contract, &extended).unwrap());
    }

    #[test]
    fn live_protection_fails_closed_for_private_queues_and_mismatched_rules() {
        struct Reader;
        impl crate::github::GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
                if path.contains("rulesets?") {
                    Ok(json!([
                        {"name": "Protect Stable Branch", "id": 1},
                        {"name": "Protect Development Branch", "id": 2}
                    ]))
                } else {
                    Ok(json!({}))
                }
            }
        }
        let policy = json!({
            "branch_roles": {"stable": "main", "development": "dev", "beta": "next"},
            "rulesets": [
                {"name": "Protect Stable Branch", "branch_role": "stable"},
                {"name": "Protect Development Branch", "branch_role": "development"}
            ]
        });
        let queue = json!({"type": "merge_queue", "parameters": {}});
        assert!(require_live_protection(
            &Reader,
            "fongap-labs/example",
            "fongap-labs/action-worker",
            true,
            Some(&queue),
            None,
            &gate_contract(),
            &policy
        )
        .is_err());
        assert!(require_live_protection(
            &Reader,
            "fongap-labs/example",
            "fongap-labs/action-worker",
            false,
            None,
            None,
            &gate_contract(),
            &policy
        )
        .is_err());
    }


    #[test]
    fn queue_parameters_follow_visibility_and_support() {
        let mut policy: Value = serde_json::from_str(include_str!("../../policies/rulesets.json")).unwrap();
        policy["merge_queue"]["public_parameters"] = json!({"max_entries_to_build": 3, "max_entries_to_merge": 5});
        let grants = json!({"example/project": ["pr", "merge-queue"]});
        let queue = |private, supported| {
            merge_queue_rule(&policy, "example/project", "main", &grants, private, supported).unwrap()
        };
        assert_eq!(queue(false, true).unwrap()["parameters"]["max_entries_to_build"], 3);
        assert_eq!(queue(false, true).unwrap()["parameters"]["max_entries_to_merge"], 5);
        assert_eq!(queue(true, true).unwrap()["parameters"]["max_entries_to_build"], 1);
        assert_eq!(queue(true, true).unwrap()["parameters"]["max_entries_to_merge"], 1);
        assert!(queue(true, false).is_none());
        let mut overrides = policy;
        overrides["merge_queue"]["repository_overrides"] = json!({"example/project": {"max_entries_to_build": 2}});
        assert_eq!(merge_queue_rule(&overrides, "example/project", "main", &grants, false, true).unwrap().unwrap()["parameters"]["max_entries_to_build"], 2);
        assert!(merge_queue_rule(&overrides, "example/project", "main", &grants, true, true).is_err());
    }

    #[test]
    fn managed_rulesets_apply_reserved_branches_and_queue() {
        let branch_policy = json!({
            "branch_roles": {"stable": "main", "beta": "next"}
        });
        let stable = json!({
            "name": "Main",
            "target": "branch",
            "enforcement": "active",
            "bypass_actors": [],
            "conditions": {},
            "rules": [{"type": "required_status_checks", "parameters": {"required_status_checks": [{"context": "x", "integration_id": 1}]}}],
            "branch_role": "stable"
        });
        let policy = json!({
            "schema_version": 1,
            "branch_roles": {"stable": "main", "beta": "next"},
            "rulesets": [stable],
            "reserved_branch_rulesets": []
        });
        let managed = |value: &serde_json::Value| {
            managed_repository_rulesets(
                value,
                "fongap-labs/delta",
                "fongap-labs/action-worker",
                &json!({"fongap-labs/delta": ["merge-queue"]}),
                &gate_contract(),
                &branch_policy,
                true,
                true,
            )
        };
        assert_eq!(managed(&policy).unwrap().len(), 1);
        let mut reserved = policy;
        reserved["reserved_branch_rulesets"] = json!([{"name": "Legacy", "ref": "refs/heads/legacy"}]);
        assert_eq!(managed(&reserved).unwrap().len(), 2);
        reserved["reserved_branch_rulesets"] = json!([{"name": "Main", "ref": "refs/heads/other"}]);
        assert!(managed(&reserved).is_err());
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
