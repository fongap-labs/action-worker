//! Release dispatch request and manifest validation.

use serde_json::Value;

use crate::policy::{
    assert_branch_release_version, branch_names, validate_repository_capability, PolicyError,
    PolicyResult,
};

fn exact_keys(
    value: &serde_json::Map<String, Value>,
    required: &[&str],
    optional: &[&str],
) -> bool {
    required.iter().all(|key| value.contains_key(*key))
        && value
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_version(value: &str) -> bool {
    let main = value.split('+').next().unwrap_or(value);
    let (base, prerelease) = main.split_once('-').unwrap_or((main, ""));
    let parts: Vec<&str> = base.split('.').collect();
    let numeric = |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
    (3..=4).contains(&parts.len())
        && parts.iter().all(|part| numeric(part))
        && (prerelease.is_empty()
            || prerelease
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-')))
        && value
            .split('+')
            .nth(1)
            .is_none_or(|build| {
                !build.is_empty()
                    && build
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
            })
}

fn is_asset(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn validate_release_provenance(
    request: &Value,
    provenance: &Value,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    let stable = names.stable.as_str();
    let invalid = || PolicyError::new("release provenance does not match the dispatch request.", 66);
    let (request_object, provenance_object) = match (request.as_object(), provenance.as_object()) {
        (Some(request), Some(provenance)) => (request, provenance),
        _ => return Err(invalid()),
    };
    if !exact_keys(
        provenance_object,
        &[
            "artifact_repository",
            "artifact_run_id",
            "schema_version",
            "source_repository",
            "source_sha",
        ],
        &["source_branch"],
    ) {
        return Err(invalid());
    }
    let request_branch = request_object
        .get("source_branch")
        .and_then(Value::as_str)
        .unwrap_or(stable);
    let provenance_branch = provenance_object
        .get("source_branch")
        .and_then(Value::as_str)
        .unwrap_or(stable);
    if provenance_branch != request_branch
        || provenance_object.get("schema_version").and_then(Value::as_str) != Some("1")
        || ["source_repository", "source_sha", "artifact_repository", "artifact_run_id"]
            .iter()
            .any(|key| provenance_object.get(*key) != request_object.get(*key))
    {
        return Err(invalid());
    }
    Ok(())
}

pub fn validate_release(
    request: &Value,
    manifest: Option<&Value>,
    repository_policy: &Value,
    branch_policy: &Value,
) -> PolicyResult<()> {
    let names = branch_names(branch_policy)?;
    let invalid = || PolicyError::new("release dispatch payload is invalid.", 64);
    let object = request.as_object().ok_or_else(invalid)?;
    if !exact_keys(
        object,
        &[
            "artifact_name",
            "artifact_repository",
            "artifact_run_id",
            "request_id",
            "schema_version",
            "source_repository",
            "source_sha",
        ],
        &["source_branch"],
    ) {
        return Err(invalid());
    }
    if let Some(source_branch) = object.get("source_branch") {
        if !source_branch.as_str().is_some_and(|branch| {
            matches!(names.role_of(branch), Some("stable" | "beta"))
        }) {
            return Err(invalid());
        }
    }
    let request_id = text(request, "request_id");
    let source_repository = text(request, "source_repository");
    let source_sha = text(request, "source_sha");
    let artifact_repository = text(request, "artifact_repository");
    let artifact_name = text(request, "artifact_name");
    let artifact_run_id = request
        .get("artifact_run_id")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if object.get("schema_version").and_then(Value::as_str) != Some("2")
        || request_id.is_empty()
        || request_id.len() > 128
        || !request_id.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-')
        })
        || !crate::is_repository_name(source_repository)
        || !crate::is_full_sha(source_sha)
        || !crate::is_repository_name(artifact_repository)
        || artifact_run_id < 1
        || artifact_name.is_empty()
        || artifact_name.len() > 128
        || !artifact_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(invalid());
    }
    let branch = object
        .get("source_branch")
        .and_then(Value::as_str)
        .unwrap_or(&names.stable)
        .to_string();
    let role = names.role_of(&branch);
    if role != Some("stable") && role != Some("beta") {
        return Err(PolicyError::new(
            "Release source must be the stable or beta branch.",
            65,
        ));
    }
    let is_beta = role == Some("beta");
    let beta_prefix = format!("{branch}-beta-");
    let reserved_prefix = names
        .all()
        .iter()
        .filter(|name| **name != names.stable)
        .any(|name| artifact_name.starts_with(&format!("{name}-beta-")));
    if (is_beta && !artifact_name.starts_with(&beta_prefix)) || (!is_beta && reserved_prefix) {
        return Err(PolicyError::new(
            "Release artifact namespace does not match the source branch.",
            65,
        ));
    }
    validate_repository_capability(source_repository, repository_policy, "release-source")?;
    let Some(manifest) = manifest else {
        return Ok(());
    };
    let manifest_invalid = || PolicyError::new("release manifest is invalid.", 64);
    let manifest_object = manifest.as_object().ok_or_else(manifest_invalid)?;
    if !exact_keys(
        manifest_object,
        &["schema_version", "target_repository", "release_key", "version", "assets"],
        &[
            "release_name",
            "release_notes",
            "changelog_entries",
            "prerelease",
            "license",
        ],
    ) || manifest_object.get("schema_version").and_then(Value::as_str) != Some("1")
    {
        return Err(manifest_invalid());
    }
    let target = text(manifest, "target_repository");
    let release_key = text(manifest, "release_key");
    let version = text(manifest, "version");
    if !crate::is_repository_name(target)
        || release_key.is_empty()
        || release_key.len() > 64
        || !release_key.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
        || !is_version(version)
        || manifest_object
            .get("release_name")
            .is_some_and(|v| v.as_str().is_none_or(|s| s.len() > 160))
        || manifest_object
            .get("release_notes")
            .is_some_and(|v| v.as_str().is_none_or(|s| s.len() > 20_000))
        || manifest_object
            .get("changelog_entries")
            .is_some_and(|v| {
                v.as_array().is_none_or(|items| {
                    items.is_empty()
                        || items.len() > 20
                        || items.iter().any(|line| {
                            line.as_str().is_none_or(|line| {
                                line.len() > 300 || line.contains('\n') || line.contains('\r')
                            })
                        })
                })
            })
        || manifest_object
            .get("prerelease")
            .is_some_and(|v| !v.is_boolean())
    {
        return Err(manifest_invalid());
    }
    let assets = manifest
        .get("assets")
        .and_then(Value::as_array)
        .filter(|assets| !assets.is_empty() && assets.len() <= 50)
        .ok_or_else(manifest_invalid)?;
    let mut asset_names = Vec::new();
    for item in assets {
        let asset = item.as_object().ok_or_else(manifest_invalid)?;
        let name = text(item, "name");
        if !exact_keys(asset, &["name", "sha256"], &[])
            || name.len() > 160
            || !is_asset(name)
            || !text(item, "sha256")
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || text(item, "sha256").len() != 64
        {
            return Err(manifest_invalid());
        }
        asset_names.push(name.to_string());
    }
    let unique: std::collections::BTreeSet<&String> = asset_names.iter().collect();
    if unique.len() != asset_names.len() {
        return Err(manifest_invalid());
    }
    if let Some(license) = manifest.get("license") {
        let object = license.as_object().ok_or_else(manifest_invalid)?;
        let expression = text(license, "expression");
        let file = object.get("file");
        if !exact_keys(object, &["expression"], &["file"])
            || expression.is_empty()
            || expression.len() > 128
            || !expression.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
            || !expression
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'(' | b')' | b' ' | b'-'))
            || file.is_some_and(|file| {
                !file.as_str().is_some_and(|file| file.len() <= 160 && is_asset(file))
            })
            || file
                .and_then(Value::as_str)
                .is_some_and(|file| !asset_names.iter().any(|name| name == file))
        {
            return Err(manifest_invalid());
        }
    }
    assert_branch_release_version(
        branch_policy,
        &branch,
        version,
        manifest.get("prerelease").and_then(Value::as_bool) == Some(true),
    )?;
    validate_repository_capability(target, repository_policy, "release-target")?;
    Ok(())
}

pub const RELEASE_VERSION_PATTERN: &str =
    r"^[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[1-9][0-9]*)?$";

/// The application version is supplied only by the release request. It is
/// never read from, compared with or constrained by the source repository.
pub fn normalize_release_version(value: &str) -> PolicyResult<String> {
    let version = value.strip_prefix('v').unwrap_or(value);
    let pattern = regex::Regex::new(RELEASE_VERSION_PATTERN).expect("release version");
    if !pattern.is_match(version) {
        return Err(PolicyError::new(
            format!(
                "Requested release version must be X.Y.Z (formal) or X.Y.Z-beta.N (beta, N >= 1) such as 1.2.3 or 1.2.3-beta.1, with an optional leading v: got '{value}'."
            ),
            64,
        ));
    }
    Ok(version.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseBuildRequest {
    pub request_id: String,
    pub source_repository: String,
    pub source_sha: String,
    pub requested_version: String,
    pub source_branch: Option<String>,
    pub branch: String,
    pub product: Option<String>,
    pub release_notes: Option<String>,
}

pub fn parse_release_build_request(
    value: &Value,
    branch_policy: &Value,
) -> PolicyResult<ReleaseBuildRequest> {
    let invalid = || PolicyError::new("Release build dispatch payload is invalid.", 64);
    let object = value.as_object().ok_or_else(invalid)?;
    let names = branch_names(branch_policy)?;
    let branch = object
        .get("source_branch")
        .and_then(Value::as_str)
        .unwrap_or(&names.stable)
        .to_string();
    let role = names.role_of(&branch);
    if !exact_keys(
        object,
        &[
            "request_id",
            "requested_version",
            "schema_version",
            "source_repository",
            "source_sha",
        ],
        &["product", "release_notes", "source_branch"],
    ) || object.get("schema_version").and_then(Value::as_str) != Some("1")
    {
        return Err(invalid());
    }
    let request_id = text(value, "request_id");
    let source_repository = text(value, "source_repository");
    let source_sha = text(value, "source_sha");
    let requested_version = text(value, "requested_version");
    let version_pattern = regex::Regex::new(RELEASE_VERSION_PATTERN).expect("release version");
    let source_branch_value = object.get("source_branch");
    let product = object.get("product");
    let release_notes = object.get("release_notes");
    if request_id.is_empty()
        || request_id.len() > 128
        || !request_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
        || !crate::is_repository_name(source_repository)
        || !crate::is_full_sha(source_sha)
        || !version_pattern.is_match(requested_version.strip_prefix('v').unwrap_or(requested_version))
        || source_branch_value.is_some_and(|v| v.as_str().is_none() || role.is_none())
        || product.is_some_and(|v| {
            v.as_str().is_none_or(|name| !crate::policy::is_product_name(name))
        })
        || release_notes.is_some_and(|v| v.as_str().is_none())
        || release_notes
            .and_then(Value::as_str)
            .is_some_and(|notes| notes.len() > 20_000)
    {
        return Err(invalid());
    }
    assert_branch_release_version(
        branch_policy,
        &branch,
        requested_version,
        role == Some("development") || role == Some("beta"),
    )?;
    Ok(ReleaseBuildRequest {
        request_id: request_id.to_string(),
        source_repository: source_repository.to_string(),
        source_sha: source_sha.to_string(),
        requested_version: requested_version.to_string(),
        source_branch: source_branch_value.and_then(Value::as_str).map(str::to_string),
        branch,
        product: product.and_then(Value::as_str).map(str::to_string),
        release_notes: release_notes.and_then(Value::as_str).map(str::to_string),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn branch_policy() -> Value {
        json!({"branch_roles": {"stable": "main", "development": "dev", "beta": "next"}})
    }

    fn repository_policy() -> Value {
        json!({
            "fongap-labs/source": ["release-source"],
            "fongap-labs/target": ["release-target"]
        })
    }

    fn request() -> Value {
        json!({
            "schema_version": "2",
            "request_id": "release:1",
            "source_repository": "fongap-labs/source",
            "source_sha": "a".repeat(40),
            "artifact_repository": "fongap-labs/action-worker",
            "artifact_run_id": 123,
            "artifact_name": "release"
        })
    }

    fn manifest() -> Value {
        json!({
            "schema_version": "1",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "version": "1.2.3",
            "assets": [{"name": "example.zip", "sha256": "b".repeat(64)}]
        })
    }

    fn provenance() -> Value {
        let request = request();
        json!({
            "schema_version": "1",
            "source_repository": request["source_repository"],
            "source_sha": request["source_sha"],
            "artifact_repository": request["artifact_repository"],
            "artifact_run_id": request["artifact_run_id"]
        })
    }

    #[test]
    fn release_requests_and_manifests_are_validated() {
        let cameras = (branch_policy(), repository_policy());
        assert!(validate_release(&request(), Some(&manifest()), &cameras.1, &cameras.0).is_ok());
        assert!(validate_release(&request(), None, &cameras.1, &cameras.0).is_ok());
        assert!(validate_release_provenance(&request(), &provenance(), &cameras.0).is_ok());
        for invalid in [
            json!({"schema_version": "1"}),
            json!({"schema_version": "2", "request_id": "bad id"}),
        ] {
            assert_eq!(
                validate_release(&invalid, None, &cameras.1, &cameras.0)
                    .unwrap_err()
                    .code,
                64
            );
        }
        let mut beta = request();
        beta["source_branch"] = json!("next");
        assert_eq!(
            validate_release(&beta, Some(&manifest()), &cameras.1, &cameras.0)
                .unwrap_err()
                .code,
            65
        );
        let mut mismatched = provenance();
        mismatched["source_sha"] = json!("c".repeat(40));
        assert_eq!(
            validate_release_provenance(&request(), &mismatched, &cameras.0)
                .unwrap_err()
                .code,
            66
        );
    }

    #[test]
    fn release_build_requests_are_normalized_and_channel_bound() {
        let branch = branch_policy();
        let request = json!({
            "schema_version": "1",
            "request_id": "release:1",
            "source_repository": "fongap-labs/source",
            "source_sha": "a".repeat(40),
            "requested_version": "v1.2.3"
        });
        let parsed = parse_release_build_request(&request, &branch).unwrap();
        assert_eq!(parsed.branch, "main");
        assert_eq!(normalize_release_version("v1.2.3").unwrap(), "1.2.3");
        assert_eq!(normalize_release_version("1.2.3-beta.2").unwrap(), "1.2.3-beta.2");
        for invalid in ["1.2", "1.2.3-rc.1", "1.2.3-beta.0", "v"] {
            assert_eq!(normalize_release_version(invalid).unwrap_err().code, 64);
        }
        let mut extra = request.clone();
        extra["extra"] = json!(true);
        for invalid in [extra, json!({"schema_version": "2"}), json!({})] {
            assert!(parse_release_build_request(&invalid, &branch).is_err());
        }
        let mut development = request.clone();
        development["source_branch"] = json!("dev");
        assert_eq!(
            parse_release_build_request(&development, &branch)
                .unwrap_err()
                .code,
            65
        );
        development["requested_version"] = json!("1.2.3-beta.1");
        // Only stable and beta publish releases; development stays rejected.
        assert_eq!(
            parse_release_build_request(&development, &branch)
                .unwrap_err()
                .code,
            65
        );
        let mut bad_product = request;
        bad_product["product"] = json!("-bad");
        assert!(parse_release_build_request(&bad_product, &branch).is_err());
    }

    #[test]
    fn manifest_assets_license_and_channel_are_checked() {
        let (branch, repository) = (branch_policy(), repository_policy());
        let mut duplicate = manifest();
        duplicate["assets"] = json!([
            {"name": "a.zip", "sha256": "b".repeat(64)},
            {"name": "a.zip", "sha256": "c".repeat(64)}
        ]);
        assert!(validate_release(&request(), Some(&duplicate), &repository, &branch).is_err());
        let mut license = manifest();
        license["license"] = json!({"expression": "MIT", "file": "missing.txt"});
        assert!(validate_release(&request(), Some(&license), &repository, &branch).is_err());
        let mut channel = manifest();
        channel["version"] = json!("1.2.3-beta.1");
        assert_eq!(
            validate_release(&request(), Some(&channel), &repository, &branch)
                .unwrap_err()
                .code,
            65
        );
        let mut beta = request();
        beta["source_branch"] = json!("next");
        beta["artifact_name"] = json!("next-beta-release");
        let mut beta_manifest = manifest();
        beta_manifest["version"] = json!("1.2.3-beta.1");
        beta_manifest["prerelease"] = json!(true);
        assert!(validate_release(&beta, Some(&beta_manifest), &repository, &branch).is_ok());
    }
}
