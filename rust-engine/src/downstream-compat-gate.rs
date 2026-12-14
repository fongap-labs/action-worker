//! Rust implementation of the downstream runner compatibility gate.
//!
//! Shared compatibility checks for public and private downstream manifests.

use crate::runner_policy_gate::{resolve_runner_profile, RunnerPolicy};
use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Consumer {
    pub repository: String,
    pub path: String,
    pub runner_profile: String,
}

pub fn is_manifest_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    let manifest = matches!(parts.last(), Some(&"release.manifest.json" | &"deploy.json"));
    if !manifest {
        return false;
    }
    match parts.as_slice() {
        [".github", _] => true,
        ["projects", project, _] => {
            !project.is_empty()
                && *project != "."
                && *project != ".."
                && project
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        }
        _ => false,
    }
}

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

pub fn url_encode_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

pub fn url_encode_path(value: &str) -> String {
    value
        .split('/')
        .map(url_encode_component)
        .collect::<Vec<_>>()
        .join("/")
}

pub fn decode_manifest_content(content: &Value) -> Result<Vec<u8>, String> {
    if content.get("encoding").and_then(Value::as_str) != Some("base64") {
        return Err("Downstream manifest contents are invalid.".to_string());
    }
    let encoded: String = content
        .get("content")
        .and_then(Value::as_str)
        .ok_or("Downstream manifest contents are invalid.".to_string())?
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    if encoded.len() > 131_072 {
        return Err("Downstream manifest is oversized.".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| "Downstream manifest encoding is invalid.".to_string())?;
    if base64::engine::general_purpose::STANDARD.encode(&bytes) != encoded {
        return Err("Downstream manifest encoding is invalid.".to_string());
    }
    Ok(bytes)
}

pub fn collect_private_consumers<F>(
    mut get_json: F,
) -> Result<(usize, Vec<Consumer>), String>
where
    F: FnMut(&str) -> Result<Value, String>,
{
    let mut repository_count = 0;
    let mut consumers = Vec::new();
    for page in 1..=5 {
        let response = get_json(&format!(
            "installation/repositories?per_page=100&page={page}"
        ))?;
        let repositories = response
            .get("repositories")
            .and_then(Value::as_array)
            .ok_or("Private repository listing is invalid.".to_string())?;
        for repository in repositories {
            if repository.get("private").and_then(Value::as_bool) != Some(true)
                || repository.get("archived").and_then(Value::as_bool) == Some(true)
            {
                continue;
            }
            let full_name = repository
                .get("full_name")
                .and_then(Value::as_str)
                .ok_or("Private repository identity is invalid.".to_string())?;
            let branch = repository
                .get("default_branch")
                .and_then(Value::as_str)
                .ok_or("Private repository identity is invalid.".to_string())?;
            let (owner, name) = full_name
                .split_once('/')
                .ok_or("Private repository identity is invalid.".to_string())?;
            if owner != "fongap-labs"
                || name.is_empty()
                || !name.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')
                })
                || branch.is_empty()
                || !branch.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b'/')
                })
            {
                return Err("Private repository identity is invalid.".to_string());
            }
            repository_count += 1;
            let encoded_branch = url_encode_component(branch);
            let tree = get_json(&format!(
                "repos/{full_name}/git/trees/{encoded_branch}?recursive=1"
            ))?;
            if tree.get("truncated").and_then(Value::as_bool) != Some(false) {
                return Err("Private repository tree is truncated or unavailable.".to_string());
            }
            let entries = tree
                .get("tree")
                .and_then(Value::as_array)
                .ok_or("Private repository tree is invalid.".to_string())?;
            for entry in entries {
                let path = entry.get("path").and_then(Value::as_str).unwrap_or("");
                if entry.get("type").and_then(Value::as_str) != Some("blob")
                    || !is_manifest_path(path)
                {
                    continue;
                }
                let contents = get_json(&format!(
                    "repos/{full_name}/contents/{}?ref={encoded_branch}",
                    url_encode_path(path)
                ))?;
                let bytes = decode_manifest_content(&contents)?;
                let manifest: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| "Private downstream manifest is invalid.".to_string())?;
                consumers.extend(profiles_from_manifest(full_name, path, &manifest)?);
            }
        }
        if repositories.len() < 100 {
            return Ok((repository_count, consumers));
        }
    }
    Err("Private repository inventory exceeded 500 repositories.".to_string())
}

/// Private repository names and manifest paths stay out of public workflow logs.
pub fn private_compatibility_failures(
    consumers: &[Consumer],
    runner_policy: &RunnerPolicy,
) -> Vec<String> {
    let mut failures = Vec::new();
    for consumer in consumers {
        let expected = if consumer.path.contains("release.manifest.json") {
            "sandbox"
        } else {
            "privileged"
        };
        let declared = runner_policy.profiles.get(&consumer.runner_profile);
        let valid_reserved = declared.is_some_and(|profile| {
            !profile.enabled
                && profile.fallback_profiles.is_empty()
                && profile.trust_domain == expected
        });
        let valid_enabled = resolve_runner_profile(runner_policy, &consumer.runner_profile)
            .is_ok_and(|(_, profile)| profile.trust_domain == expected);
        if !valid_reserved && !valid_enabled {
            let identity = format!("{}/{}", consumer.repository, consumer.path);
            let digest = Sha256::digest(identity.as_bytes());
            let fingerprint = digest[..6]
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            failures.push(fingerprint);
        }
    }
    failures
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        collect_private_consumers, is_manifest_path, private_compatibility_failures, Consumer,
    };
    use crate::runner_policy_gate::parse_runner_policy;

    fn policy() -> crate::runner_policy_gate::RunnerPolicy {
        parse_runner_policy(&json!({
            "schema_version": 1,
            "profiles": {
                "linux-standard": {
                    "enabled": true,
                    "backend": "github-hosted",
                    "trust_domain": "sandbox",
                    "labels": ["ubuntu-24.04"],
                    "fallback_profiles": []
                },
                "production-deploy": {
                    "enabled": true,
                    "backend": "github-hosted",
                    "trust_domain": "privileged",
                    "labels": ["ubuntu-24.04"],
                    "fallback_profiles": []
                },
                "planned-release": {
                    "enabled": false,
                    "backend": "github-hosted",
                    "trust_domain": "sandbox",
                    "labels": [],
                    "fallback_profiles": []
                },
                "planned-deploy": {
                    "enabled": false,
                    "backend": "github-hosted",
                    "trust_domain": "privileged",
                    "labels": [],
                    "fallback_profiles": []
                },
                "disabled-fallback-release": {
                    "enabled": false,
                    "backend": "github-hosted",
                    "trust_domain": "sandbox",
                    "labels": [],
                    "fallback_profiles": ["planned-release"]
                }
            }
        }))
        .expect("test runner policy is valid")
    }

    #[test]
    fn manifest_inventory_matches_only_supported_paths() {
        for path in [
            ".github/release.manifest.json",
            ".github/deploy.json",
            "projects/desktop/release.manifest.json",
            "projects/desktop/deploy.json",
        ] {
            assert!(is_manifest_path(path), "{path}");
        }
        for path in [
            "release.manifest.json",
            ".github/workflows/release.manifest.json",
            "projects/desktop/config/deploy.json",
            "projects//deploy.json",
            "projects/../deploy.json",
        ] {
            assert!(!is_manifest_path(path), "{path}");
        }
    }

    #[test]
    fn private_scan_accepts_reserved_profiles_and_hides_invalid_paths() {
        let policy = policy();
        let consumers = [
            Consumer {
                repository: "fongap-labs/private-sample".to_string(),
                path: ".github/release.manifest.json#linux".to_string(),
                runner_profile: "planned-release".to_string(),
            },
            Consumer {
                repository: "fongap-labs/private-sample".to_string(),
                path: "projects/app/deploy.json".to_string(),
                runner_profile: "planned-deploy".to_string(),
            },
            Consumer {
                repository: "fongap-labs/private-sensitive".to_string(),
                path: "projects/private-product/deploy.json".to_string(),
                runner_profile: "linux-standard".to_string(),
            },
            Consumer {
                repository: "fongap-labs/private-sensitive".to_string(),
                path: "projects/private-product/deploy.json".to_string(),
                runner_profile: "unconfigured-build".to_string(),
            },
            Consumer {
                repository: "fongap-labs/private-sensitive".to_string(),
                path: "projects/private-product/deploy.json".to_string(),
                runner_profile: "planned-release".to_string(),
            },
            Consumer {
                repository: "fongap-labs/private-sensitive".to_string(),
                path: ".github/release.manifest.json#linux".to_string(),
                runner_profile: "disabled-fallback-release".to_string(),
            },
        ];

        let failures = private_compatibility_failures(&consumers, &policy);
        assert_eq!(failures.len(), 4);
        for failure in failures {
            assert_eq!(failure.len(), 12);
            assert!(!failure.contains("private-sensitive"));
            assert!(!failure.contains("private-product"));
        }
    }

    #[test]
    fn private_inventory_reads_only_installed_private_repository_manifests() {
        use base64::Engine;
        use serde_json::json;

        let manifest = json!({
            "builds": [{ "id": "windows", "runner_profile": "windows-build" }]
        });
        let encoded = base64::engine::general_purpose::STANDARD
            .encode(serde_json::to_vec(&manifest).expect("manifest serializes"));
        let mut calls = Vec::new();
        let (repositories, consumers) = collect_private_consumers(|url| {
            calls.push(url.to_string());
            if url.starts_with("installation/repositories?") {
                return Ok(json!({
                    "repositories": [
                        { "full_name": "fongap-labs/private-app", "default_branch": "main", "private": true },
                        { "full_name": "fongap-labs/public-app", "default_branch": "main", "private": false },
                        { "full_name": "fongap-labs/archived-app", "default_branch": "main", "private": true, "archived": true }
                    ]
                }));
            }
            if url.contains("/git/trees/") {
                return Ok(json!({
                    "truncated": false,
                    "tree": [
                        { "path": "projects/example/release.manifest.json", "type": "blob" },
                        { "path": "projects/example/nested/deploy.json", "type": "blob" }
                    ]
                }));
            }
            if url.contains("/contents/") {
                return Ok(json!({ "encoding": "base64", "content": encoded }));
            }
            Err("unexpected inventory request".to_string())
        })
        .expect("complete private inventory is readable");

        assert_eq!(repositories, 1);
        assert_eq!(consumers.len(), 1);
        assert_eq!(consumers[0].runner_profile, "windows-build");
        assert_eq!(calls.iter().filter(|url| url.contains("/git/trees/")).count(), 1);
        assert_eq!(calls.iter().filter(|url| url.contains("/contents/")).count(), 1);
    }

    #[test]
    fn private_inventory_fails_closed_on_truncated_trees() {
        use serde_json::json;

        let error = collect_private_consumers(|url| {
            if url.starts_with("installation/repositories?") {
                Ok(json!({
                    "repositories": [
                        { "full_name": "fongap-labs/private-app", "default_branch": "main", "private": true }
                    ]
                }))
            } else {
                Ok(json!({ "truncated": true, "tree": [] }))
            }
        })
        .expect_err("truncated inventory is not complete");

        assert!(error.contains("truncated"));
        assert!(!error.contains("private-app"));
    }
}
