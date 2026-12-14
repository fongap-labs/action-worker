//! Deterministic PR execution planning.
//!
//! The plan answers three questions for a pull request: whether real CI is
//! required, which tests are in scope, and whether the advisory AI review is
//! enabled. It never decides a merge gate on its own and never calls GitHub.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub struct PlanOptions {
    pub review_mode: String,
    pub effort_override: String,
    pub model_override: String,
    pub agent_override: String,
}

#[derive(Debug, Clone)]
pub struct AiAgentEntry {
    pub enabled: bool,
    pub model: Option<String>,
    pub routes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default)]
pub struct AiAgentConfig {
    pub agents: BTreeMap<String, AiAgentEntry>,
}

#[derive(Debug, Clone)]
pub struct PlanPolicies {
    pub checks: Value,
    pub tests: Value,
    pub review: Value,
    pub triage: Value,
    pub execution: Value,
    pub ai_agents: AiAgentConfig,
}

const REVIEW_AGENTS: [&str; 6] = [
    "none",
    "code",
    "workflow",
    "security",
    "architecture",
    "release",
];

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn validate_name(value: &str, label: &str) -> Result<String, String> {
    let name = value.trim();
    let bytes = name.as_bytes();
    let valid = bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-');
    if !valid {
        return Err(format!("::error::{label} must use lower-kebab-case."));
    }
    Ok(name.to_string())
}

/// Parses `AW_AI_AGENT_CONFIG` with the same authority the TypeScript runtime used.
pub fn parse_ai_agent_config(raw: &str) -> Result<AiAgentConfig, String> {
    if raw.trim().is_empty() {
        return Ok(AiAgentConfig::default());
    }
    let value: Value = serde_json::from_str(raw)
        .map_err(|_| "::error::AW_AI_AGENT_CONFIG must be valid JSON.".to_string())?;
    if !is_record(&value)
        || value.get("schema_version").and_then(Value::as_i64) != Some(1)
        || !value.get("agents").is_some_and(is_record)
    {
        return Err(
            "::error::AW_AI_AGENT_CONFIG must contain schema_version=1 and agents.".to_string(),
        );
    }

    let mut agents = BTreeMap::new();
    for (raw_name, raw_agent) in value["agents"].as_object().expect("agents record") {
        let name = validate_name(raw_name, "AI agent name")?;
        let enabled = raw_agent
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| {
                format!(
                    "::error::AW_AI_AGENT_CONFIG agent \"{name}\" must define enabled as a boolean."
                )
            })?;

        let model = match raw_agent.get("model") {
            None => None,
            Some(Value::String(text)) if !text.trim().is_empty() => Some(text.trim().to_string()),
            Some(_) => {
                return Err(format!(
                    "::error::AW_AI_AGENT_CONFIG agent \"{name}\" has an invalid model."
                ))
            }
        };

        let mut routes = BTreeMap::new();
        if let Some(raw_routes) = raw_agent.get("routes") {
            let routes_object = raw_routes.as_object().ok_or_else(|| {
                format!("::error::AW_AI_AGENT_CONFIG agent \"{name}\" routes must be an object.")
            })?;
            for (raw_route, raw_value) in routes_object {
                let route = validate_name(raw_route, &format!("AI agent route for {name}"))?;
                let route_model = raw_value
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        format!(
                            "::error::AW_AI_AGENT_CONFIG route \"{name}.{route}\" must define a non-empty model."
                        )
                    })?;
                routes.insert(route, route_model.to_string());
            }
        }

        if enabled && model.is_none() && routes.is_empty() {
            return Err(format!(
                "::error::AW_AI_AGENT_CONFIG enabled agent \"{name}\" must define model or routes."
            ));
        }

        agents.insert(
            name,
            AiAgentEntry {
                enabled,
                model,
                routes,
            },
        );
    }
    Ok(AiAgentConfig { agents })
}

/// Invalid runtime configuration disables advisory review instead of failing
/// deterministic governance; the caller prints the returned warning.
pub fn parse_ai_agent_config_or_default(raw: &str) -> (AiAgentConfig, Option<String>) {
    match parse_ai_agent_config(raw) {
        Ok(config) => (config, None),
        Err(error) => (
            AiAgentConfig::default(),
            Some(format!(
                "::warning::AI Agent configuration is invalid; advisory review is disabled for this run: {error}"
            )),
        ),
    }
}

pub fn is_ai_agent_enabled(config: &AiAgentConfig, name: &str) -> bool {
    config.agents.get(name).is_some_and(|agent| agent.enabled)
}

pub fn ai_agent_model(
    config: &AiAgentConfig,
    name: &str,
    route: Option<&str>,
) -> Result<String, String> {
    let agent = config
        .agents
        .get(name)
        .filter(|agent| agent.enabled)
        .ok_or_else(|| format!("::error::AI agent \"{name}\" is disabled."))?;
    let routed = route
        .and_then(|route| agent.routes.get(route))
        .cloned()
        .unwrap_or_default();
    let model = if !routed.is_empty() {
        routed
    } else {
        agent.model.clone().unwrap_or_default()
    };
    if model.is_empty() {
        let suffix = route
            .map(|route| format!(" route \"{route}\""))
            .unwrap_or_default();
        return Err(format!(
            "::error::AI agent \"{name}\"{suffix} has no configured model."
        ));
    }
    Ok(model)
}

fn string_list(value: &Value, label: &str) -> Result<Vec<String>, String> {
    value
        .as_array()
        .ok_or_else(|| format!("::error::Invalid {label} policy."))?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("::error::Invalid {label} policy."))
        })
        .collect()
}

fn required_list(policy: &Value, key: &str, label: &str) -> Result<Vec<String>, String> {
    policy
        .get(key)
        .ok_or_else(|| format!("::error::Invalid {label} policy."))
        .and_then(|value| string_list(value, label))
}

fn mapped_list(
    policy: &Value,
    map_key: &str,
    key: &str,
    label: &str,
) -> Result<Vec<String>, String> {
    let map = policy
        .get(map_key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("::error::Invalid {label} policy."))?;
    match map.get(key) {
        Some(value) => string_list(value, label),
        None => Ok(Vec::new()),
    }
}

fn optional_text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn optional_number(value: &Value, key: &str, label: &str) -> Result<Option<f64>, String> {
    match value.get(key) {
        None => Ok(None),
        Some(item) => item
            .as_f64()
            .map(Some)
            .ok_or_else(|| format!("::error::Invalid {label} policy.")),
    }
}

pub fn load_policies(policy_dir: &str, ai_agents: AiAgentConfig) -> Result<PlanPolicies, String> {
    let load = |name: &str| -> Result<Value, String> {
        let path = Path::new(policy_dir).join(format!("{name}.json"));
        let raw = fs::read_to_string(&path)
            .map_err(|_| format!("::error::Missing PR policy: {}.", path.display()))?;
        serde_json::from_str(&raw).map_err(|_| format!("::error::Invalid {name} policy."))
    };
    Ok(PlanPolicies {
        checks: load("checks")?,
        tests: load("tests")?,
        review: load("review")?,
        triage: load("triage")?,
        execution: load("execution")?,
        ai_agents,
    })
}

/// Resolves the fixed job-local context file or an inline JSON document.
pub fn read_context_argument(
    argument: &str,
    loader: impl FnOnce(&str) -> Result<String, String>,
) -> Result<String, String> {
    if argument == "@pr-context-file" {
        let path = std::env::temp_dir().join("pr-context.json");
        return loader(&path.to_string_lossy());
    }
    if argument.starts_with('@') {
        return Err("::error::Unsupported PR context input reference.".to_string());
    }
    Ok(argument.to_string())
}

pub fn validate_context(value: &Value) -> Result<(), String> {
    let valid = is_record(value)
        && ["project_types", "change_areas", "declared_impacts"]
            .iter()
            .all(|key| {
                value
                    .get(*key)
                    .and_then(Value::as_array)
                    .is_some_and(|items| items.iter().all(Value::is_string))
            })
        && ["low", "medium", "high"]
            .contains(&value.get("risk").and_then(Value::as_str).unwrap_or(""));
    if valid {
        Ok(())
    } else {
        Err("::error::Invalid PR context format.".to_string())
    }
}

fn context_list<'a>(context: &'a Value, key: &str) -> &'a [Value] {
    context[key].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn has_item(context: &Value, key: &str, expected: &str) -> bool {
    context_list(context, key)
        .iter()
        .any(|item| item.as_str() == Some(expected))
}

fn has_any(context: &Value, key: &str, expected: &[&str]) -> bool {
    expected.iter().any(|item| has_item(context, key, item))
}

fn select_agent(context: &Value) -> &'static str {
    if has_item(context, "change_areas", "security")
        || has_item(context, "declared_impacts", "security")
    {
        return "security";
    }
    if has_any(
        context,
        "declared_impacts",
        &[
            "breaking",
            "migration",
            "api",
            "deployment",
            "compatibility",
        ],
    ) {
        return "architecture";
    }
    if has_item(context, "change_areas", "workflow") {
        return "workflow";
    }
    if has_item(context, "change_areas", "release")
        || has_item(context, "declared_impacts", "release")
    {
        return "release";
    }
    if has_any(context, "change_areas", &["source", "script", "container"]) {
        return "code";
    }
    "none"
}

fn unique_sorted(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut sorted: Vec<String> = values.into_iter().collect();
    sorted.sort();
    sorted.dedup();
    sorted
}

fn require_range(value: f64, minimum: i64, maximum: i64, message: &str) -> Result<f64, String> {
    if !value.is_finite()
        || value.fract() != 0.0
        || value < minimum as f64
        || value > maximum as f64
    {
        return Err(message.to_string());
    }
    Ok(value)
}

pub fn resolve_plan(
    context: &Value,
    policies: &PlanPolicies,
    options: &PlanOptions,
) -> Result<Value, String> {
    validate_context(context)?;

    let checks = {
        let mut names = required_list(&policies.checks, "always", "checks")?;
        for area in context_list(context, "change_areas")
            .iter()
            .filter_map(Value::as_str)
        {
            names.extend(mapped_list(
                &policies.checks,
                "by_change_area",
                area,
                "checks",
            )?);
        }
        for impact in context_list(context, "declared_impacts")
            .iter()
            .filter_map(Value::as_str)
        {
            names.extend(mapped_list(
                &policies.checks,
                "by_impact",
                impact,
                "checks",
            )?);
        }
        unique_sorted(names)
    };

    let trigger_areas = required_list(&policies.tests, "trigger_change_areas", "tests")?;
    let full_impacts = required_list(&policies.tests, "full_impacts", "tests")?;
    let should_run_tests = context_list(context, "change_areas")
        .iter()
        .filter_map(Value::as_str)
        .any(|area| trigger_areas.iter().any(|item| item == area))
        || context_list(context, "declared_impacts")
            .iter()
            .filter_map(Value::as_str)
            .any(|impact| full_impacts.iter().any(|item| item == impact));

    let mut test_names: Vec<String> = Vec::new();
    if should_run_tests {
        for project in context_list(context, "project_types")
            .iter()
            .filter_map(Value::as_str)
        {
            test_names.extend(mapped_list(
                &policies.tests,
                "by_project_type",
                project,
                "tests",
            )?);
        }
    }
    for impact in context_list(context, "declared_impacts")
        .iter()
        .filter_map(Value::as_str)
    {
        test_names.extend(mapped_list(
            &policies.tests,
            "impact_tests",
            impact,
            "tests",
        )?);
    }
    let tests = unique_sorted(test_names);

    let ci = policies
        .execution
        .get("ci")
        .ok_or("::error::Invalid execution policy.")?;
    let required_areas = required_list(ci, "required_change_areas", "execution")?;
    let required_impacts = required_list(ci, "required_impacts", "execution")?;
    let ci_required = ci.get("required_for_all_prs").and_then(Value::as_bool) == Some(true)
        || context_list(context, "change_areas")
            .iter()
            .filter_map(Value::as_str)
            .any(|area| required_areas.iter().any(|item| item == area))
        || context_list(context, "declared_impacts")
            .iter()
            .filter_map(Value::as_str)
            .any(|impact| required_impacts.iter().any(|item| item == impact));

    let mut review_agent = select_agent(context).to_string();
    if options.agent_override != "auto" {
        if !REVIEW_AGENTS.contains(&options.agent_override.as_str()) {
            return Err(
                "::error::review_agent only supports auto/none/code/workflow/security/architecture/release."
                    .to_string(),
            );
        }
        review_agent = options.agent_override.clone();
    }

    let mut review_required = review_agent != "none";
    if options.review_mode == "off" {
        review_required = false;
        review_agent = "none".to_string();
    } else if options.review_mode != "inherit" && options.review_mode != "on" {
        return Err("::error::review_mode only supports inherit/on/off.".to_string());
    } else if !is_ai_agent_enabled(&policies.ai_agents, "review") {
        review_required = false;
        review_agent = "none".to_string();
    } else if options.review_mode == "on" {
        review_required = true;
        if review_agent == "none" {
            review_agent = "code".to_string();
        }
    }

    let route_severity =
        if context["risk"].as_str() == Some("high") || context["risk"].as_str() == Some("medium") {
            "low"
        } else {
            "medium"
        };

    let agents = policies.review.get("agents").and_then(Value::as_object);
    let runtime = policies
        .review
        .get("runtime")
        .cloned()
        .unwrap_or(Value::Null);

    let mut review_model = String::new();
    let mut review_effort = "low".to_string();
    let mut review_rule = String::new();
    let mut review_llm_timeout = 0.0f64;
    let mut review_task_timeout = 0.0f64;
    let mut review_concurrency = 0.0f64;
    let mut review_resume_attempts = 0.0f64;
    let mut review_resume_backoff = 0.0f64;
    let mut triage_required = false;
    let mut triage_model = String::new();
    let mut triage_timeout = 0.0f64;

    if review_agent != "none" {
        let agent = agents
            .and_then(|agents| agents.get(&review_agent))
            .cloned()
            .unwrap_or(Value::Null);
        review_model = if options.model_override != "auto" {
            options.model_override.clone()
        } else {
            ai_agent_model(&policies.ai_agents, "review", Some(&review_agent))?
        };
        review_effort = optional_text(&agent, "effort").unwrap_or_else(|| "medium".to_string());
        review_rule = optional_text(&agent, "rule").unwrap_or_default();
        review_llm_timeout =
            optional_number(&runtime, "llm_timeout_seconds", "review")?.unwrap_or(300.0);
        review_task_timeout = optional_number(&agent, "task_timeout_minutes", "review")?
            .or(optional_number(&runtime, "task_timeout_minutes", "review")?)
            .unwrap_or(2.0);
        review_concurrency = optional_number(&runtime, "concurrency", "review")?.unwrap_or(1.0);
        review_resume_attempts =
            optional_number(&runtime, "resume_attempts", "review")?.unwrap_or(1.0);
        review_resume_backoff =
            optional_number(&runtime, "resume_backoff_seconds", "review")?.unwrap_or(15.0);

        if is_ai_agent_enabled(&policies.ai_agents, "review")
            && is_ai_agent_enabled(&policies.ai_agents, "triage")
        {
            let triage_agents = required_list(&policies.triage, "enabled_agents", "triage")?;
            if triage_agents.iter().any(|item| item == &review_agent) {
                triage_required = true;
                triage_model = ai_agent_model(&policies.ai_agents, "triage", None)?;
                triage_timeout =
                    optional_number(&policies.triage, "timeout_seconds", "triage")?.unwrap_or(60.0);
            }
        }
    }

    if options.effort_override != "inherit" {
        if !["low", "medium", "high"].contains(&options.effort_override.as_str()) {
            return Err(
                "::error::review_effort only supports inherit/low/medium/high.".to_string(),
            );
        }
        review_effort = options.effort_override.clone();
    }
    if options.model_override != "auto" {
        review_model = options.model_override.clone();
    }

    if !review_required {
        review_agent = "none".to_string();
        review_model.clear();
        review_rule.clear();
        review_llm_timeout = 0.0;
        review_task_timeout = 0.0;
        review_concurrency = 0.0;
        review_resume_attempts = 0.0;
        review_resume_backoff = 0.0;
        triage_required = false;
        triage_model.clear();
        triage_timeout = 0.0;
    } else {
        review_llm_timeout = require_range(
            review_llm_timeout,
            1,
            600,
            "::error::review_llm_timeout must be 1-600 seconds.",
        )?;
        review_task_timeout = require_range(
            review_task_timeout,
            1,
            30,
            "::error::review_task_timeout must be 1-30 minutes.",
        )?;
        review_concurrency = require_range(
            review_concurrency,
            1,
            8,
            "::error::review_concurrency must be 1-8.",
        )?;
        review_resume_attempts = require_range(
            review_resume_attempts,
            0,
            5,
            "::error::review_resume_attempts must be 0-5.",
        )?;
        review_resume_backoff = require_range(
            review_resume_backoff,
            1,
            120,
            "::error::review_resume_backoff_seconds must be 1-120 seconds.",
        )?;
        if review_model.is_empty() {
            return Err("::error::Invalid review_model configuration.".to_string());
        }
    }

    if triage_required {
        if triage_model.is_empty() {
            return Err("::error::triage_model is invalid.".to_string());
        }
        triage_timeout = require_range(
            triage_timeout,
            1,
            300,
            "::error::triage_timeout must be 1-300 seconds.",
        )?;
    }

    let mut plan = Map::new();
    plan.insert("context".to_string(), context.clone());
    plan.insert("checks".to_string(), Value::from(checks));
    plan.insert("tests".to_string(), Value::from(tests));
    plan.insert("ci_required".to_string(), Value::from(ci_required));
    plan.insert("review_required".to_string(), Value::from(review_required));
    plan.insert("review_agent".to_string(), Value::from(review_agent));
    plan.insert("review_model".to_string(), Value::from(review_model));
    plan.insert("review_rule".to_string(), Value::from(review_rule));
    plan.insert(
        "review_llm_timeout".to_string(),
        Value::from(review_llm_timeout as i64),
    );
    plan.insert(
        "review_task_timeout".to_string(),
        Value::from(review_task_timeout as i64),
    );
    plan.insert(
        "review_concurrency".to_string(),
        Value::from(review_concurrency as i64),
    );
    plan.insert(
        "review_resume_attempts".to_string(),
        Value::from(review_resume_attempts as i64),
    );
    plan.insert(
        "review_resume_backoff_seconds".to_string(),
        Value::from(review_resume_backoff as i64),
    );
    plan.insert("triage_required".to_string(), Value::from(triage_required));
    plan.insert("triage_model".to_string(), Value::from(triage_model));
    plan.insert(
        "triage_timeout".to_string(),
        Value::from(triage_timeout as i64),
    );
    plan.insert("review_effort".to_string(), Value::from(review_effort));
    plan.insert("route_severity".to_string(), Value::from(route_severity));
    Ok(Value::Object(plan))
}
