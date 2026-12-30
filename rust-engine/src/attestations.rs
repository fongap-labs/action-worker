//! Release attestation requirements and verification.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::policy::{PolicyError, PolicyResult};
use crate::release::{parse_release_build_manifest, ReleaseBuildManifest};

fn error(message: impl Into<String>, code: u8) -> PolicyError {
    PolicyError::new(message, code)
}

/// A legacy beta may opt out; formal releases must have evidence for every
/// build asset.
pub fn required_attestations(
    manifest: &ReleaseBuildManifest,
    version: &str,
) -> PolicyResult<Vec<(String, String)>> {
    let mut result = Vec::new();
    for build in &manifest.builds {
        if build.attest_asset.is_empty() {
            if !version.contains("-beta.") {
                return Err(error(
                    format!(
                        "Formal release build {} does not declare attestation; fill attest_asset.",
                        build.id
                    ),
                    66,
                ));
            }
            continue;
        }
        for asset in &build.assets {
            result.push((asset.clone(), build.id.clone()));
        }
    }
    Ok(result)
}

pub fn required_packaging_verifications(
    manifest: &ReleaseBuildManifest,
) -> Vec<(String, String)> {
    manifest
        .builds
        .iter()
        .filter(|build| build.packaging.is_some())
        .map(|build| (format!("{}.json", build.id), build.id.clone()))
        .collect()
}

pub fn verify_arguments(
    file: &str,
    signer_repository: &str,
    control_sha: &str,
) -> PolicyResult<Vec<String>> {
    if !crate::is_repository_name(signer_repository) || !crate::is_full_sha(control_sha) {
        return Err(error(
            "Release attestation signer repository or source SHA is invalid.",
            65,
        ));
    }
    Ok(vec![
        "attestation".to_string(),
        "verify".to_string(),
        file.to_string(),
        "--repo".to_string(),
        signer_repository.to_string(),
        "--signer-workflow".to_string(),
        format!("{signer_repository}/.github/workflows/release-app.yml"),
        "--source-digest".to_string(),
        control_sha.to_string(),
        "--format".to_string(),
        "json".to_string(),
    ])
}

pub fn has_verified_asset(result: &Value, name: &str, digest: &str) -> bool {
    let Some(items) = result.as_array() else {
        return false;
    };
    items.iter().any(|item| {
        let subject = item
            .get("verificationResult")
            .and_then(|result| result.get("statement"))
            .and_then(|statement| statement.get("subject"));
        subject.and_then(Value::as_array).is_some_and(|subjects| {
            subjects.iter().any(|subject| {
                subject.get("name").and_then(Value::as_str) == Some(name)
                    && subject
                        .get("digest")
                        .and_then(|digest| digest.get("sha256"))
                        .and_then(Value::as_str)
                        == Some(digest)
            })
        })
    })
}

fn sha256_file(path: &str) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 65_536];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[allow(clippy::too_many_arguments)]
pub fn verify_release_attestations(
    manifest_file: &str,
    artifact_dir: &str,
    version: &str,
    verification_dir: &str,
    signer_repository: &str,
    control_sha: &str,
    contract: &Value,
    run: &dyn Fn(&[String]) -> PolicyResult<String>,
) -> PolicyResult<()> {
    if manifest_file.is_empty() || artifact_dir.is_empty() || version.is_empty() {
        return Err(error(
            "Usage: aw-engine verify-release-attestations <manifest> <artifact-dir> <version> [verification-dir]",
            64,
        ));
    }
    let version_pattern =
        regex::Regex::new(r"^\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?$").expect("release version");
    if !version_pattern.is_match(version) {
        return Err(error("Release version is invalid.", 1));
    }
    let manifest_text = std::fs::read_to_string(manifest_file)
        .map_err(|e| PolicyError::new(e.to_string(), 1))?;
    let manifest_value: Value =
        serde_json::from_str(&manifest_text).map_err(|e| PolicyError::new(e.to_string(), 1))?;
    let mut manifest = parse_release_build_manifest(&manifest_value, contract)?;
    crate::release::bind_release_archive_names(&mut manifest, version, contract)?;
    let needs = required_attestations(&manifest, version)?;
    let verify_subject = |file: &str, subject: &str, label: &str| -> PolicyResult<()> {
        let digest = sha256_file(file).map_err(|_| {
            error(format!("Attested release subject is missing: {label}."), 66)
        })?;
        let argv = verify_arguments(file, signer_repository, control_sha)?;
        let stdout = run(&argv).map_err(|e| {
            error(
                format!("Release attestation verification failed for {label}: {}", e.message),
                66,
            )
        })?;
        let evidence: Value = serde_json::from_str(&stdout).map_err(|_| {
            error(format!("Attestation CLI returned invalid JSON for {label}."), 66)
        })?;
        if !has_verified_asset(&evidence, subject, &digest) {
            return Err(error(
                format!("Verified attestation does not match {label} SHA256 digest."),
                66,
            ));
        }
        Ok(())
    };
    for (asset, build) in &needs {
        let file = std::path::Path::new(artifact_dir).join(asset);
        let label = format!("{build} / {asset}");
        verify_subject(&file.to_string_lossy(), asset, &label)?;
        println!("Verified release provenance: {build} / {asset}");
    }
    let packaging = required_packaging_verifications(&manifest);
    if !packaging.is_empty() {
        if verification_dir.is_empty() {
            return Err(error(
                "Native packaging attestation records are required.",
                66,
            ));
        }
        for (record, build) in &packaging {
            let file = std::path::Path::new(verification_dir).join(record);
            let label = format!("{build} / native packaging verification");
            verify_subject(&file.to_string_lossy(), record, &label)?;
            println!("Verified native packaging attestation: {build}");
        }
    }
    println!(
        "Verified {} release asset attestations and {} packaging record attestations.",
        needs.len(),
        packaging.len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest(overrides: Value) -> ReleaseBuildManifest {
        let mut value = json!({
            "schema_version": 1,
            "artifact_name": "release",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "release_name": "Example",
            "release_notes": "Notes",
            "license_expression": "MIT",
            "node_version_file": ".node-version",
            "python_version_file": ".python-version",
            "sbom_asset": "",
            "builds": [{"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "a.mjs", "assets": ["a.tar.gz"], "attest_asset": "a.tar.gz"}]
        });
        if let (Some(target), Some(extra)) = (value.as_object_mut(), overrides.as_object()) {
            for (key, item) in extra {
                target.insert(key.clone(), item.clone());
            }
        }
        parse_release_build_manifest(&value, &json!({})).unwrap()
    }

    #[test]
    fn formal_releases_require_attestation_for_every_asset() {
        assert_eq!(
            required_attestations(&manifest(json!({})), "1.2.3").unwrap(),
            [("a.tar.gz".to_string(), "linux".to_string())]
        );
        let missing = manifest(json!({"builds": [{"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "a.mjs", "assets": ["a.tar.gz"], "attest_asset": ""}]}));
        assert_eq!(required_attestations(&missing, "1.2.3").unwrap_err().code, 66);
        assert!(required_attestations(&missing, "1.2.3-beta.1").unwrap().is_empty());
    }

    #[test]
    fn packaging_builds_require_a_separate_record() {
        let contract: Value = serde_json::from_str(
            &std::fs::read_to_string(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../contracts/release-build.json"
            ))
            .unwrap(),
        )
        .unwrap();
        let value = json!({
            "schema_version": 1,
            "artifact_name": "release",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "release_name": "Example",
            "release_notes": "Notes",
            "license_expression": "MIT",
            "node_version_file": ".node-version",
            "python_version_file": ".python-version",
            "sbom_asset": "",
            "builds": [{"id": "windows", "runner_profile": "windows-build", "target": "x", "script": "a.mjs", "assets": ["Sample-win-x64.zip"], "attest_asset": "Sample-win-x64.zip", "packaging": {"type": "portable", "platform": "windows", "arch": "x64", "format": "zip", "product": "Sample"}}]
        });
        let parsed = parse_release_build_manifest(&value, &contract).unwrap();
        let records = required_packaging_verifications(&parsed);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].0, "windows.json");
    }

    #[test]
    fn verification_binds_identity_and_digest() {
        let argv = verify_arguments("a.tar.gz", "fongap-labs/action-worker", &"a".repeat(40)).unwrap();
        assert_eq!(argv[2], "a.tar.gz");
        assert_eq!(argv[4], "fongap-labs/action-worker");
        assert_eq!(argv[6], "fongap-labs/action-worker/.github/workflows/release-app.yml");
        assert_eq!(argv[8], "a".repeat(40));
        assert!(verify_arguments("a", "invalid", &"a".repeat(40)).is_err());
        let digest = "b".repeat(64);
        let result = json!([{"verificationResult": {"statement": {"subject": [{"name": "a.tar.gz", "digest": {"sha256": digest}}]}}}]);
        assert!(has_verified_asset(&result, "a.tar.gz", &digest));
        assert!(!has_verified_asset(&result, "a.tar.gz", &"c".repeat(64)));
        assert!(!has_verified_asset(&result, "b.tar.gz", &digest));
        assert!(!has_verified_asset(&json!({}), "a.tar.gz", &digest));
    }
}
