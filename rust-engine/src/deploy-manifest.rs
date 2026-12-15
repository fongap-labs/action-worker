//! Deploy manifest contracts.
//!
//! schema 1 declares one environment for the whole repository. schema 2
//! declares several environments, each with its own triggers.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::cron::parse_cron_schedule;
use crate::policy::{PolicyError, PolicyResult};

pub const WHOLE_REPOSITORY_PATH: &str = "**";
pub const ROOT_DEPLOY_MANIFEST_PATH: &str = ".github/deploy.json";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployManifestV1 {
    pub automatic: bool,
    pub ignore_docs_only: bool,
    pub runner_profile: String,
    pub environment: String,
    pub entrypoint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushTrigger {
    Whole,
    Paths(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DeployTriggerDeclaration {
    pub push: Option<PushTrigger>,
    pub schedule: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DeployEnvironmentDeclaration {
    pub triggers: Option<DeployTriggerDeclaration>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployManifestV2 {
    pub root: String,
    pub entrypoint: String,
    pub runner_profile: String,
    pub ignore_docs_only: bool,
    pub environments: BTreeMap<String, DeployEnvironmentDeclaration>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeployManifest {
    V1(DeployManifestV1),
    V2(DeployManifestV2),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployEnvironmentPlan {
    pub environment: String,
    pub push_paths: Option<Vec<String>>,
    pub schedule: Vec<String>,
    pub declares_triggers: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeployPlan {
    pub schema_version: String,
    pub adapter: String,
    pub root: String,
    pub entrypoint: String,
    pub runner_profile: String,
    pub ignore_docs_only: bool,
    pub environments: Vec<DeployEnvironmentPlan>,
}

fn name_pattern(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

pub fn is_deploy_environment_name(value: &str) -> bool {
    name_pattern(value)
}

fn exact_keys(object: &serde_json::Map<String, Value>, expected: &[&str]) -> PolicyResult<()> {
    let mut actual: Vec<&str> = object.keys().map(String::as_str).collect();
    actual.sort_unstable();
    let mut wanted = expected.to_vec();
    wanted.sort_unstable();
    if actual != wanted {
        return Err(PolicyError::new("Deploy manifest keys are invalid.", 65));
    }
    Ok(())
}

fn is_safe_relative_path(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && !value.starts_with('/')
        && !(value.len() >= 2 && value.as_bytes()[0].is_ascii_alphabetic() && value.as_bytes()[1] == b':')
        && !value.split(['\\', '/']).any(|part| part == "..")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'/' | b'-'))
}

fn trigger_path_valid(value: &str) -> bool {
    let base = value.strip_suffix("/**").unwrap_or(value);
    !base.is_empty() && crate::product::is_repository_relative_path(base)
}

fn parse_schedule(value: Option<&Value>, environment: &str) -> PolicyResult<()> {
    let invalid = || {
        PolicyError::new(
            format!("Deploy schedule is invalid for environment {environment}."),
            65,
        )
    };
    let items = match value {
        Some(value) => value.as_array().ok_or_else(invalid)?,
        None => return Ok(()),
    };
    if items.is_empty() || items.len() > 20 {
        return Err(invalid());
    }
    for item in items {
        let text = item.as_str().ok_or_else(invalid)?;
        parse_cron_schedule(text, "Deploy schedule")?;
    }
    Ok(())
}

fn parse_triggers(value: &Value, environment: &str) -> PolicyResult<DeployTriggerDeclaration> {
    let invalid = || {
        PolicyError::new(
            format!("Deploy triggers are invalid for environment {environment}."),
            65,
        )
    };
    let object = value.as_object().ok_or_else(invalid)?;
    if object.is_empty() || object.keys().any(|key| key != "push" && key != "schedule") {
        return Err(invalid());
    }
    let push = match object.get("push") {
        None => None,
        Some(Value::Bool(true)) => Some(PushTrigger::Whole),
        Some(value) => {
            let push = value.as_object().ok_or_else(invalid)?;
            let paths = push.get("paths").and_then(Value::as_array);
            if push.len() != 1 || push.get("paths").is_none() {
                return Err(invalid());
            }
            let paths = paths.ok_or_else(invalid)?;
            if paths.is_empty() || paths.len() > 50 {
                return Err(invalid());
            }
            let mut result = Vec::new();
            for path in paths {
                let path = path.as_str().ok_or_else(invalid)?;
                if !trigger_path_valid(path) {
                    return Err(invalid());
                }
                result.push(path.to_string());
            }
            Some(PushTrigger::Paths(result))
        }
    };
    parse_schedule(object.get("schedule"), environment)?;
    Ok(DeployTriggerDeclaration {
        push,
        schedule: object.get("schedule").and_then(Value::as_array).map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        }),
    })
}

fn parse_schema_one(object: &serde_json::Map<String, Value>) -> PolicyResult<DeployManifestV1> {
    exact_keys(
        object,
        &[
            "adapter",
            "automatic",
            "entrypoint",
            "environment",
            "ignore_docs_only",
            "runner_profile",
            "schema_version",
        ],
    )?;
    let text = |key: &str| object.get(key).and_then(Value::as_str).unwrap_or("");
    if object.get("schema_version").and_then(Value::as_str) != Some("1")
        || text("adapter") != "source-script"
        || !object.get("automatic").is_some_and(Value::is_boolean)
        || !object.get("ignore_docs_only").is_some_and(Value::is_boolean)
        || !name_pattern(text("runner_profile"))
        || !name_pattern(text("environment"))
        || object.get("entrypoint").and_then(Value::as_str).is_none()
    {
        return Err(PolicyError::new("Deploy manifest is invalid.", 65));
    }
    let entrypoint = text("entrypoint");
    if !is_safe_relative_path(entrypoint) {
        return Err(PolicyError::new(
            "Source-script deploy manifest requires a safe relative entrypoint.",
            65,
        ));
    }
    Ok(DeployManifestV1 {
        automatic: object.get("automatic").and_then(Value::as_bool).unwrap_or(false),
        ignore_docs_only: object
            .get("ignore_docs_only")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        runner_profile: text("runner_profile").to_string(),
        environment: text("environment").to_string(),
        entrypoint: entrypoint.to_string(),
    })
}

fn parse_schema_two(object: &serde_json::Map<String, Value>) -> PolicyResult<DeployManifestV2> {
    exact_keys(
        object,
        &[
            "adapter",
            "entrypoint",
            "environments",
            "ignore_docs_only",
            "root",
            "runner_profile",
            "schema_version",
        ],
    )?;
    let text = |key: &str| object.get(key).and_then(Value::as_str).unwrap_or("");
    let root = text("root");
    if object.get("schema_version").and_then(Value::as_str) != Some("2")
        || text("adapter") != "source-script"
        || (!root.is_empty() && !crate::product::is_repository_relative_path(root))
        || !object.get("ignore_docs_only").is_some_and(Value::is_boolean)
        || !name_pattern(text("runner_profile"))
        || object.get("entrypoint").and_then(Value::as_str).is_none()
        || !object.get("environments").is_some_and(Value::is_object)
    {
        return Err(PolicyError::new("Deploy manifest is invalid.", 65));
    }
    let entrypoint = text("entrypoint");
    if !is_safe_relative_path(entrypoint) {
        return Err(PolicyError::new(
            "Source-script deploy manifest requires a safe relative entrypoint.",
            65,
        ));
    }
    let raw_environments = object.get("environments").and_then(Value::as_object);
    let raw_environments = raw_environments.ok_or_else(|| {
        PolicyError::new("Deploy manifest is invalid.", 65)
    })?;
    if raw_environments.is_empty() {
        return Err(PolicyError::new(
            "Deploy manifest must declare at least one environment.",
            65,
        ));
    }
    let mut environments = BTreeMap::new();
    for (name, environment) in raw_environments {
        if !name_pattern(name) || !environment.is_object() {
            return Err(PolicyError::new(
                "Deploy manifest environment is invalid.",
                65,
            ));
        }
        let environment_object = environment.as_object().unwrap_or(&serde_json::Map::new()).clone();
        if environment_object
            .keys()
            .any(|key| key != "triggers")
        {
            return Err(PolicyError::new(
                format!("Deploy manifest environment has unknown keys: {name}."),
                65,
            ));
        }
        let triggers = match environment_object.get("triggers") {
            Some(value) => Some(parse_triggers(value, name)?),
            None => None,
        };
        environments.insert(name.clone(), DeployEnvironmentDeclaration { triggers });
    }
    Ok(DeployManifestV2 {
        root: root.to_string(),
        entrypoint: entrypoint.to_string(),
        runner_profile: text("runner_profile").to_string(),
        ignore_docs_only: object
            .get("ignore_docs_only")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        environments,
    })
}

pub fn parse_deploy_manifest(value: &Value) -> PolicyResult<DeployManifest> {
    let object = value
        .as_object()
        .ok_or_else(|| PolicyError::new("Deploy manifest must be an object.", 65))?;
    if object.get("schema_version").and_then(Value::as_str) == Some("2") {
        Ok(DeployManifest::V2(parse_schema_two(object)?))
    } else {
        Ok(DeployManifest::V1(parse_schema_one(object)?))
    }
}

pub fn to_deploy_plan(manifest: &DeployManifest) -> DeployPlan {
    match manifest {
        DeployManifest::V1(manifest) => DeployPlan {
            schema_version: "1".to_string(),
            adapter: "source-script".to_string(),
            root: String::new(),
            entrypoint: manifest.entrypoint.clone(),
            runner_profile: manifest.runner_profile.clone(),
            ignore_docs_only: manifest.ignore_docs_only,
            environments: vec![DeployEnvironmentPlan {
                environment: manifest.environment.clone(),
                push_paths: manifest
                    .automatic
                    .then(|| vec![WHOLE_REPOSITORY_PATH.to_string()]),
                schedule: Vec::new(),
                declares_triggers: false,
            }],
        },
        DeployManifest::V2(manifest) => DeployPlan {
            schema_version: "2".to_string(),
            adapter: "source-script".to_string(),
            root: manifest.root.clone(),
            entrypoint: manifest.entrypoint.clone(),
            runner_profile: manifest.runner_profile.clone(),
            ignore_docs_only: manifest.ignore_docs_only,
            environments: manifest
                .environments
                .iter()
                .map(|(environment, declared)| {
                    let push_paths = match declared.triggers.as_ref().and_then(|t| t.push.as_ref()) {
                        Some(PushTrigger::Whole) => Some(if manifest.root.is_empty() {
                            vec![WHOLE_REPOSITORY_PATH.to_string()]
                        } else {
                            vec![format!("{}/**", manifest.root)]
                        }),
                        Some(PushTrigger::Paths(paths)) => Some(paths.clone()),
                        None => None,
                    };
                    DeployEnvironmentPlan {
                        environment: environment.clone(),
                        push_paths,
                        schedule: declared
                            .triggers
                            .as_ref()
                            .and_then(|triggers| triggers.schedule.clone())
                            .unwrap_or_default(),
                        declares_triggers: declared.triggers.is_some(),
                    }
                })
                .collect(),
        },
    }
}

pub fn parse_deploy_plan(text: &str, repository: &str) -> PolicyResult<DeployPlan> {
    let value: Value = serde_json::from_str(text).map_err(|_| {
        PolicyError::new(
            format!("Deploy manifest must be valid JSON: {repository}."),
            65,
        )
    })?;
    Ok(to_deploy_plan(&parse_deploy_manifest(&value)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn schema_one_and_two_are_parsed() {
        let one = json!({
            "schema_version": "1",
            "adapter": "source-script",
            "automatic": true,
            "ignore_docs_only": false,
            "runner_profile": "linux-standard",
            "environment": "production",
            "entrypoint": "deploy.sh"
        });
        let parsed = parse_deploy_manifest(&one).unwrap();
        let plan = to_deploy_plan(&parsed);
        assert_eq!(plan.environments[0].push_paths, Some(vec!["**".to_string()]));
        let two = json!({
            "schema_version": "2",
            "adapter": "source-script",
            "root": "app",
            "entrypoint": "deploy.sh",
            "runner_profile": "linux-standard",
            "ignore_docs_only": true,
            "environments": {
                "production": {"triggers": {"push": true, "schedule": ["0 3 * * *"]}},
                "manual": {}
            }
        });
        let plan = to_deploy_plan(&parse_deploy_manifest(&two).unwrap());
        let production = plan
            .environments
            .iter()
            .find(|environment| environment.environment == "production")
            .unwrap();
        assert_eq!(production.push_paths, Some(vec!["app/**".to_string()]));
        assert_eq!(production.schedule, ["0 3 * * *"]);
        assert!(production.declares_triggers);
        let manual = plan
            .environments
            .iter()
            .find(|environment| environment.environment == "manual")
            .unwrap();
        assert!(!manual.declares_triggers);
    }

    #[test]
    fn malformed_manifests_fail_closed() {
        let valid = json!({
            "schema_version": "1",
            "adapter": "source-script",
            "automatic": true,
            "ignore_docs_only": false,
            "runner_profile": "linux-standard",
            "environment": "production",
            "entrypoint": "deploy.sh"
        });
        let mut extra = valid.clone();
        extra["extra"] = json!(true);
        let mut traversal = valid.clone();
        traversal["entrypoint"] = json!("../escape.sh");
        let mut adapter = valid.clone();
        adapter["adapter"] = json!("other");
        for invalid in [
            extra,
            traversal,
            adapter,
            json!({"schema_version": "2", "adapter": "source-script", "root": "", "entrypoint": "a.sh", "runner_profile": "linux-standard", "ignore_docs_only": false, "environments": {}}),
            json!({"schema_version": "2", "adapter": "source-script", "root": "", "entrypoint": "a.sh", "runner_profile": "linux-standard", "ignore_docs_only": false, "environments": {"production": {"triggers": {"push": {"paths": ["**"]}}}}}),
            json!({"schema_version": "2", "adapter": "source-script", "root": "", "entrypoint": "a.sh", "runner_profile": "linux-standard", "ignore_docs_only": false, "environments": {"production": {"triggers": {"schedule": ["bad cron"]}}}}),
            json!({"schema_version": "2", "adapter": "source-script", "root": "", "entrypoint": "a.sh", "runner_profile": "linux-standard", "ignore_docs_only": false, "environments": {"production": {"unknown": true}}}),
            json!([]),
        ] {
            assert!(parse_deploy_manifest(&invalid).is_err(), "{invalid}");
        }
    }
}
