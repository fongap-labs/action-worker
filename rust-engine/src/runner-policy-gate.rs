//! Rust implementation of the central runner policy rules used by the
//! downstream compatibility gate. Parity is proven with a recorded corpus.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerProfile {
    pub enabled: bool,
    pub backend: String,
    pub trust_domain: String,
    pub labels: Vec<String>,
    pub fallback_profiles: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerPolicy {
    pub schema_version: u64,
    pub profiles: BTreeMap<String, RunnerProfile>,
}

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn exact_keys(value: &Value, keys: &[&str]) -> bool {
    let fields = value.as_object().expect("record");
    fields.len() == keys.len() && keys.iter().all(|key| fields.contains_key(*key))
}

fn valid_profile_name(value: &str) -> bool {
    if value.is_empty() || value.len() > 64 {
        return false;
    }
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
}

fn valid_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}

fn parse_string_array(value: Option<&Value>, label: &str) -> Result<Vec<String>, String> {
    let Some(items) = value.and_then(Value::as_array) else {
        return Err(format!("{label} must be a unique runner label array."));
    };
    let mut unique = BTreeSet::new();
    for item in items {
        let Some(text) = item.as_str() else {
            return Err(format!("{label} must be a unique runner label array."));
        };
        if !valid_label(text) || !unique.insert(text.to_string()) {
            return Err(format!("{label} must be a unique runner label array."));
        }
    }
    Ok(items
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect())
}

fn validate_fallback_graph(profiles: &BTreeMap<String, RunnerProfile>) -> Result<(), String> {
    for (name, profile) in profiles {
        for fallback in &profile.fallback_profiles {
            match profiles.get(fallback) {
                None => {
                    return Err(format!(
                        "Runner fallback profile does not exist: {name} -> {fallback}."
                    ))
                }
                Some(target) if target.trust_domain != profile.trust_domain => {
                    return Err(format!(
                        "Runner fallback cannot cross trust domains: {name} -> {fallback}."
                    ))
                }
                _ => {}
            }
        }
    }
    let mut states: BTreeMap<String, u8> = BTreeMap::new();
    fn visit(
        name: &str,
        profiles: &BTreeMap<String, RunnerProfile>,
        states: &mut BTreeMap<String, u8>,
    ) -> Result<(), String> {
        match states.get(name).copied().unwrap_or(0) {
            1 => return Err(format!("Runner fallback cycle detected at profile: {name}.")),
            2 => return Ok(()),
            _ => {}
        }
        states.insert(name.to_string(), 1);
        if let Some(profile) = profiles.get(name) {
            for fallback in &profile.fallback_profiles {
                visit(fallback, profiles, states)?;
            }
        }
        states.insert(name.to_string(), 2);
        Ok(())
    }
    for name in profiles.keys() {
        visit(name, profiles, &mut states)?;
    }
    Ok(())
}

pub fn parse_runner_policy(value: &Value) -> Result<RunnerPolicy, String> {
    if !is_record(value)
        || value.get("schema_version").and_then(Value::as_i64) != Some(1)
        || !value.get("profiles").map(is_record).unwrap_or(false)
        || value
            .get("profiles")
            .and_then(Value::as_object)
            .map(Map::len)
            .unwrap_or(0)
            == 0
    {
        return Err("Runner Policy is invalid.".to_string());
    }
    let raw_profiles = value.get("profiles").and_then(Value::as_object).expect("profiles");
    let mut profiles = BTreeMap::new();
    for (name, raw) in raw_profiles {
        if !valid_profile_name(name)
            || !is_record(raw)
            || !exact_keys(
                raw,
                &["enabled", "backend", "trust_domain", "labels", "fallback_profiles"],
            )
            || !raw.get("enabled").and_then(Value::as_bool).is_some()
            || !raw.get("backend").and_then(Value::as_str).is_some()
            || !matches!(
                raw.get("backend").and_then(Value::as_str),
                Some("github-hosted" | "self-hosted")
            )
            || !matches!(
                raw.get("trust_domain").and_then(Value::as_str),
                Some("sandbox" | "control" | "privileged")
            )
        {
            return Err(format!("Runner profile is invalid: {name}."));
        }
        let labels = parse_string_array(raw.get("labels"), &format!("Runner profile labels: {name}"))?;
        let fallbacks = parse_string_array(
            raw.get("fallback_profiles"),
            &format!("Runner fallback profiles: {name}"),
        )?;
        let enabled = raw.get("enabled").and_then(Value::as_bool).expect("enabled");
        if enabled && labels.is_empty() {
            return Err(format!("Enabled runner profile has no labels: {name}."));
        }
        if fallbacks
            .iter()
            .any(|fallback| !valid_profile_name(fallback) || fallback == name)
        {
            return Err(format!("Runner fallback profile is invalid: {name}."));
        }
        profiles.insert(
            name.clone(),
            RunnerProfile {
                enabled,
                backend: raw.get("backend").and_then(Value::as_str).expect("backend").to_string(),
                trust_domain: raw
                    .get("trust_domain")
                    .and_then(Value::as_str)
                    .expect("trust_domain")
                    .to_string(),
                labels,
                fallback_profiles: fallbacks,
            },
        );
    }
    validate_fallback_graph(&profiles)?;
    Ok(RunnerPolicy {
        schema_version: 1,
        profiles,
    })
}

pub fn resolve_runner_profile(
    policy: &RunnerPolicy,
    requested: &str,
) -> Result<(String, RunnerProfile), String> {
    if !valid_profile_name(requested) {
        return Err(format!("Runner profile name is invalid: {requested}."));
    }
    if !policy.profiles.contains_key(requested) {
        return Err(format!("Runner profile is not configured: {requested}."));
    }
    let mut queue = vec![requested.to_string()];
    let mut visited = BTreeSet::new();
    while let Some(name) = queue.first().cloned() {
        queue.remove(0);
        if !visited.insert(name.clone()) {
            continue;
        }
        if let Some(profile) = policy.profiles.get(&name) {
            if profile.enabled {
                return Ok((name, profile.clone()));
            }
            queue.extend(profile.fallback_profiles.iter().cloned());
        }
    }
    Err(format!(
        "Runner profile has no enabled backend: {requested}."
    ))
}
