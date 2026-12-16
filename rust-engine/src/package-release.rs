//! Assemble and verify the packaged release manifest and provenance.

use std::path::Path;

use serde_json::{json, Map, Value};

use crate::policy::{assert_branch_release_version, PolicyError, PolicyResult};
use crate::release::{
    parse_release_build_manifest, ReleaseBuildManifest, RELEASE_VERSION_PATTERN,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageArguments {
    pub manifest_path: String,
    pub source_repository: String,
    pub source_sha: String,
    pub version: String,
    pub artifact_dir: String,
    pub verification_dir: String,
}

pub fn parse_package_arguments(args: &[String]) -> PolicyResult<PackageArguments> {
    let value = |index: usize| args.get(index).cloned().unwrap_or_default();
    let manifest_path = value(0);
    let source_repository = value(1);
    let source_sha = value(2);
    let version = value(3);
    let artifact_dir = value(4);
    let verification_dir = value(5);
    let version_pattern = regex::Regex::new(RELEASE_VERSION_PATTERN).expect("release version");
    if manifest_path.is_empty()
        || !crate::is_repository_name(&source_repository)
        || !crate::is_full_sha(&source_sha)
        || !version_pattern.is_match(&version)
        || artifact_dir.is_empty()
    {
        return Err(PolicyError::new(
            "Usage: aw-engine package-release-build <manifest> <source-repository> <source-sha> <version> <artifact-dir> [verification-dir]",
            64,
        ));
    }
    Ok(PackageArguments {
        manifest_path,
        source_repository,
        source_sha,
        version,
        artifact_dir,
        verification_dir,
    })
}

/// The packaged manifest carries the display name only; the publisher
/// appends the version. A beta is published as a pre-release.
pub fn build_release_manifest(
    manifest: &ReleaseBuildManifest,
    version: &str,
    assets: &[(String, String)],
) -> PolicyResult<Value> {
    if manifest.release_notes.len() > 20_000 {
        return Err(PolicyError::new(
            format!(
                "Release notes hold {} characters, above the 20000 character manifest limit.",
                manifest.release_notes.len()
            ),
            66,
        ));
    }
    let mut object = Map::new();
    object.insert("schema_version".to_string(), json!("1"));
    object.insert("target_repository".to_string(), json!(manifest.target_repository));
    object.insert("release_key".to_string(), json!(manifest.release_key));
    object.insert("version".to_string(), json!(version));
    object.insert("release_name".to_string(), json!(manifest.release_name));
    object.insert("release_notes".to_string(), json!(manifest.release_notes));
    if !manifest.changelog_entries.is_empty() {
        object.insert("changelog_entries".to_string(), json!(manifest.changelog_entries));
    }
    object.insert("prerelease".to_string(), json!(version.contains("-beta.")));
    object.insert("license".to_string(), json!({"expression": manifest.license_expression}));
    object.insert(
        "assets".to_string(),
        Value::Array(
            assets
                .iter()
                .map(|(name, sha)| json!({"name": name, "sha256": sha}))
                .collect(),
        ),
    );
    Ok(Value::Object(object))
}

fn verify_native_record(
    verification_dir: &str,
    build: &crate::release::BuildEntry,
    asset_name: &str,
    asset_path: &Path,
) -> PolicyResult<()> {
    let Some(packaging) = &build.packaging else {
        return Err(PolicyError::new(
            "A native packaging verification record is required.",
            66,
        ));
    };
    if verification_dir.is_empty() {
        return Err(PolicyError::new(
            "A native packaging verification record is required.",
            66,
        ));
    }
    let report_text = std::fs::read_to_string(
        Path::new(verification_dir).join(format!("{}.json", build.id)),
    )
    .map_err(|_| {
        PolicyError::new("Native packaging verification record is missing or invalid.", 66)
    })?;
    let report: Value = serde_json::from_str(&report_text).map_err(|_| {
        PolicyError::new("Native packaging verification record is missing or invalid.", 66)
    })?;
    let object = report.as_object().ok_or_else(|| {
        PolicyError::new("Native packaging verification record is invalid.", 66)
    })?;
    let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    let mut expected_keys = vec![
        "schema_version",
        "build_id",
        "target",
        "asset_name",
        "sha256",
        "status",
        "mode",
        "signature",
    ];
    expected_keys.sort_unstable();
    if keys != expected_keys {
        return Err(PolicyError::new(
            "Native packaging verification record is invalid.",
            66,
        ));
    }
    let signature = if packaging
        .get("signature_required")
        .and_then(Value::as_bool)
        == Some(true)
    {
        "required-and-verified"
    } else {
        "not-required"
    };
    let actual_target = object
        .get("target")
        .filter(|value| value.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let expected_target = packaging.clone();
    let target_matches = {
        let actual = actual_target.as_object().unwrap_or(&Map::new()).clone();
        let expected = expected_target.as_object().unwrap_or(&Map::new()).clone();
        let mut actual_keys: Vec<&str> = actual.keys().map(String::as_str).collect();
        let mut expected_keys: Vec<&str> = expected.keys().map(String::as_str).collect();
        actual_keys.sort_unstable();
        expected_keys.sort_unstable();
        actual_keys == expected_keys
            && expected
                .iter()
                .all(|(key, value)| actual.get(key) == Some(value))
    };
    let digest = crate::asset_verify::sha256_file(asset_path)
        .map_err(|error| PolicyError::new(error.to_string(), 66))?;
    if object.get("schema_version").and_then(Value::as_i64) != Some(1)
        || object.get("build_id").and_then(Value::as_str) != Some(build.id.as_str())
        || !target_matches
        || object.get("asset_name").and_then(Value::as_str) != Some(asset_name)
        || object.get("sha256").and_then(Value::as_str) != Some(digest.as_str())
        || object.get("status").and_then(Value::as_str) != Some("verified")
        || object.get("mode").and_then(Value::as_str) != Some("native")
        || object.get("signature").and_then(Value::as_str) != Some(signature)
    {
        return Err(PolicyError::new(
            "Native packaging verification record does not match the release asset.",
            66,
        ));
    }
    Ok(())
}

pub fn run_package_release_build(
    args: &[String],
    branch_policy: &Value,
    contract: &Value,
) -> PolicyResult<()> {
    let arguments = parse_package_arguments(args)?;
    let branch = std::env::var("RELEASE_SOURCE_BRANCH")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            crate::policy::branch_names(branch_policy)
                .map(|names| names.stable().to_string())
                .unwrap_or_default()
        });
    let role = crate::policy::branch_names(branch_policy)?
        .role_of(&branch)
        .map(str::to_string);
    assert_branch_release_version(
        branch_policy,
        &branch,
        &arguments.version,
        arguments.version.contains("-beta."),
    )?;
    let manifest_text = std::fs::read_to_string(&arguments.manifest_path)
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    let manifest_value: Value = serde_json::from_str(&manifest_text)
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    let manifest = parse_release_build_manifest(&manifest_value, contract)?;
    let mut expected: Vec<String> = manifest
        .builds
        .iter()
        .flat_map(|build| build.assets.clone())
        .collect();
    if !manifest.sbom_asset.is_empty() {
        expected.push(manifest.sbom_asset.clone());
    }
    expected.sort();
    let artifact_dir = Path::new(&arguments.artifact_dir);
    let mut actual: Vec<String> = std::fs::read_dir(artifact_dir)
        .map_err(|error| PolicyError::new(error.to_string(), 66))?
        .filter_map(Result::ok)
        .filter(|entry| entry.path().is_file())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    actual.sort();
    if actual != expected {
        return Err(PolicyError::new(
            format!(
                "Release build assets do not match manifest: expected={} actual={}.",
                expected.join(","),
                actual.join(",")
            ),
            66,
        ));
    }
    for build in &manifest.builds {
        let Some(packaging) = &build.packaging else {
            continue;
        };
        let format = packaging.get("format").and_then(Value::as_str).unwrap_or("");
        let suffix = format!(".{}", format.to_lowercase());
        let candidates: Vec<&String> = build
            .assets
            .iter()
            .filter(|name| name.to_lowercase().ends_with(&suffix))
            .collect();
        if candidates.len() != 1 {
            return Err(PolicyError::new(
                "Declared packaging target has no matching release asset.",
                66,
            ));
        }
        let name = candidates[0];
        let path = artifact_dir.join(name);
        let names = if packaging.get("product").is_some() {
            let names = crate::packaging::resolve_packaging_names(packaging, contract)?;
            Value::Object(
                names
                    .into_iter()
                    .map(|(key, value)| (key, Value::String(value)))
                    .collect(),
            )
        } else {
            json!({})
        };
        crate::asset_verify::verify_asset(packaging, &names, &path, "structural", contract)
            .map_err(|error| PolicyError::new(error, 66))?;
        verify_native_record(&arguments.verification_dir, build, name, &path)?;
    }
    let mut assets = Vec::new();
    for name in &expected {
        let path = artifact_dir.join(name);
        let metadata = std::fs::symlink_metadata(&path)
            .map_err(|error| PolicyError::new(error.to_string(), 66))?;
        if metadata.len() == 0 {
            return Err(PolicyError::new("Release asset is empty.", 66));
        }
        let digest = crate::asset_verify::sha256_file(&path)
            .map_err(|error| PolicyError::new(error.to_string(), 66))?;
        assets.push((name.clone(), digest));
    }
    let artifact_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let artifact_run_id: u64 = std::env::var("GITHUB_RUN_ID")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    if !crate::is_repository_name(&artifact_repository) || artifact_run_id < 1 {
        return Err(PolicyError::new(
            "Release artifact runtime identity is invalid.",
            77,
        ));
    }
    let release_manifest = build_release_manifest(&manifest, &arguments.version, &assets)?;
    let mut provenance = Map::new();
    provenance.insert("schema_version".to_string(), json!("1"));
    provenance.insert("source_repository".to_string(), json!(arguments.source_repository));
    provenance.insert("source_sha".to_string(), json!(arguments.source_sha));
    if role.as_deref() != Some("stable") {
        provenance.insert("source_branch".to_string(), json!(branch));
    }
    provenance.insert("artifact_repository".to_string(), json!(artifact_repository));
    provenance.insert("artifact_run_id".to_string(), json!(artifact_run_id));
    std::fs::write(
        artifact_dir.join("release-manifest.json"),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&release_manifest).unwrap_or_default()
        ),
    )
    .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    std::fs::write(
        artifact_dir.join("release-provenance.json"),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&Value::Object(provenance)).unwrap_or_default()
        ),
    )
    .map_err(|error| PolicyError::new(error.to_string(), 1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest() -> ReleaseBuildManifest {
        let value = json!({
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
            "builds": [{"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "a.mjs", "assets": ["a.tar.gz"], "attest_asset": ""}]
        });
        parse_release_build_manifest(&value, &json!({})).unwrap()
    }

    #[test]
    fn packaged_manifests_drop_the_version_from_the_name() {
        let release = build_release_manifest(
            &manifest(),
            "1.2.3-beta.1",
            &[("a.tar.gz".to_string(), "b".repeat(64))],
        )
        .unwrap();
        assert_eq!(release["release_name"], "Example");
        assert_eq!(release["version"], "1.2.3-beta.1");
        assert_eq!(release["prerelease"], true);
        assert_eq!(release["license"]["expression"], "MIT");
        assert_eq!(release["assets"][0]["name"], "a.tar.gz");
    }

    #[test]
    fn package_arguments_are_strict() {
        let valid = vec![
            "manifest.json".to_string(),
            "fongap-labs/action-worker".to_string(),
            "a".repeat(40),
            "1.2.3".to_string(),
            "artifacts".to_string(),
        ];
        let parsed = parse_package_arguments(&valid).unwrap();
        assert_eq!(parsed.verification_dir, "");
        for mutate in [
            |args: &mut Vec<String>| args[0] = String::new(),
            |args: &mut Vec<String>| args[1] = "invalid".to_string(),
            |args: &mut Vec<String>| args[2] = "main".to_string(),
            |args: &mut Vec<String>| args[3] = "1.2".to_string(),
            |args: &mut Vec<String>| args[4] = String::new(),
        ] {
            let mut candidate = valid.clone();
            mutate(&mut candidate);
            assert!(parse_package_arguments(&candidate).is_err());
        }
    }
}
