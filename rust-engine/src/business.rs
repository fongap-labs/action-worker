//! Business repository preflight checks.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const PREFLIGHT_TOOLS: [&str; 6] = ["npm", "pnpm", "node", "python", "python3", "cargo"];
pub const MAX_BUSINESS_CHECKS: usize = 12;
pub const MAX_CHECK_ARGS: usize = 20;
pub const MAX_ARG_LENGTH: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreflightCheck {
    pub id: String,
    pub command: String,
    pub args: Vec<String>,
    pub mode: String,
}

fn invalid(message: &str) -> PolicyError {
    PolicyError::new(message, 65)
}

pub fn parse_business_checks(value: Option<&Value>) -> PolicyResult<Vec<PreflightCheck>> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let object = value
        .as_object()
        .filter(|object| {
            let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
            keys.sort_unstable();
            keys == ["checks", "schema_version"]
        })
        .filter(|object| object.get("schema_version").and_then(Value::as_i64) == Some(1))
        .filter(|object| {
            object
                .get("checks")
                .and_then(Value::as_array)
                .is_some_and(|checks| checks.len() <= MAX_BUSINESS_CHECKS)
        })
        .ok_or_else(|| invalid("Business preflight config is invalid."))?;
    let mut ids = std::collections::BTreeSet::new();
    let mut checks = Vec::new();
    for entry in object
        .get("checks")
        .and_then(Value::as_array)
        .unwrap_or(&Vec::new())
    {
        let entry_object = entry.as_object();
        let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
        let command = entry.get("command").and_then(Value::as_str).unwrap_or("");
        let mode = entry.get("mode").and_then(Value::as_str).unwrap_or("");
        let args = entry.get("args").and_then(Value::as_array);
        let exact_keys = entry_object.is_some_and(|object| {
            let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
            keys.sort_unstable();
            keys == ["args", "command", "id", "mode"]
        });
        let id_pattern = regex::Regex::new(r"^[a-z][a-z0-9-]{0,63}$").expect("check id");
        let args_valid = args.is_some_and(|items| {
            items.len() <= MAX_CHECK_ARGS
                && items.iter().all(|arg| {
                    arg.as_str().is_some_and(|arg| {
                        !arg.is_empty()
                            && arg.len() <= MAX_ARG_LENGTH
                            && !arg.contains(['\r', '\n', '\0'])
                    })
                })
        });
        if !exact_keys
            || !id_pattern.is_match(id)
            || !ids.insert(id.to_string())
            || !PREFLIGHT_TOOLS.contains(&command)
            || !matches!(mode, "quick" | "full")
            || !args_valid
        {
            return Err(invalid("Business preflight check is invalid or duplicated."));
        }
        checks.push(PreflightCheck {
            id: id.to_string(),
            command: command.to_string(),
            args: args
                .unwrap_or(&Vec::new())
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect(),
            mode: mode.to_string(),
        });
    }
    Ok(checks)
}

pub fn execute_business_checks(
    project_root: &str,
    checks: &[PreflightCheck],
    mode: &str,
) -> PolicyResult<()> {
    for check in checks {
        if mode == "quick" && check.mode != "quick" {
            continue;
        }
        let command = if cfg!(windows) && matches!(check.command.as_str(), "npm" | "pnpm") {
            format!("{}.cmd", check.command)
        } else {
            check.command.clone()
        };
        println!("[preflight] {}: {command} {}", check.id, check.args.join(" "));
        let status = std::process::Command::new(&command)
            .args(&check.args)
            .current_dir(project_root)
            .status();
        match status {
            Ok(status) if status.success() => {}
            Ok(status) => {
                return Err(PolicyError::new(
                    format!("Business preflight failed: {}", check.id),
                    status.code().map(|code| code as u8).unwrap_or(66),
                ))
            }
            Err(_) => {
                return Err(PolicyError::new(
                    format!("Business preflight failed: {}", check.id),
                    66,
                ))
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BusinessResult {
    pub files: Vec<String>,
    pub checks: Vec<PreflightCheck>,
}

fn read_optional_json(path: &std::path::Path) -> PolicyResult<Option<Value>> {
    if !path.exists() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(path).map_err(|error| PolicyError::new(error.to_string(), 1))?;
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| PolicyError::new(error.to_string(), 1))
}

fn exists_file(path: &std::path::Path) -> bool {
    std::fs::metadata(path)
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
}

pub fn inspect_business_project(
    project_root: &str,
    runner_policy: &crate::runner_policy_gate::RunnerPolicy,
    contract: &Value,
) -> PolicyResult<BusinessResult> {
    let root = std::path::absolute(project_root)
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    let mut files = Vec::new();
    let mut directories = vec![".github".to_string()];
    let products = root.join("projects");
    if products.exists() {
        let mut names: Vec<String> = std::fs::read_dir(&products)
            .map_err(|error| PolicyError::new(error.to_string(), 1))?
            .filter_map(Result::ok)
            .filter(|entry| entry.path().is_dir())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| crate::product::is_product_name(name))
            .collect();
        names.sort();
        for name in names {
            directories.push(format!("projects/{name}"));
        }
    }
    for folder in directories {
        for name in ["release.manifest.json", "deploy.json"] {
            let relative = format!("{folder}/{name}");
            let Some(value) = read_optional_json(&root.join(&relative))? else {
                continue;
            };
            files.push(relative.clone());
            if name == "release.manifest.json" {
                let manifest = crate::release::parse_release_build_manifest(&value, contract)?;
                let build_root = root.join(manifest.root.clone().unwrap_or_default());
                for build in &manifest.builds {
                    let (_, profile) = crate::runner_policy_gate::resolve_runner_profile(
                        runner_policy,
                        &build.runner_profile,
                    )
                    .map_err(|error| PolicyError::new(error, 65))?;
                    if profile.trust_domain != "sandbox" {
                        return Err(PolicyError::new(
                            format!("Release {relative}/{} must use sandbox runner.", build.id),
                            65,
                        ));
                    }
                    let mut scripts = vec![build.script.clone()];
                    if let Some(acceptance) = &build.acceptance_script {
                        scripts.push(acceptance.clone());
                    }
                    for script in scripts {
                        if !exists_file(&build_root.join(&script)) {
                            return Err(PolicyError::new(
                                format!("Missing release script in {relative}: {script}"),
                                65,
                            ));
                        }
                    }
                }
            } else {
                let manifest = crate::deploy_manifest::parse_deploy_manifest(&value)?;
                crate::runner_policy_gate::resolve_runner_profile(
                    runner_policy,
                    &manifest_runner_profile(&manifest),
                )
                .map_err(|error| PolicyError::new(error, 65))?;
            }
        }
    }
    let root_layout = files.iter().any(|path| path.starts_with(".github/"));
    let product_layout = files.iter().any(|path| path.starts_with("projects/"));
    if root_layout && product_layout {
        return Err(PolicyError::new(
            "Repository cannot mix root and projects/ product manifests.",
            65,
        ));
    }
    let checks = parse_business_checks(
        read_optional_json(&root.join(".github").join("preflight.json"))?.as_ref(),
    )?;
    Ok(BusinessResult { files, checks })
}

fn manifest_runner_profile(manifest: &crate::deploy_manifest::DeployManifest) -> String {
    match manifest {
        crate::deploy_manifest::DeployManifest::V1(value) => value.runner_profile.clone(),
        crate::deploy_manifest::DeployManifest::V2(value) => value.runner_profile.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn check(id: &str, command: &str, mode: &str) -> Value {
        json!({"id": id, "command": command, "mode": mode, "args": ["run", "test"]})
    }

    #[test]
    fn business_projects_are_inspected_from_disk() {
        use crate::runner_policy_gate::{RunnerPolicy, RunnerProfile};
        let root = std::env::temp_dir().join(format!(
            "aw-business-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(root.join(".github")).unwrap();
        std::fs::write(
            root.join(".github/release.manifest.json"),
            json!({
                "schema_version": 1,
                "artifact_name": "release",
                "target_repository": "fongap-labs/target",
                "release_key": "example",
                "release_name": "Example",
                "release_notes": "Notes",
                "license_expression": "MIT",
                "node_version_file": "",
                "python_version_file": "",
                "sbom_asset": "",
                "builds": [{"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "build.mjs", "assets": ["a.tar.gz"], "attest_asset": ""}]
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(root.join("build.mjs"), "").unwrap();
        let policy = RunnerPolicy {
            schema_version: 1,
            profiles: std::collections::BTreeMap::from([(
                "linux-standard".to_string(),
                RunnerProfile {
                    enabled: true,
                    backend: "github-hosted".to_string(),
                    trust_domain: "sandbox".to_string(),
                    labels: vec![],
                    fallback_profiles: vec![],
                },
            )]),
        };
        let result = inspect_business_project(root.to_str().unwrap(), &policy, &json!({})).unwrap();
        assert_eq!(result.files, [".github/release.manifest.json"]);
        std::fs::create_dir_all(root.join("projects/alpha")).unwrap();
        std::fs::write(
            root.join("projects/alpha/deploy.json"),
            json!({
                "schema_version": "1",
                "adapter": "source-script",
                "automatic": false,
                "ignore_docs_only": false,
                "runner_profile": "linux-standard",
                "environment": "production",
                "entrypoint": "deploy.sh"
            })
            .to_string(),
        )
        .unwrap();
        assert!(inspect_business_project(root.to_str().unwrap(), &policy, &json!({})).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn business_checks_are_bounded_and_allowlisted() {
        let config = json!({"schema_version": 1, "checks": [check("unit", "npm", "quick"), check("types", "cargo", "full")]});
        let checks = parse_business_checks(Some(&config)).unwrap();
        assert_eq!(checks.len(), 2);
        assert_eq!(checks[0].command, "npm");
        assert!(parse_business_checks(None).unwrap().is_empty());
        for invalid in [
            json!({"schema_version": 2, "checks": []}),
            json!({"schema_version": 1, "checks": [], "extra": true}),
            json!({"schema_version": 1, "checks": [check("Unit", "npm", "quick")]}),
            json!({"schema_version": 1, "checks": [check("unit", "bash", "quick")]}),
            json!({"schema_version": 1, "checks": [check("unit", "npm", "slow")]}),
            json!({"schema_version": 1, "checks": [check("unit", "npm", "quick"), check("unit", "npm", "quick")]}),
            json!({"schema_version": 1, "checks": [{"id": "unit", "command": "npm", "mode": "quick", "args": ["line\nbreak"]}]}),
            json!({"schema_version": 1, "checks": [{"id": "unit", "command": "npm", "mode": "quick", "args": [""]}]}),
        ] {
            assert!(parse_business_checks(Some(&invalid)).is_err(), "{invalid}");
        }
    }
}
