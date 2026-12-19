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

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeploySelection {
    pub product: Option<String>,
    pub environment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDeployManifest {
    pub schema_version: String,
    pub repository: String,
    pub source_sha: String,
    pub product: String,
    pub product_directory: String,
    pub environment: String,
    pub adapter: String,
    pub automatic: bool,
    pub push_paths: Option<Vec<String>>,
    pub schedule: Vec<String>,
    pub declares_triggers: bool,
    pub root: String,
    pub entrypoint: String,
    pub ignore_docs_only: bool,
    pub runner_profile: String,
    pub runner_backend: String,
    pub trust_domain: String,
    pub runner_labels_json: String,
}

fn select_resolved_environment(
    manifests: &[ResolvedDeployManifest],
    requested: &str,
) -> PolicyResult<ResolvedDeployManifest> {
    let names = manifests
        .iter()
        .map(|manifest| manifest.environment.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if !requested.is_empty() {
        return manifests
            .iter()
            .find(|manifest| manifest.environment == requested)
            .cloned()
            .ok_or_else(|| {
                PolicyError::new(
                    format!(
                        "Deploy manifest does not declare environment {requested}. Declared: {names}."
                    ),
                    65,
                )
            });
    }
    if manifests.len() == 1 {
        if let Some(only) = manifests.first() {
            return Ok(only.clone());
        }
    }
    Err(PolicyError::new(
        format!("Deploy environment is required because the manifest declares several: {names}."),
        64,
    ))
}

pub fn resolve_deploy_manifests(
    repository: &str,
    source_sha: &str,
    repository_policy: &Value,
    runner_policy_value: &Value,
    reader: &dyn crate::github::GithubRead,
    product: Option<&str>,
) -> PolicyResult<Vec<ResolvedDeployManifest>> {
    use base64::Engine;
    if !crate::is_repository_name(repository) || !crate::is_full_sha(source_sha) {
        return Err(PolicyError::new(
            "Deploy manifest source identity is invalid.",
            64,
        ));
    }
    crate::policy::validate_repository_capability(repository, repository_policy, "deploy")?;
    let product = product.unwrap_or_default().to_string();
    if !product.is_empty() && !crate::product::is_product_name(&product) {
        return Err(PolicyError::new(
            format!("Deploy product name is invalid: {product}."),
            64,
        ));
    }
    let product_directory = if product.is_empty() {
        crate::product::ROOT_MANIFEST_DIRECTORY.to_string()
    } else {
        format!("{}/{}", crate::product::PRODUCTS_DIRECTORY, product)
    };
    let manifest_path = if product.is_empty() {
        ROOT_DEPLOY_MANIFEST_PATH.to_string()
    } else {
        format!("{product_directory}/deploy.json")
    };
    let response = reader
        .get(&format!(
            "repos/{repository}/contents/{manifest_path}?ref={source_sha}"
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let encoding = response.get("encoding").and_then(Value::as_str).unwrap_or("");
    let content = response.get("content").and_then(Value::as_str).unwrap_or("");
    if encoding != "base64" || content.is_empty() {
        return Err(PolicyError::new(
            "GitHub deploy manifest response is invalid.",
            65,
        ));
    }
    let compact: String = content
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(compact.as_bytes())
        .map_err(|_| {
            PolicyError::new("GitHub deploy manifest response is invalid.", 65)
        })?;
    let text = String::from_utf8(bytes).map_err(|_| {
        PolicyError::new("GitHub deploy manifest response is invalid.", 65)
    })?;
    let plan = parse_deploy_plan(&text, repository)?;
    let runner_policy = crate::runner_policy_gate::parse_runner_policy(runner_policy_value)
        .map_err(|error| PolicyError::new(error, 65))?;
    let (_, profile) = crate::runner_policy_gate::resolve_runner_profile(
        &runner_policy,
        &plan.runner_profile,
    )
    .map_err(|error| PolicyError::new(error, 65))?;
    if profile.trust_domain != "privileged" {
        return Err(PolicyError::new(
            format!(
                "Deploy runner profile must use the privileged trust domain: {}.",
                plan.runner_profile
            ),
            77,
        ));
    }
    if !plan.entrypoint.is_empty() {
        reader
            .get(&format!(
                "repos/{repository}/contents/{}?ref={source_sha}",
                plan.entrypoint
            ))
            .map_err(|error| PolicyError::new(error.message, 65))?;
    }
    Ok(plan
        .environments
        .into_iter()
        .map(|environment| ResolvedDeployManifest {
            schema_version: plan.schema_version.clone(),
            repository: repository.to_string(),
            source_sha: source_sha.to_string(),
            product: product.clone(),
            product_directory: product_directory.clone(),
            environment: environment.environment,
            adapter: plan.adapter.clone(),
            automatic: environment.push_paths.is_some(),
            push_paths: environment.push_paths,
            schedule: environment.schedule,
            declares_triggers: environment.declares_triggers,
            root: plan.root.clone(),
            entrypoint: plan.entrypoint.clone(),
            ignore_docs_only: plan.ignore_docs_only,
            runner_profile: plan.runner_profile.clone(),
            runner_backend: profile.backend.clone(),
            trust_domain: profile.trust_domain.clone(),
            runner_labels_json: serde_json::to_string(&profile.labels).unwrap_or_default(),
        })
        .collect())
}

pub fn resolve_deploy_manifest(
    repository: &str,
    source_sha: &str,
    repository_policy: &Value,
    runner_policy_value: &Value,
    reader: &dyn crate::github::GithubRead,
    selection: &DeploySelection,
) -> PolicyResult<ResolvedDeployManifest> {
    let manifests = resolve_deploy_manifests(
        repository,
        source_sha,
        repository_policy,
        runner_policy_value,
        reader,
        selection.product.as_deref(),
    )?;
    select_resolved_environment(&manifests, selection.environment.as_deref().unwrap_or(""))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::GithubError;
    use serde_json::json;
    use std::collections::BTreeMap;

    struct Reader(BTreeMap<String, Value>);

    impl crate::github::GithubRead for Reader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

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
    fn remote_manifests_resolve_the_environment_and_privileged_runner() {
        use base64::Engine;
        let repository = "fongap-labs/example";
        let sha = "a".repeat(40);
        let manifest = json!({
            "schema_version": "1",
            "adapter": "source-script",
            "automatic": true,
            "ignore_docs_only": false,
            "runner_profile": "deploy-runner",
            "environment": "production",
            "entrypoint": "deploy.sh"
        });
        let encoded = base64::engine::general_purpose::STANDARD.encode(manifest.to_string());
        let reader = Reader(BTreeMap::from([
            (
                format!("repos/{repository}/contents/.github/deploy.json?ref={sha}"),
                json!({"encoding": "base64", "content": encoded}),
            ),
            (
                format!("repos/{repository}/contents/deploy.sh?ref={sha}"),
                json!({"type": "file"}),
            ),
        ]));
        let policy = json!({repository: ["deploy"]});
        let runner_policy = json!({
            "schema_version": 1,
            "profiles": {
                "deploy-runner": {
                    "enabled": true,
                    "backend": "self-hosted",
                    "trust_domain": "privileged",
                    "labels": ["production"],
                    "fallback_profiles": []
                }
            }
        });
        let resolved = resolve_deploy_manifest(
            repository,
            &sha,
            &policy,
            &runner_policy,
            &reader,
            &DeploySelection::default(),
        )
        .unwrap();
        assert_eq!(resolved.environment, "production");
        assert!(resolved.automatic);
        assert_eq!(resolved.runner_labels_json, "[\"production\"]");
    }

    #[test]
    fn remote_manifest_batch_resolves_every_environment_with_one_read_plan() {
        use base64::Engine;
        let repository = "fongap-labs/example";
        let sha = "b".repeat(40);
        let manifest = json!({
            "schema_version": "2",
            "adapter": "source-script",
            "root": "projects/demo",
            "entrypoint": "projects/demo/deploy.sh",
            "runner_profile": "deploy-runner",
            "ignore_docs_only": true,
            "environments": {
                "manual": {},
                "nightly": {"triggers": {"schedule": ["0 5 * * *"]}},
                "production": {"triggers": {"push": true}}
            }
        });
        let encoded = base64::engine::general_purpose::STANDARD.encode(manifest.to_string());
        let reader = Reader(BTreeMap::from([
            (
                format!("repos/{repository}/contents/projects/demo/deploy.json?ref={sha}"),
                json!({"encoding": "base64", "content": encoded}),
            ),
            (
                format!("repos/{repository}/contents/projects/demo/deploy.sh?ref={sha}"),
                json!({"type": "file"}),
            ),
        ]));
        let policy = json!({repository: ["deploy"]});
        let runner_policy = json!({
            "schema_version": 1,
            "profiles": {
                "deploy-runner": {
                    "enabled": true,
                    "backend": "self-hosted",
                    "trust_domain": "privileged",
                    "labels": ["production"],
                    "fallback_profiles": []
                }
            }
        });
        let resolved = resolve_deploy_manifests(
            repository,
            &sha,
            &policy,
            &runner_policy,
            &reader,
            Some("demo"),
        )
        .unwrap();
        assert_eq!(
            resolved
                .iter()
                .map(|manifest| manifest.environment.as_str())
                .collect::<Vec<_>>(),
            ["manual", "nightly", "production"]
        );
        assert_eq!(resolved[1].schedule, ["0 5 * * *"]);
        assert_eq!(resolved[2].push_paths, Some(vec!["projects/demo/**".to_string()]));
        assert!(resolved.iter().all(|manifest| manifest.source_sha == sha));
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
