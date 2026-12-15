//! AI agent configuration and endpoint access probes.
//!
//! Model selection is policy: `AW_AI_AGENT_CONFIG` is the single runtime
//! authority. Endpoint probes retry only transient failures and never print
//! provider response bodies or authentication headers.

use std::collections::{BTreeMap, BTreeSet};
use std::process::Command;

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiAgentEntry {
    pub enabled: bool,
    pub model: Option<String>,
    pub routes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AiAgentConfig {
    pub agents: BTreeMap<String, AiAgentEntry>,
}

fn contract(message: impl Into<String>) -> PolicyError {
    PolicyError::new(message, 65)
}

fn validate_name(value: &str, label: &str) -> PolicyResult<String> {
    let name = value.trim();
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || !bytes[0].is_ascii_lowercase()
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
    {
        return Err(contract(format!(
            "::error::{label} must use lower-kebab-case."
        )));
    }
    Ok(name.to_string())
}

pub fn parse_ai_agent_config(raw: &str) -> PolicyResult<AiAgentConfig> {
    if raw.trim().is_empty() {
        return Ok(AiAgentConfig::default());
    }
    let value: Value = serde_json::from_str(raw)
        .map_err(|_| contract("::error::AW_AI_AGENT_CONFIG must be valid JSON."))?;
    let object = value
        .as_object()
        .filter(|object| object.get("schema_version").and_then(Value::as_i64) == Some(1))
        .and_then(|object| object.get("agents"))
        .and_then(Value::as_object)
        .ok_or_else(|| {
            contract("::error::AW_AI_AGENT_CONFIG must contain schema_version=1 and agents.")
        })?;
    let mut agents = BTreeMap::new();
    for (raw_name, raw_agent) in object {
        let name = validate_name(raw_name, "AI agent name")?;
        let agent = raw_agent.as_object().ok_or_else(|| {
            contract(format!(
                "::error::AW_AI_AGENT_CONFIG agent \"{name}\" must define enabled as a boolean."
            ))
        })?;
        let enabled = agent.get("enabled").and_then(Value::as_bool).ok_or_else(|| {
            contract(format!(
                "::error::AW_AI_AGENT_CONFIG agent \"{name}\" must define enabled as a boolean."
            ))
        })?;
        let model = match agent.get("model") {
            None => None,
            Some(value) => {
                let model = value.as_str().unwrap_or("").trim();
                if model.is_empty() {
                    return Err(contract(format!(
                        "::error::AW_AI_AGENT_CONFIG agent \"{name}\" has an invalid model."
                    )));
                }
                Some(model.to_string())
            }
        };
        let mut routes = BTreeMap::new();
        if let Some(raw_routes) = agent.get("routes") {
            let routes_object = raw_routes.as_object().ok_or_else(|| {
                contract(format!(
                    "::error::AW_AI_AGENT_CONFIG agent \"{name}\" routes must be an object."
                ))
            })?;
            for (raw_route, raw_value) in routes_object {
                let route = validate_name(raw_route, &format!("AI agent route for {name}"))?;
                let model = raw_value
                    .as_object()
                    .and_then(|value| value.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| {
                        contract(format!(
                            "::error::AW_AI_AGENT_CONFIG route \"{name}.{route}\" must define a non-empty model."
                        ))
                    })?;
                routes.insert(route, model.to_string());
            }
        }
        if enabled && model.is_none() && routes.is_empty() {
            return Err(contract(format!(
                "::error::AW_AI_AGENT_CONFIG enabled agent \"{name}\" must define model or routes."
            )));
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

pub fn enabled_ai_models(config: &AiAgentConfig, selected: Option<&[&str]>) -> Vec<String> {
    let selected: Option<BTreeSet<&str>> = selected.map(|names| names.iter().copied().collect());
    let mut models = BTreeSet::new();
    for (name, agent) in &config.agents {
        if selected.as_ref().is_some_and(|set| !set.contains(name.as_str())) || !agent.enabled {
            continue;
        }
        if let Some(model) = &agent.model {
            models.insert(model.clone());
        }
        for model in agent.routes.values() {
            models.insert(model.clone());
        }
    }
    models.into_iter().collect()
}

pub fn required_pr_ai_models(
    config: &AiAgentConfig,
    explicit_model: &str,
) -> PolicyResult<Vec<String>> {
    let mut models: BTreeSet<String> =
        enabled_ai_models(config, Some(&["triage", "review"]))
            .into_iter()
            .collect();
    let model = explicit_model.trim();
    if !model.is_empty() && model != "auto" {
        models.insert(model.to_string());
    }
    if models.is_empty() {
        return Err(contract(
            "ERROR: enabled PR AI agents and explicit bootstrap define no models.",
        ));
    }
    Ok(models.into_iter().collect())
}

pub fn resolve_models_endpoint(base_url: &str) -> String {
    let gateway = base_url.trim_end_matches('/');
    if let Some(prefix) = gateway.strip_suffix("/chat/completions") {
        return format!("{prefix}/models");
    }
    if gateway.ends_with("/v1") {
        return format!("{gateway}/models");
    }
    format!("{gateway}/v1/models")
}

pub fn resolve_completions_endpoint(base_url: &str) -> String {
    let gateway = base_url.trim_end_matches('/');
    if gateway.ends_with("/chat/completions") {
        return gateway.to_string();
    }
    if gateway.ends_with("/v1") {
        return format!("{gateway}/chat/completions");
    }
    format!("{gateway}/v1/chat/completions")
}

pub fn completion_has_text(value: &Value) -> bool {
    let Some(choices) = value.get("choices").and_then(Value::as_array) else {
        return false;
    };
    choices.iter().any(|choice| {
        let Some(content) = choice.get("message").and_then(|message| message.get("content")) else {
            return false;
        };
        match content {
            Value::String(text) => !text.trim().is_empty(),
            Value::Array(parts) => parts.iter().any(|part| {
                part.get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| !text.trim().is_empty())
            }),
            _ => false,
        }
    })
}

pub fn ai_agent_model(
    config: &AiAgentConfig,
    agent_name: &str,
    route_name: Option<&str>,
) -> PolicyResult<String> {
    let agent = config
        .agents
        .get(agent_name)
        .filter(|agent| agent.enabled)
        .ok_or_else(|| contract(format!("::error::AI agent \"{agent_name}\" is disabled.")))?;
    let routed = route_name
        .and_then(|route| agent.routes.get(route))
        .cloned()
        .unwrap_or_default();
    let model = if routed.is_empty() {
        agent.model.clone().unwrap_or_default()
    } else {
        routed
    };
    if model.is_empty() {
        let suffix = route_name
            .map(|route| format!(" route \"{route}\""))
            .unwrap_or_default();
        return Err(contract(format!(
            "::error::AI agent \"{agent_name}\"{suffix} has no configured model."
        )));
    }
    Ok(model)
}

pub fn visible_model_ids(value: &Value) -> PolicyResult<Vec<String>> {
    let data = value
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| contract("ERROR: AI endpoint /v1/models returned an invalid payload."))?;
    let ids: BTreeSet<String> = data
        .iter()
        .filter_map(|entry| entry.get("id").and_then(Value::as_str))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect();
    Ok(ids.into_iter().collect())
}

pub fn retryable_probe_status(status: u16) -> bool {
    status == 408 || status == 429 || (500..=599).contains(&status)
}

pub fn probe_retry_delay_ms(retry_after: Option<&str>, attempt: u32) -> u64 {
    let fallback = (1000u64 * 2u64.pow(attempt.saturating_sub(1))).min(30_000);
    let Some(text) = retry_after else {
        return fallback;
    };
    let text = text.trim();
    if let Ok(seconds) = text.parse::<f64>() {
        if seconds.is_finite() {
            return ((seconds * 1000.0) as u64).clamp(1000, 30_000);
        }
    }
    fallback
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeResponse {
    pub status: u16,
    pub retry_after: Option<String>,
    pub body: Vec<u8>,
}

pub trait ProbeClient {
    fn request(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<&[u8]>,
        timeout_ms: u64,
    ) -> Result<ProbeResponse, String>;
}

#[allow(clippy::too_many_arguments)]
pub fn request_with_transient_retry(
    client: &dyn ProbeClient,
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    timeout_ms: u64,
    max_attempts: u32,
    wait: &mut dyn FnMut(u64),
    on_retry: &mut dyn FnMut(&str, u32, u64),
) -> PolicyResult<ProbeResponse> {
    if max_attempts < 1 || max_attempts > 3 {
        return Err(contract("ERROR: Invalid AI endpoint retry count."));
    }
    let mut last_error = String::new();
    for attempt in 1..=max_attempts {
        let response = match client.request(method, url, headers, body, timeout_ms) {
            Ok(response) => Some(response),
            Err(error) => {
                last_error = error;
                None
            }
        };
        if let Some(response) = &response {
            if !retryable_probe_status(response.status) || attempt == max_attempts {
                return Ok(response.clone());
            }
        } else if attempt == max_attempts {
            break;
        }
        let delay = probe_retry_delay_ms(
            response.as_ref().and_then(|item| item.retry_after.as_deref()),
            attempt,
        );
        on_retry(
            &match &response {
                Some(response) => format!("HTTP {}", response.status),
                None => "network".to_string(),
            },
            attempt,
            delay,
        );
        wait(delay);
    }
    if last_error.is_empty() {
        Err(contract(
            "ERROR: AI endpoint probe exhausted bounded retries.",
        ))
    } else {
        Err(contract(
            "ERROR: AI endpoint probe failed to connect after bounded retries.",
        ))
    }
}

/// Executes probes through curl. Authorization headers and JSON bodies cross
/// a private temporary file and stdin, never the process argument list.
pub struct CurlProbeClient;

impl ProbeClient for CurlProbeClient {
    fn request(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<&[u8]>,
        timeout_ms: u64,
    ) -> Result<ProbeResponse, String> {
        let directory = std::env::temp_dir().join(format!(
            "aw-ai-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&directory).map_err(|_| "probe setup failed".to_string())?;
        let body_path = directory.join("body");
        let response_path = directory.join("response");
        let headers_path = directory.join("headers");
        if let Some(body) = body {
            std::fs::write(&body_path, body).map_err(|_| "probe setup failed".to_string())?;
        }
        let mut command = Command::new("curl");
        command.args([
            "--silent",
            "--show-error",
            "--max-time",
            &format!("{:.3}", timeout_ms as f64 / 1000.0),
            "--output",
        ]);
        command.arg(&response_path);
        command.arg("--dump-header").arg(&headers_path);
        command.args(["--write-out", "%{http_code}", "--request", method]);
        for (name, value) in headers {
            command.arg("--header").arg(format!("{name}: {value}"));
        }
        if body.is_some() {
            command.arg("--data-binary").arg(format!("@{}", body_path.display()));
        }
        command.arg(url);
        let output = command.output().map_err(|_| "probe failed".to_string())?;
        let result = (|| {
            if !output.status.success() {
                return Err("probe failed".to_string());
            }
            let status = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse::<u16>()
                .map_err(|_| "probe failed".to_string())?;
            let raw_headers = std::fs::read_to_string(&headers_path).unwrap_or_default();
            let retry_after = raw_headers.lines().rev().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.trim()
                    .eq_ignore_ascii_case("retry-after")
                    .then(|| value.trim().to_string())
            });
            let response = std::fs::read(&response_path).unwrap_or_default();
            Ok(ProbeResponse {
                status,
                retry_after,
                body: response,
            })
        })();
        let _ = std::fs::remove_dir_all(&directory);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(raw: Value) -> AiAgentConfig {
        parse_ai_agent_config(&raw.to_string()).unwrap()
    }

    #[test]
    fn models_endpoint_follows_the_configured_base_url() {
        for (base, expected) in [
            ("https://api.example.test", "https://api.example.test/v1/models"),
            ("https://api.example.test/v1", "https://api.example.test/v1/models"),
            (
                "https://api.example.test/v1/chat/completions",
                "https://api.example.test/v1/models",
            ),
        ] {
            assert_eq!(resolve_models_endpoint(base), expected);
        }
    }

    #[test]
    fn preflight_derives_only_enabled_pr_agent_models() {
        let value = config(json!({
            "schema_version": 1,
            "agents": {
                "triage": {"enabled": true, "model": "Code-Air"},
                "review": {"enabled": true, "model": "Code-Pro", "routes": {
                    "release": {"model": "Code-Max"},
                    "deep": {"model": "Code-Ultra"}
                }},
                "writing": {"enabled": true, "model": "Pro"}
            }
        }));
        assert_eq!(
            required_pr_ai_models(&value, "").unwrap(),
            ["Code-Air", "Code-Max", "Code-Pro", "Code-Ultra"]
        );
        let disabled = config(json!({
            "schema_version": 1,
            "agents": {
                "review": {"enabled": false, "model": "Audit-Pro"},
                "writing": {"enabled": true, "model": "Editor-Air"}
            }
        }));
        assert_eq!(
            required_pr_ai_models(&disabled, "Editor-Air").unwrap(),
            ["Editor-Air"]
        );
        assert!(required_pr_ai_models(&disabled, "").is_err());
    }

    #[test]
    fn model_selection_requires_an_enabled_agent_and_route() {
        let value = config(json!({
            "schema_version": 1,
            "agents": {"review": {"enabled": true, "model": "Code-Pro", "routes": {"deep": {"model": "Code-Ultra"}}}}}
        ));
        assert_eq!(ai_agent_model(&value, "review", None).unwrap(), "Code-Pro");
        assert_eq!(ai_agent_model(&value, "review", Some("deep")).unwrap(), "Code-Ultra");
        assert_eq!(ai_agent_model(&value, "review", Some("missing")).unwrap(), "Code-Pro");
        assert!(ai_agent_model(&value, "triage", None).is_err());
    }

    #[test]
    fn agent_config_rejects_malformed_entries() {
        for invalid in [
            json!({"schema_version": 2, "agents": {}}),
            json!({"schema_version": 1, "agents": {"Review": {"enabled": true, "model": "m"}}}),
            json!({"schema_version": 1, "agents": {"review": {"enabled": "yes", "model": "m"}}}),
            json!({"schema_version": 1, "agents": {"review": {"enabled": true}}}),
            json!({"schema_version": 1, "agents": {"review": {"enabled": true, "routes": {"deep": {}}}}}),
        ] {
            assert!(parse_ai_agent_config(&invalid.to_string()).is_err());
        }
        assert_eq!(parse_ai_agent_config("").unwrap(), AiAgentConfig::default());
    }

    #[test]
    fn visible_models_and_completion_text_are_structural() {
        assert_eq!(
            visible_model_ids(&json!({"data": [{"id": "Code-Pro"}, {"id": "Code-Air"}, {"id": "Code-Pro"}]}))
                .unwrap(),
            ["Code-Air", "Code-Pro"]
        );
        assert!(visible_model_ids(&json!({"models": []})).is_err());
        assert!(completion_has_text(&json!({"choices": [{"message": {"content": "OK"}}]})));
        assert!(completion_has_text(&json!({"choices": [{"message": {"content": [{"text": "OK"}]}}]})));
        assert!(!completion_has_text(&json!({"choices": [{"message": {"content": ""}}]})));
        assert!(!completion_has_text(&json!({"choices": []})));
        assert!(!completion_has_text(&json!({"error": {"message": "model unavailable"}})));
    }

    #[test]
    fn retry_policy_is_bounded_and_status_aware() {
        assert!(retryable_probe_status(429));
        assert!(retryable_probe_status(503));
        assert!(retryable_probe_status(408));
        for status in [401, 403, 404] {
            assert!(!retryable_probe_status(status));
        }
        assert_eq!(probe_retry_delay_ms(Some("3"), 1), 3000);
        assert_eq!(probe_retry_delay_ms(Some("300"), 1), 30_000);
        assert_eq!(probe_retry_delay_ms(None, 2), 2000);
        assert_eq!(probe_retry_delay_ms(Some("not-a-date"), 2), 2000);
    }

    struct FakeClient {
        responses: std::cell::RefCell<Vec<Result<ProbeResponse, String>>>,
        calls: std::cell::Cell<u32>,
    }

    impl FakeClient {
        fn new(responses: Vec<Result<ProbeResponse, String>>) -> Self {
            Self {
                responses: std::cell::RefCell::new(responses),
                calls: std::cell::Cell::new(0),
            }
        }
    }

    impl ProbeClient for FakeClient {
        fn request(
            &self,
            _method: &str,
            _url: &str,
            _headers: &[(String, String)],
            _body: Option<&[u8]>,
            _timeout_ms: u64,
        ) -> Result<ProbeResponse, String> {
            self.calls.set(self.calls.get() + 1);
            self.responses.borrow_mut().remove(0)
        }
    }

    fn response(status: u16, retry_after: Option<&str>) -> ProbeResponse {
        ProbeResponse {
            status,
            retry_after: retry_after.map(str::to_string),
            body: Vec::new(),
        }
    }

    #[test]
    fn transient_probe_failures_retry_and_permanent_ones_do_not() {
        let client = FakeClient::new(vec![
            Ok(response(429, Some("3"))),
            Ok(response(503, None)),
            Ok(response(200, None)),
        ]);
        let mut delays = Vec::new();
        let mut notices = Vec::new();
        let result = request_with_transient_retry(
            &client,
            "GET",
            "https://example.test/v1/models",
            &[],
            None,
            100,
            3,
            &mut |delay| delays.push(delay),
            &mut |reason, _, _| notices.push(reason.to_string()),
        )
        .unwrap();
        assert_eq!(result.status, 200);
        assert_eq!(client.calls.get(), 3);
        assert_eq!(delays, vec![3000, 2000]);
        assert_eq!(notices, ["HTTP 429", "HTTP 503"]);

        let client = FakeClient::new(vec![Ok(response(401, None))]);
        let result = request_with_transient_retry(
            &client,
            "GET",
            "https://example.test/v1/models",
            &[],
            None,
            100,
            3,
            &mut |_| panic!("must not wait on HTTP 401"),
            &mut |_, _, _| {},
        )
        .unwrap();
        assert_eq!(result.status, 401);
        assert_eq!(client.calls.get(), 1);
    }

    #[test]
    fn exhausted_probe_retries_never_claim_success_or_leak_errors() {
        let client = FakeClient::new(vec![Ok(response(429, Some("0"))); 3]);
        let result = request_with_transient_retry(
            &client,
            "GET",
            "https://example.test/v1/models",
            &[],
            None,
            100,
            3,
            &mut |_| {},
            &mut |_, _, _| {},
        )
        .unwrap();
        assert_eq!(result.status, 429);
        assert_eq!(client.calls.get(), 3);

        let client = FakeClient::new(vec![
            Err("Bearer secret-should-never-appear".to_string()),
            Err("Bearer secret-should-never-appear".to_string()),
            Err("Bearer secret-should-never-appear".to_string()),
        ]);
        let mut delays = Vec::new();
        let error = request_with_transient_retry(
            &client,
            "GET",
            "https://example.test/v1/models",
            &[],
            None,
            100,
            3,
            &mut |delay| delays.push(delay),
            &mut |_, _, _| {},
        )
        .unwrap_err();
        assert!(error.message.contains("failed to connect after bounded retries"));
        assert!(!error.message.contains("secret-should-never-appear"));
        assert_eq!(client.calls.get(), 3);
        assert_eq!(delays, vec![1000, 2000]);
    }
}
