//! Pins the AI Review and PR triage agent models to Audit-Code.
//!
//! The repository variable is the single runtime authority. A failed gateway
//! preflight must never replace the previous working model routing.

use serde_json::{json, Map, Value};

use crate::ai::{
    parse_ai_agent_config, resolve_models_endpoint, AiAgentEntry, CurlProbeClient, ProbeClient,
};
use crate::github::GithubClient;
use crate::policy::{PolicyError, PolicyResult};

pub const VARIABLE_NAME: &str = "AW_AI_AGENT_CONFIG";

pub fn parse_review_model_policy(value: &Value) -> PolicyResult<String> {
    let valid = value.as_object().is_some_and(|object| {
        object.len() == 2
            && object.get("schema_version").and_then(Value::as_i64) == Some(1)
            && object.get("model").and_then(Value::as_str) == Some("Audit-Code")
    });
    if valid {
        Ok("Audit-Code".to_string())
    } else {
        Err(PolicyError::new(
            "::error::AI Review must use only Audit-Code.",
            65,
        ))
    }
}

fn entry_value(entry: &AiAgentEntry) -> Value {
    let mut object = Map::new();
    object.insert("enabled".to_string(), Value::Bool(entry.enabled));
    if let Some(model) = &entry.model {
        object.insert("model".to_string(), Value::String(model.clone()));
    }
    let routes: Map<String, Value> = entry
        .routes
        .iter()
        .map(|(name, model)| (name.clone(), json!({"model": model})))
        .collect();
    object.insert("routes".to_string(), Value::Object(routes));
    Value::Object(object)
}

pub fn apply_review_models(raw_config: &str, policy_value: &Value) -> PolicyResult<String> {
    let config = parse_ai_agent_config(raw_config)?;
    let model = parse_review_model_policy(policy_value)?;
    let original: Value = if raw_config.trim().is_empty() {
        json!({"schema_version": 1, "agents": {}})
    } else {
        serde_json::from_str(raw_config)
            .map_err(|_| PolicyError::new("::error::AW_AI_AGENT_CONFIG must be valid JSON.", 65))?
    };
    let mut agents = Map::new();
    if let Some(source) = original.get("agents").and_then(Value::as_object) {
        for (name, _) in source {
            if let Some(entry) = config.agents.get(name) {
                agents.insert(name.clone(), entry_value(entry));
            }
        }
    }
    agents.insert(
        "review".to_string(),
        json!({"enabled": true, "model": model, "routes": {}}),
    );
    if agents
        .get("triage")
        .and_then(|value| value.get("enabled"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        agents.insert(
            "triage".to_string(),
            json!({"enabled": true, "model": model, "routes": {}}),
        );
    }
    let result = json!({"schema_version": 1, "agents": agents}).to_string();
    parse_ai_agent_config(&result)?;
    Ok(result)
}

pub fn has_audit_code(value: &Value) -> bool {
    value
        .get("data")
        .and_then(Value::as_array)
        .is_some_and(|entries| {
            entries
                .iter()
                .any(|entry| entry.get("id").and_then(Value::as_str) == Some("Audit-Code"))
        })
}

pub fn report_review_variable_error(
    error: PolicyError,
    repository: &str,
    operation: &str,
) -> PolicyError {
    let forbidden = error.message.contains("HTTP 403") || error.message.contains("status 403");
    if forbidden {
        PolicyError::new(
            format!(
                "::error::Cannot {operation} GitHub Actions variable {VARIABLE_NAME} in {repository} (HTTP 403). Check AW_ADMIN_TOKEN repository access, Variables: Read and write permission, and organization approval."
            ),
            65,
        )
    } else {
        error
    }
}

pub fn check_audit_code_access(endpoint: &str, token: &str) -> PolicyResult<()> {
    if endpoint.is_empty() || token.is_empty() {
        return Err(PolicyError::new(
            "::error::AI Gateway URL and agent token are required.",
            65,
        ));
    }
    let client = CurlProbeClient;
    let response = client
        .request(
            "GET",
            &resolve_models_endpoint(endpoint),
            &[("Authorization".to_string(), format!("Bearer {token}"))],
            None,
            15_000,
        )
        .map_err(|_| PolicyError::new("::error::AI Gateway model access probe failed.", 65))?;
    if !(200..300).contains(&response.status) {
        return Err(PolicyError::new(
            format!(
                "::error::AI Gateway model access returned HTTP {}.",
                response.status
            ),
            65,
        ));
    }
    let payload: Value = serde_json::from_slice(&response.body).map_err(|_| {
        PolicyError::new("::error::AI Gateway model access returned invalid JSON.", 65)
    })?;
    if !has_audit_code(&payload) {
        return Err(PolicyError::new(
            "::error::AI Gateway has not authorized Audit-Code for its AGENT key. Configure a usable node mapping and AIG_ACCESS_MODELS_AGENT before syncing Action Worker.",
            65,
        ));
    }
    Ok(())
}

fn get_variable(client: &GithubClient, repository: &str) -> PolicyResult<String> {
    let response = client
        .get(&format!(
            "repos/{repository}/actions/variables/{VARIABLE_NAME}"
        ))
        .map_err(|error| {
            report_review_variable_error(
                PolicyError::new(error.message, 1),
                repository,
                "read",
            )
        })?;
    response
        .get("value")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| PolicyError::new("::error::AI agent variable response is invalid.", 65))
}

/// Compare the stored variable with the desired value after normalization.
/// A no-op needs no gateway or write access: the existing routing is already
/// the pinned policy, so a temporary gateway incident must not turn it red.
pub fn review_models_are_current(current: &str, next: &str) -> bool {
    let (Ok(current_value), Ok(next_value)) = (
        serde_json::from_str::<Value>(current),
        serde_json::from_str::<Value>(next),
    ) else {
        return false;
    };
    current_value == next_value
}

pub fn run(args: &[String]) -> PolicyResult<()> {
    let repository = args.first().map(String::as_str).unwrap_or("");
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    if !crate::is_repository_name(repository) || token.is_empty() {
        return Err(PolicyError::new(
            "::error::Review model sync requires a repository and admin token.",
            65,
        ));
    }
    let policy_text = std::fs::read_to_string("policies/review-models.json")
        .map_err(|_| PolicyError::new("Review model policy is unavailable.", 1))?;
    let policy: Value = serde_json::from_str(&policy_text)
        .map_err(|_| PolicyError::new("Review model policy is invalid.", 1))?;
    let client = GithubClient::from_env(&token);
    let current = get_variable(&client, repository)?;
    let next = apply_review_models(&current, &policy)?;
    if review_models_are_current(&current, &next) {
        println!("AI Review already uses Audit-Code.");
        return Ok(());
    }
    // Only gate a real change on gateway access. Fail closed before replacing
    // the previous working routing: an unavailable gateway keeps that routing.
    check_audit_code_access(
        &std::env::var("AI_GATEWAY_URL").unwrap_or_default(),
        &std::env::var("AI_GATEWAY_TOKEN").unwrap_or_default(),
    )?;
    client
        .request(
            "PATCH",
            &format!(
                "repos/{repository}/actions/variables/{VARIABLE_NAME}"
            ),
            Some(&json!({"name": VARIABLE_NAME, "value": next})),
        )
        .map_err(|error| {
            report_review_variable_error(
                PolicyError::new(error.message, 1),
                repository,
                "update",
            )
        })?;
    let saved = get_variable(&client, repository)?;
    if !review_models_are_current(&saved, &next) {
        return Err(PolicyError::new(
            "::error::AI Review model variable did not match source policy.",
            65,
        ));
    }
    println!("AI Review now uses Audit-Code; unrelated agents are unchanged.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::{ai_agent_model, enabled_ai_models};

    fn policy() -> Value {
        json!({"schema_version": 1, "model": "Audit-Code"})
    }

    #[test]
    fn review_policy_allows_only_audit_code_without_tiers() {
        assert_eq!(parse_review_model_policy(&policy()).unwrap(), "Audit-Code");
        assert!(parse_review_model_policy(&json!({"schema_version": 1, "model": "Audit-Pro"})).is_err());
        assert!(parse_review_model_policy(&json!({"schema_version": 1, "model": "Audit-Code", "routes": {"security": "Audit-Max"}})).is_err());
    }

    #[test]
    fn review_and_enabled_triage_use_audit_code_while_other_agents_stay_unchanged() {
        let current = json!({
            "schema_version": 1,
            "agents": {
                "triage": {"enabled": true, "model": "Audit-Pro"},
                "review": {"enabled": true, "model": "Audit-Pro", "routes": {
                    "security": {"model": "Audit-Ultra"},
                    "release": {"model": "Audit-Max"}
                }},
                "writing": {"enabled": true, "model": "Editor-Air"}
            }
        })
        .to_string();
        let updated: Value = serde_json::from_str(&apply_review_models(&current, &policy()).unwrap()).unwrap();
        assert_eq!(
            updated["agents"]["writing"],
            json!({"enabled": true, "model": "Editor-Air", "routes": {}})
        );
        let config = parse_ai_agent_config(&updated.to_string()).unwrap();
        assert_eq!(enabled_ai_models(&config, Some(&["triage", "review"])), ["Audit-Code"]);
        for route in ["code", "workflow", "release", "security", "architecture", "deep"] {
            assert_eq!(ai_agent_model(&config, "review", Some(route)).unwrap(), "Audit-Code");
        }
        assert_eq!(ai_agent_model(&config, "triage", None).unwrap(), "Audit-Code");
    }

    #[test]
    fn disabled_triage_remains_disabled() {
        let initial = json!({
            "schema_version": 1,
            "agents": {"triage": {"enabled": false}, "writing": {"enabled": true, "model": "Editor-Air"}}
        })
        .to_string();
        let config = parse_ai_agent_config(&apply_review_models(&initial, &policy()).unwrap()).unwrap();
        assert_eq!(config.agents["triage"].enabled, false);
        assert_eq!(ai_agent_model(&config, "review", Some("security")).unwrap(), "Audit-Code");
    }

    #[test]
    fn current_review_models_need_no_sync_or_gateway_probe() {
        let current = json!({
            "agents": {"review": {"enabled": true, "model": "Audit-Code", "routes": {}}},
            "schema_version": 1
        })
        .to_string();
        let next = apply_review_models(&current, &policy()).unwrap();
        assert!(review_models_are_current(&current, &next));
        assert!(!review_models_are_current("{}", &next));
        assert!(!review_models_are_current("not json", &next));
        let stale = json!({
            "schema_version": 1,
            "agents": {"review": {"enabled": true, "model": "Audit-Pro", "routes": {}}}
        })
        .to_string();
        assert!(!review_models_are_current(&stale, &next));
    }

    #[test]
    fn model_preflight_recognizes_audit_code_only() {
        assert!(has_audit_code(&json!({"data": [{"id": "Audit-Code"}]})));
        assert!(!has_audit_code(&json!({"data": [{"id": "Audit-Max"}, {"id": "Audit-Pro"}]})));
        assert!(!has_audit_code(&json!({"data": []})));
        assert!(!has_audit_code(&json!({"error": "unauthorized"})));
    }

    #[test]
    fn variable_permission_failures_identify_the_admin_scope() {
        for operation in ["read", "update"] {
            let mapped = report_review_variable_error(
                PolicyError::new(
                    "gh: Resource not accessible by personal access token (HTTP 403)",
                    1,
                ),
                "fongap-labs/action-worker",
                operation,
            );
            assert_eq!(mapped.code, 65);
            assert!(mapped.message.contains(&format!("Cannot {operation} GitHub Actions variable AW_AI_AGENT_CONFIG")));
            assert!(mapped.message.contains("AW_ADMIN_TOKEN"));
            assert!(mapped.message.contains("Variables: Read and write"));
        }
        let original = PolicyError::new("gh: Not Found (HTTP 404)", 1);
        assert_eq!(
            report_review_variable_error(original.clone(), "fongap-labs/action-worker", "read"),
            original
        );
    }
}
