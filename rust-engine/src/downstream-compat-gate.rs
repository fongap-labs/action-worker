//! Rust implementation of the downstream runner compatibility gate.
//!
//! Built on the merged runner-policy rules; parity is proven with a recorded
//! TypeScript corpus.

use crate::runner_policy_gate::{resolve_runner_profile, RunnerPolicy};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Consumer {
    pub repository: String,
    pub path: String,
    pub runner_profile: String,
}

/// Mirrors `compatibilityRegressions`.
pub fn compatibility_regressions(
    consumers: &[Consumer],
    baseline: &RunnerPolicy,
    candidate: &RunnerPolicy,
) -> Vec<String> {
    let mut findings = Vec::new();
    for consumer in consumers {
        let before = match resolve_runner_profile(baseline, &consumer.runner_profile) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let after = match resolve_runner_profile(candidate, &consumer.runner_profile) {
            Ok(value) => value,
            Err(error) => {
                findings.push(format!(
                    "{}/{}: runner {} became unavailable: {error}",
                    consumer.repository, consumer.path, consumer.runner_profile
                ));
                continue;
            }
        };
        if before.0 != after.0
            || before.1.backend != after.1.backend
            || before.1.trust_domain != after.1.trust_domain
            || before.1.labels != after.1.labels
        {
            findings.push(format!(
                "{}/{}: runner {} changed from {} {} to {} {}",
                consumer.repository,
                consumer.path,
                consumer.runner_profile,
                before.0,
                before.1.labels.join(","),
                after.0,
                after.1.labels.join(",")
            ));
        }
    }
    findings
}

/// Mirrors `profilesFromManifest` for the runner-profile fields the gate uses.
pub fn profiles_from_manifest(
    repository: &str,
    path: &str,
    manifest: &serde_json::Value,
) -> Result<Vec<Consumer>, String> {
    if path.ends_with("/release.manifest.json") || path == "release.manifest.json" {
        let builds = manifest
            .get("builds")
            .and_then(serde_json::Value::as_array)
            .ok_or("Release build manifest is invalid.")?;
        let mut consumers = Vec::new();
        for build in builds {
            let id = build
                .get("id")
                .and_then(serde_json::Value::as_str)
                .ok_or("Release build matrix entry is invalid.")?;
            let profile = build
                .get("runner_profile")
                .and_then(serde_json::Value::as_str)
                .ok_or("Release build matrix entry is invalid.")?;
            consumers.push(Consumer {
                repository: repository.to_string(),
                path: format!("{path}#{id}"),
                runner_profile: profile.to_string(),
            });
        }
        return Ok(consumers);
    }
    let profile = manifest
        .get("runner_profile")
        .and_then(serde_json::Value::as_str)
        .ok_or("Deploy manifest is invalid.")?;
    Ok(vec![Consumer {
        repository: repository.to_string(),
        path: path.to_string(),
        runner_profile: profile.to_string(),
    }])
}
