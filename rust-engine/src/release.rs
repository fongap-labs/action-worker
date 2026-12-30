//! Release dispatch request and manifest validation.

use serde_json::Value;

use crate::policy::{
    assert_default_publication_branch, assert_release_version, parse_branch_policy,
    validate_repository_capability, PolicyError, PolicyResult,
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
    let parsed = parse_branch_policy(branch_policy)?;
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
    let source_repository = request_object
        .get("source_repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    let request_branch = request_object
        .get("source_branch")
        .and_then(Value::as_str)
        .unwrap_or("");
    if request_branch.is_empty() || parsed.get(source_repository, request_branch).is_none() {
        return Err(invalid());
    }
    // Historical provenance records may omit source_branch; they belong to the
    // exact branch named by the request, never to a default-branch guess.
    let provenance_branch = provenance_object
        .get("source_branch")
        .and_then(Value::as_str)
        .unwrap_or(request_branch);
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
    let parsed = parse_branch_policy(branch_policy)?;
    let invalid = || PolicyError::new("release dispatch payload is invalid.", 64);
    let object = request.as_object().ok_or_else(invalid)?;
    if !exact_keys(
        object,
        &[
            "artifact_name",
            "artifact_repository",
            "artifact_run_id",
            "request_id",
            "requested_version",
            "schema_version",
            "source_branch",
            "source_repository",
            "source_sha",
        ],
        &[],
    ) {
        return Err(invalid());
    }
    let request_id = text(request, "request_id");
    let source_repository = text(request, "source_repository");
    let source_sha = text(request, "source_sha");
    let artifact_repository = text(request, "artifact_repository");
    let artifact_name = text(request, "artifact_name");
    let requested_version = normalize_release_version(text(request, "requested_version"))?;
    if !object
        .get("source_branch")
        .and_then(Value::as_str)
        .is_some_and(|branch| parsed.get(source_repository, branch).is_some())
    {
        return Err(invalid());
    }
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
        .ok_or_else(|| PolicyError::new("Release source branch is not governed.", 65))?
        .to_string();
    let record = parsed.get(source_repository, &branch).ok_or_else(|| {
        PolicyError::new("Release source branch is not governed.", 65)
    })?;
    let is_beta = requested_version.contains("-beta.");
    crate::policy::assert_release_version(
        branch_policy,
        source_repository,
        &branch,
        &requested_version,
        is_beta,
    )?;
    // The channel is a fact of the requested version, matching contracts/release-dispatch.json.
    let channel = if is_beta { "beta" } else { "stable" };
    let expected_prefix = format!("{}-{channel}-", record.line_id);
    let prefix_required = channel != "stable" || !parsed.uses_plain_stable_namespace(record);
    let namespace_invalid = !record.supports(channel)
        || (prefix_required && !artifact_name.starts_with(&expected_prefix))
        || parsed.entries().iter().any(|entry| {
            entry.channels.iter().any(|entry_channel| {
                (entry.line_id != record.line_id || entry_channel != channel)
                    && artifact_name
                        .starts_with(&format!("{}-{entry_channel}-", entry.line_id))
            })
        });
    if namespace_invalid {
        return Err(PolicyError::new(
            "Release artifact namespace does not match the source branch.",
            65,
        ));
    }
    if let Some(version) = manifest
        .and_then(|manifest| manifest.get("version"))
        .and_then(Value::as_str)
    {
        if version != requested_version {
            return Err(PolicyError::new(
                "::error::Release manifest version differs from the dispatch request.",
                66,
            ));
        }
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
    assert_release_version(
        branch_policy,
        source_repository,
        &branch,
        version,
        manifest.get("prerelease").and_then(Value::as_bool) == Some(true),
    )?;
    validate_repository_capability(target, repository_policy, "release-target")?;
    Ok(())
}

pub const RELEASE_VERSION_PATTERN: &str =
    r"^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-beta\.[1-9][0-9]*)?$";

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
    let parsed = parse_branch_policy(branch_policy)?;
    let source_repository = text(value, "source_repository");
    let source_branch_value = object.get("source_branch");
    let branch = source_branch_value
        .and_then(Value::as_str)
        .ok_or_else(invalid)?
        .to_string();
    parsed.get(source_repository, &branch).ok_or_else(invalid)?;
    if !exact_keys(
        object,
        &[
            "request_id",
            "requested_version",
            "schema_version",
            "source_branch",
            "source_repository",
            "source_sha",
        ],
        &["product", "release_notes"],
    ) || object.get("schema_version").and_then(Value::as_str) != Some("1")
    {
        return Err(invalid());
    }
    let request_id = text(value, "request_id");
    let source_sha = text(value, "source_sha");
    let requested_version = text(value, "requested_version");
    let version_pattern = regex::Regex::new(RELEASE_VERSION_PATTERN).expect("release version");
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
    assert_release_version(
        branch_policy,
        source_repository,
        &branch,
        requested_version,
        requested_version.contains("-beta."),
    )?;
    crate::policy::assert_release_route_version(branch_policy, source_repository, &branch, requested_version)?;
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

/// Validates release-source metadata and, for Beta requests, the trusted manual
/// control entry. The control ref comes from the control repository's policy
/// default branch; the source repository's default branch is source-only.
pub fn validate_release_build_request_source(
    branch_policy: &Value,
    request: &ReleaseBuildRequest,
    source_metadata: &Value,
    control_repository: &str,
    control_event_name: &str,
    control_ref: &str,
) -> PolicyResult<()> {
    let parsed = parse_branch_policy(branch_policy)?;
    let source_default_branch = source_metadata
        .get("default_branch")
        .and_then(Value::as_str)
        .unwrap_or("");
    assert_default_publication_branch(
        branch_policy,
        &request.source_repository,
        source_default_branch,
    )?;
    let is_beta = request.requested_version.contains("-beta.");
    assert_release_version(
        branch_policy,
        &request.source_repository,
        &request.branch,
        &request.requested_version,
        is_beta,
    )?;
    if is_beta {
        let trusted_control = crate::ci_evidence::DEFAULT_CONTROL_REPOSITORY;
        let control_default_branch = parsed.default_branch(trusted_control).ok_or_else(|| {
            PolicyError::new(
                "Trusted control repository branch policy is unavailable.",
                65,
            )
        })?;
        let expected_control_ref = format!("refs/heads/{control_default_branch}");
        let source_visibility = source_metadata.get("private").and_then(Value::as_bool);
        if control_repository != trusted_control
            || control_event_name != "workflow_dispatch"
            || control_ref != expected_control_ref.as_str()
            || source_visibility.is_none()
        {
            return Err(PolicyError::new(
                "Beta build requires trusted manual control and known source visibility.",
                75,
            ));
        }
    }
    Ok(())
}

fn is_relative_path(value: &str) -> bool {
    value.is_empty()
        || (value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
            && !value.starts_with('/')
            && !value.split('/').any(|part| part == ".."))
}

pub(crate) fn is_asset_name(value: &str, empty_allowed: bool) -> bool {
    (empty_allowed && value.is_empty())
        || {
            let bytes = value.as_bytes();
            !bytes.is_empty()
                && bytes[0].is_ascii_alphanumeric()
                && bytes
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BuildEntry {
    pub id: String,
    pub runner_profile: String,
    pub target: String,
    pub script: String,
    pub acceptance_script: Option<String>,
    pub setup_rust: Option<bool>,
    pub build_tools: Vec<String>,
    pub packaging: Option<Value>,
    pub assets: Vec<String>,
    pub attest_asset: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReleaseBuildManifest {
    pub root: Option<String>,
    pub artifact_name: String,
    pub target_repository: String,
    pub release_key: String,
    pub release_name: String,
    pub release_notes: String,
    pub changelog_entries: Vec<String>,
    pub license_expression: String,
    pub node_version_file: String,
    pub python_version_file: String,
    pub sbom_asset: String,
    pub builds: Vec<BuildEntry>,
}

pub fn parse_release_build_manifest(
    value: &Value,
    contract: &Value,
) -> PolicyResult<ReleaseBuildManifest> {
    let invalid = || PolicyError::new("Release build manifest is invalid.", 65);
    let object = value.as_object().ok_or_else(invalid)?;
    if !exact_keys(
        object,
        &[
            "artifact_name",
            "builds",
            "license_expression",
            "node_version_file",
            "python_version_file",
            "release_key",
            "release_name",
            "release_notes",
            "sbom_asset",
            "schema_version",
            "target_repository",
        ],
        &["root", "changelog_entries"],
    ) || object.get("schema_version").and_then(Value::as_i64) != Some(1)
    {
        return Err(invalid());
    }
    let root = object.get("root");
    if root.is_some_and(|root| {
        root.as_str()
            .is_none_or(|root| !root.is_empty() && !is_relative_path(root))
    }) {
        return Err(invalid());
    }
    let artifact_name = text(value, "artifact_name");
    let target_repository = text(value, "target_repository");
    let release_key = text(value, "release_key");
    let release_name = text(value, "release_name");
    let release_notes = text(value, "release_notes");
    let license_expression = text(value, "license_expression");
    let node_version_file = text(value, "node_version_file");
    let python_version_file = text(value, "python_version_file");
    let sbom_asset = text(value, "sbom_asset");
    let changelog = object.get("changelog_entries");
    if !is_asset_name(artifact_name, false)
        || !crate::is_repository_name(target_repository)
        || release_key.is_empty()
        || !release_key.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
        || release_name.is_empty()
        || changelog.is_some_and(|entries| {
            entries.as_array().is_none_or(|items| {
                items.is_empty()
                    || items.len() > 20
                    || items.iter().any(|line| {
                        line.as_str().is_none_or(|line| {
                            line.len() > 300 || line.contains('\n') || line.contains('\r')
                        })
                    })
            })
        })
        || license_expression.is_empty()
        || !is_relative_path(node_version_file)
        || !is_relative_path(python_version_file)
        || !is_asset_name(sbom_asset, true)
    {
        return Err(invalid());
    }
    let raw_builds = object
        .get("builds")
        .and_then(Value::as_array)
        .filter(|builds| !builds.is_empty() && builds.len() <= 32)
        .ok_or_else(invalid)?;
    let mut ids = std::collections::BTreeSet::new();
    let mut assets = std::collections::BTreeSet::new();
    let mut builds = Vec::new();
    for build in raw_builds {
        let entry = build.as_object().ok_or_else(|| {
            PolicyError::new("Release build matrix entry is invalid.", 65)
        })?;
        if !exact_keys(
            entry,
            &["assets", "attest_asset", "id", "runner_profile", "script", "target"],
            &["setup_rust", "acceptance_script", "build_tools", "packaging"],
        ) {
            return Err(PolicyError::new(
                "Release build matrix entry is invalid.",
                65,
            ));
        }
        let id = text(build, "id");
        let runner_profile = text(build, "runner_profile");
        let target = text(build, "target");
        let script = text(build, "script");
        let acceptance_script = entry
            .get("acceptance_script")
            .map(|value| value.as_str().unwrap_or("").to_string());
        let setup_rust = entry.get("setup_rust").and_then(Value::as_bool);
        let build_tools: Vec<String> = entry
            .get("build_tools")
            .and_then(Value::as_array)
            .map(|tools| {
                tools
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let assets_list: Vec<String> = entry
            .get("assets")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let attest_asset = text(build, "attest_asset");
        let packaging = entry.get("packaging").cloned();
        let raw_assets = entry.get("assets").and_then(Value::as_array);
        let id_valid = !id.is_empty()
            && id.split('-').all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            });
        let runner_valid = {
            let bytes = runner_profile.as_bytes();
            !bytes.is_empty()
                && bytes.len() <= 64
                && bytes[0].is_ascii_lowercase()
                && bytes
                    .iter()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        };
        let target_valid = !target.is_empty()
            && target
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        let script_valid = is_relative_path(script)
            && (script.ends_with(".ps1") || script.ends_with(".mjs"));
        let acceptance_valid = acceptance_script.as_ref().is_none_or(|script| {
            is_relative_path(script) && (script.ends_with(".ps1") || script.ends_with(".mjs"))
        });
        let tools_valid = entry.get("build_tools").is_none_or(|_| {
            build_tools.len() <= 24
                && build_tools.iter().all(|tool| {
                    let bytes = tool.as_bytes();
                    !bytes.is_empty()
                        && bytes.len() <= 64
                        && bytes[0].is_ascii_alphanumeric()
                        && bytes.iter().all(|b| {
                            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'_' | b'-')
                        })
                })
                && {
                    let unique: std::collections::BTreeSet<&String> = build_tools.iter().collect();
                    unique.len() == build_tools.len()
                }
        });
        let assets_valid = raw_assets.is_some_and(|items| {
            !items.is_empty()
                && items.iter().all(|item| {
                    item.as_str().is_some_and(|name| is_asset_name(name, false))
                })
                && {
                    let unique: std::collections::BTreeSet<&str> =
                        assets_list.iter().map(String::as_str).collect();
                    unique.len() == assets_list.len()
                }
        }) && is_asset_name(&attest_asset, true)
            && (attest_asset.is_empty() || assets_list.iter().any(|asset| asset == attest_asset));
        if !id_valid
            || !runner_valid
            || !target_valid
            || !script_valid
            || !acceptance_valid
            || setup_rust.is_some() != entry.get("setup_rust").is_some()
            || !tools_valid
            || !assets_valid
        {
            return Err(PolicyError::new(
                "Release build matrix entry is invalid.",
                65,
            ));
        }
        if let Some(packaging_value) = &packaging {
            if packaging_value.get("archive_name").is_some() {
                return Err(PolicyError::new("Release archive names are resolved centrally.", 65));
            }
            let parsed = crate::packaging::parse_packaging_target(packaging_value, contract)?;
            let suffix = format!(".{}", parsed.format.to_lowercase());
            let matching: Vec<&String> = assets_list
                .iter()
                .filter(|asset| asset.to_lowercase().ends_with(&suffix))
                .collect();
            let archive = crate::packaging::resolve_packaging_names(packaging_value, contract)?
                .into_iter()
                .find(|(key, _)| key == "archive")
                .map(|(_, value)| value)
                .unwrap_or_default();
            if matching.len() != 1
                || (parsed.product.is_some() && matching[0] != &archive)
                || (parsed.format == "exe" && build_tools.is_empty())
            {
                return Err(PolicyError::new(
                    "Declared packaging asset or build tools do not match the target.",
                    65,
                ));
            }
        }
        if !ids.insert(id.to_string()) {
            return Err(PolicyError::new(
                format!("Duplicate release build id: {id}."),
                65,
            ));
        }
        for asset in &assets_list {
            if !assets.insert(asset.clone()) {
                return Err(PolicyError::new(
                    format!("Duplicate release asset name: {asset}."),
                    65,
                ));
            }
        }
        builds.push(BuildEntry {
            id: id.to_string(),
            runner_profile: runner_profile.to_string(),
            target: target.to_string(),
            script: script.to_string(),
            acceptance_script,
            setup_rust,
            build_tools,
            packaging,
            assets: assets_list,
            attest_asset: attest_asset.to_string(),
        });
    }
    if !sbom_asset.is_empty() && assets.contains(sbom_asset) {
        return Err(PolicyError::new(
            format!("SBOM asset duplicates a build asset: {sbom_asset}."),
            65,
        ));
    }
    Ok(ReleaseBuildManifest {
        root: root.and_then(Value::as_str).map(str::to_string),
        artifact_name: artifact_name.to_string(),
        target_repository: target_repository.to_string(),
        release_key: release_key.to_string(),
        release_name: release_name.to_string(),
        release_notes: release_notes.to_string(),
        changelog_entries: changelog
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        license_expression: license_expression.to_string(),
        node_version_file: node_version_file.to_string(),
        python_version_file: python_version_file.to_string(),
        sbom_asset: sbom_asset.to_string(),
        builds,
    })
}

pub const NPM_RELEASE_REPOSITORY: &str = "fongap-labs/plugins";

/// Only stable DSH plugin releases publish npm packages before their formal
/// tag. Beta/prerelease versions publish verified GitHub Release assets only.
pub fn is_stable_npm_release(version: &str, is_prerelease: bool) -> bool {
    let parts: Vec<&str> = version.split('.').collect();
    !is_prerelease
        && parts.len() == 3
        && parts.iter().all(|part| {
            !part.is_empty()
                && part.bytes().all(|byte| byte.is_ascii_digit())
                && (*part == "0" || !part.starts_with('0'))
        })
}

pub fn select_pre_tag_npm_asset(
    source_repository: &str,
    target_repository: &str,
    release_key: &str,
    version: &str,
    is_prerelease: bool,
    assets: &[(String, String)],
) -> PolicyResult<Option<(String, String)>> {
    if target_repository != NPM_RELEASE_REPOSITORY {
        return Ok(None);
    }
    if source_repository != NPM_RELEASE_REPOSITORY {
        return Err(PolicyError::new(
            "::error::npm release source must be fongap-labs/plugins.",
            66,
        ));
    }
    // Beta releases remain GitHub-only even if their assets contain an npm tarball.
    if is_prerelease || version.contains('-') {
        return Ok(None);
    }
    if !is_stable_npm_release(version, is_prerelease) {
        return Err(PolicyError::new(
            "::error::Stable npm release requires an X.Y.Z version.",
            66,
        ));
    }
    let tarballs: Vec<&(String, String)> = assets
        .iter()
        .filter(|(name, _)| name.ends_with(".tgz"))
        .collect();
    if tarballs.len() != 1 || tarballs[0].0 != format!("fongap-labs-{release_key}.tgz") {
        return Err(PolicyError::new(
            "::error::DSH plugin Release must contain exactly its named npm tarball.",
            66,
        ));
    }
    Ok(Some(tarballs[0].clone()))
}

pub fn pin_format(path: &str) -> PolicyResult<&'static str> {
    if path.ends_with(".json") {
        Ok("json")
    } else if path.ends_with(".toml") {
        Ok("toml")
    } else {
        Err(PolicyError::new(
            format!("Follow pin file must be a .json or .toml file: {path}."),
            65,
        ))
    }
}

pub fn is_pin_value_of(kind: &str, value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if kind == "commit" {
        return text.len() == 40
            && text
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    }
    regex::Regex::new(
        r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$",
    )
    .expect("semver")
    .is_match(text)
}

pub fn bind_release_archive_names(
    manifest: &mut ReleaseBuildManifest,
    version: &str,
    contract: &Value,
) -> PolicyResult<()> {
    let version = normalize_release_version(version)?;
    let mut names = std::collections::BTreeSet::new();
    for build in &mut manifest.builds {
        if let Some(packaging) = &mut build.packaging {
            if packaging.get("versioned_archive").and_then(Value::as_bool) == Some(true) {
                let parsed = crate::packaging::parse_packaging_target(packaging, contract)?;
                let product = parsed.product.as_deref().unwrap_or_default();
                let platform = match (parsed.platform.as_str(), parsed.arch.as_str()) {
                    ("windows", "x64") => "win64".to_string(),
                    ("windows", arch) => format!("win-{arch}"),
                    (platform, arch) => format!("{platform}-{arch}"),
                };
                let archive = format!("{product}-desktop-{version}-{platform}.{}", parsed.format);
                let suffix = format!(".{}", parsed.format);
                let asset = build
                    .assets
                    .iter_mut()
                    .find(|name| name.ends_with(&suffix))
                    .ok_or_else(|| PolicyError::new("Missing declared packaging archive.", 65))?;
                if build.attest_asset == *asset {
                    build.attest_asset.clone_from(&archive);
                }
                asset.clone_from(&archive);
                packaging["archive_name"] = Value::String(archive);
            }
        }
        for asset in &build.assets {
            if !is_asset_name(asset, false)
                || asset == &manifest.sbom_asset
                || !names.insert(asset.clone())
            {
                return Err(PolicyError::new("Resolved release assets are invalid or duplicated.", 65));
            }
        }
    }
    Ok(())
}

pub fn resolve_release_build_matrix(
    manifest: &ReleaseBuildManifest,
    runner_policy: &crate::runner_policy_gate::RunnerPolicy,
    contract: &Value,
) -> PolicyResult<Vec<Value>> {
    let mut matrix = Vec::new();
    for build in &manifest.builds {
        let (name, profile) = crate::runner_policy_gate::resolve_runner_profile(
            runner_policy,
            &build.runner_profile,
        )
        .map_err(|error| PolicyError::new(error, 65))?;
        if profile.trust_domain != "sandbox" {
            return Err(PolicyError::new(
                format!(
                    "Release build runner profile must use the sandbox trust domain: {}.",
                    build.runner_profile
                ),
                77,
            ));
        }
        let packaging = match &build.packaging {
            Some(value) => Some(crate::packaging::parse_packaging_target(value, contract)?),
            None => None,
        };
        if let Some(target) = &packaging {
            crate::packaging::assert_packaging_runner(target, &profile.labels)?;
        }
        let mut entry = serde_json::json!({
            "id": build.id,
            "runner_profile": name,
            "runner_labels_json": serde_json::to_string(&profile.labels).unwrap_or_default(),
            "target": build.target,
            "setup_rust": build.setup_rust != Some(false),
            "script": build.script,
            "attest_asset": build.attest_asset,
            "acceptance_script": build.acceptance_script.clone().unwrap_or_default(),
            "build_tools_json": serde_json::to_string(&build.build_tools).unwrap_or_default()
        });
        if let Some(target) = &packaging {
            entry["packaging"] = build.packaging.clone().unwrap_or(Value::Null);
            let suffix = format!(".{}", target.format);
            let assets: Vec<&String> = build
                .assets
                .iter()
                .filter(|asset| asset.to_lowercase().ends_with(&suffix))
                .collect();
            entry["packaging_assets_json"] =
                Value::String(serde_json::to_string(&assets).unwrap_or_default());
        }
        matrix.push(entry);
    }
    Ok(matrix)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReleaseBuildProduct {
    pub product: String,
    pub manifest_path: String,
    pub product_root: String,
    pub manifest: ReleaseBuildManifest,
    pub follows_text: Option<String>,
}

/// Reads the release manifest of the product the request names, from the
/// immutable source commit. The manifest path is decided by discovery.
pub fn resolve_release_build_product(
    reader: &dyn crate::github::GithubRead,
    request: &ReleaseBuildRequest,
    contract: &Value,
) -> PolicyResult<ReleaseBuildProduct> {
    let discovery =
        crate::product::discover_products(reader, &request.source_repository, &request.source_sha)?;
    let product =
        crate::product::select_product(&discovery.products, request.product.as_deref().unwrap_or(""))?;
    let manifest_text = product
        .files
        .get("release.manifest.json")
        .ok_or_else(|| {
            PolicyError::new(
                format!(
                    "Product has no release manifest: {}/release.manifest.json.",
                    product.directory
                ),
                65,
            )
        })?;
    let manifest_value: Value = serde_json::from_str(manifest_text).map_err(|_| {
        PolicyError::new("Release build manifest must be valid JSON.", 65)
    })?;
    Ok(ReleaseBuildProduct {
        product: product.name.clone(),
        manifest_path: format!("{}/release.manifest.json", product.directory),
        product_root: product.root.clone(),
        manifest: parse_release_build_manifest(&manifest_value, contract)?,
        follows_text: product.files.get("follows.json").cloned(),
    })
}

/// Check the entries that the existing build matrix will execute, before allocating
/// platform runners. Select each path from the already parsed product manifest
/// and immutable source commit rather than listing every file (large trees may
/// be truncated). This proves presence only; product CI and acceptance still
/// have to execute the scripts.
pub fn verify_release_script_entries(
    reader: &dyn crate::github::GithubRead,
    request: &ReleaseBuildRequest,
    product: &ReleaseBuildProduct,
) -> PolicyResult<()> {
    if !crate::is_full_sha(&request.source_sha) {
        return Err(PolicyError::new("Release script check requires an immutable source SHA.", 65));
    }
    let mut paths = std::collections::BTreeSet::new();
    for build in &product.manifest.builds {
        for script in std::iter::once(build.script.as_str())
            .chain(build.acceptance_script.as_deref())
        {
            // The manifest parser allows leading "./" and repeated separators.
            // Normalize the same repository-relative path the runner resolves.
            if !is_relative_path(script) || script.is_empty() {
                return Err(PolicyError::new("Invalid release script path.", 65));
            }
            let path = format!("{}/{}", product.product_root, script)
                .split('/')
                .filter(|part| !part.is_empty() && *part != ".")
                .collect::<Vec<_>>()
                .join("/");
            if !is_relative_path(&path) || path.is_empty() {
                return Err(PolicyError::new("Invalid release script path.", 65));
            }
            paths.insert(path);
        }
    }
    for path in paths {
        // All path characters admitted by the manifest are URI-safe.
        let entry = reader.get(&format!(
            "repos/{}/contents/{path}?ref={}",
            request.source_repository, request.source_sha
        )).map_err(|error| {
            let message = if error.is_missing() {
                format!("Declared release script is missing at the selected source SHA: {path}.")
            } else {
                format!("Cannot verify declared release script {path}: {}", error.message)
            };
            PolicyError::new(message, 65)
        })?;
        if entry.get("type").and_then(Value::as_str) != Some("file")
            || entry.get("submodule_git_url").is_some()
        {
            return Err(PolicyError::new(
                format!("Declared release script is not a file at the selected source SHA: {path}."),
                65,
            ));
        }
    }
    Ok(())
}

/// A follower may only release when each pin in its source commit holds a
/// value that a published release of its upstream produced.
pub fn verify_follow_pins(
    reader: &dyn crate::github::GithubRead,
    repository: &str,
    sha: &str,
    follows_text: &str,
    policy: &Value,
) -> PolicyResult<()> {
    let manifest_value: Value = serde_json::from_str(follows_text)
        .map_err(|_| PolicyError::new("Follow manifest must be valid JSON.", 65))?;
    let manifest = crate::follow::parse_follow_manifest(&manifest_value)?;
    let upstream = manifest.upstream_repository.clone();
    if !crate::policy::has_repository_capability(policy, &upstream, "release-target") {
        return Err(PolicyError::new(
            format!("Follow upstream is not a managed release target: {upstream}."),
            65,
        ));
    }
    for pin in &manifest.pins {
        let text = crate::follow::read_file_at(reader, repository, &pin.path, sha, 256 * 1024)?
            .ok_or_else(|| {
                PolicyError::new(
                    format!("Follow pin file is missing at the source commit: {}.", pin.path),
                    65,
                )
            })?;
        let value = crate::follow::pin_value_at(&pin.path, &text, &pin.key)?;
        if !crate::follow::is_pin_value_of(&pin.value, &value) {
            return Err(PolicyError::new(
                format!(
                    "Follow pin {} in {} must hold a single {} string.",
                    pin.key, pin.path, pin.value
                ),
                65,
            ));
        }
        let value_text = value.as_str().unwrap_or("");
        if !crate::follow::is_pin_published(
            reader,
            &upstream,
            &manifest.upstream_release_key,
            &pin.value,
            value_text,
        )? {
            return Err(PolicyError::new(
                format!(
                    "Follow pin {} in {} is not a published {} of {} ({}): {value_text}. Release the upstream first, or pin a published value.",
                    pin.key, pin.path, pin.value, upstream, manifest.upstream_release_key
                ),
                65,
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/source": {
                    "release_key": "source",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect next", "template": "protected"}},
                        "custom": {"line_id": "custom", "release_id": "", "channels": ["stable", "beta"], "ruleset": {"name": "Protect custom", "template": "protected"}}
                    }
                }
            }
        })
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
            "requested_version": "1.2.3",
            "source_repository": "fongap-labs/source",
            "source_branch": "main",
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
            "source_branch": request["source_branch"],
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
        // A non-default branch that supports stable is not treated as beta.
        let mut custom = request();
        custom["source_branch"] = json!("custom");
        custom["artifact_name"] = json!("custom-stable-release");
        assert!(validate_release(&custom, Some(&manifest()), &cameras.1, &cameras.0).is_ok());
        // The same line can also publish the beta channel.
        let mut custom_beta = request();
        custom_beta["source_branch"] = json!("custom");
        custom_beta["requested_version"] = json!("1.2.3-beta.1");
        custom_beta["artifact_name"] = json!("custom-beta-release");
        let mut custom_beta_manifest = manifest();
        custom_beta_manifest["version"] = json!("1.2.3-beta.1");
        custom_beta_manifest["prerelease"] = json!(true);
        assert!(validate_release(
            &custom_beta,
            Some(&custom_beta_manifest),
            &cameras.1,
            &cameras.0
        )
        .is_ok());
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
    fn release_dispatch_contract_requires_bound_requested_version() {
        let cameras = (branch_policy(), repository_policy());
        assert!(validate_release(&request(), None, &cameras.1, &cameras.0).is_ok());
        let mut missing = request();
        missing.as_object_mut().unwrap().remove("requested_version");
        assert_eq!(
            validate_release(&missing, None, &cameras.1, &cameras.0)
                .unwrap_err()
                .code,
            64
        );
        let mut invalid_version = request();
        invalid_version["requested_version"] = json!("v1.2.3-rc.1");
        assert_eq!(
            validate_release(&invalid_version, None, &cameras.1, &cameras.0)
                .unwrap_err()
                .code,
            64
        );
        let mut wrong_channel = request();
        wrong_channel["requested_version"] = json!("1.2.3-beta.1");
        assert_eq!(
            validate_release(&wrong_channel, None, &cameras.1, &cameras.0)
                .unwrap_err()
                .code,
            65
        );
        let mut wrong_manifest_version = manifest();
        wrong_manifest_version["version"] = json!("1.2.4");
        assert_eq!(
            validate_release(&request(), Some(&wrong_manifest_version), &cameras.1, &cameras.0)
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
            "source_branch": "main",
            "source_sha": "a".repeat(40),
            "requested_version": "v1.2.3"
        });
        let parsed = parse_release_build_request(&request, &branch).unwrap();
        assert_eq!(parsed.branch, "main");
        assert_eq!(normalize_release_version("v1.2.3").unwrap(), "1.2.3");
        assert_eq!(normalize_release_version("1.2.3-beta.2").unwrap(), "1.2.3-beta.2");
        for invalid in ["1.2", "1.2.3-rc.1", "1.2.3-beta.0", "01.2.3", "1.02.3", "1.2.03", "v"] {
            assert_eq!(normalize_release_version(invalid).unwrap_err().code, 64);
        }
        let mut extra = request.clone();
        extra["extra"] = json!(true);
        for invalid in [extra, json!({"schema_version": "2"}), json!({})] {
            assert!(parse_release_build_request(&invalid, &branch).is_err());
        }
        let mut unsupported = request.clone();
        unsupported["source_branch"] = json!("dev");
        assert_eq!(
            parse_release_build_request(&unsupported, &branch)
                .unwrap_err()
                .code,
            64
        );
        let mut bad_product = request;
        bad_product["product"] = json!("-bad");
        assert!(parse_release_build_request(&bad_product, &branch).is_err());
    }

    #[test]
    fn release_build_manifests_are_exact_and_unique() {
        let contract = json!({});
        let build = json!({
            "id": "linux",
            "runner_profile": "linux-standard",
            "target": "x86_64-unknown-linux-gnu",
            "script": "build/main.mjs",
            "assets": ["app.tar.gz"],
            "attest_asset": ""
        });
        let manifest = json!({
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
            "builds": [build]
        });
        assert_eq!(parse_release_build_manifest(&manifest, &contract).unwrap().builds.len(), 1);
        let mut duplicate = manifest.clone();
        duplicate["builds"] = json!([
            {"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "a.mjs", "assets": ["a.zip"], "attest_asset": ""},
            {"id": "windows", "runner_profile": "windows-build", "target": "y", "script": "b.mjs", "assets": ["a.zip"], "attest_asset": ""}
        ]);
        assert!(parse_release_build_manifest(&duplicate, &contract).is_err());
        let mut sbom = manifest.clone();
        sbom["sbom_asset"] = json!("app.tar.gz");
        assert!(parse_release_build_manifest(&sbom, &contract).is_err());
        let mut empty_license = manifest;
        empty_license["license_expression"] = json!("");
        assert!(parse_release_build_manifest(&empty_license, &contract).is_err());
    }

    #[test]
    fn npm_pre_tag_assets_are_scoped_to_stable_plugins() {
        let asset = ("fongap-labs-delta.tgz".to_string(), "a".repeat(64));
        assert!(is_stable_npm_release("1.2.3", false));
        assert!(!is_stable_npm_release("1.2.3-beta.1", false));
        assert!(!is_stable_npm_release("01.2.3", false));
        assert!(!is_stable_npm_release("1.2", false));
        assert_eq!(
            select_pre_tag_npm_asset(
                "fongap-labs/plugins",
                "fongap-labs/plugins",
                "delta",
                "1.2.3",
                false,
                std::slice::from_ref(&asset)
            )
            .unwrap(),
            Some(asset.clone())
        );
        assert_eq!(
            select_pre_tag_npm_asset(
                "fongap-labs/plugins",
                "fongap-labs/other",
                "delta",
                "1.2.3",
                false,
                &[asset.clone()]
            )
            .unwrap(),
            None
        );
        assert!(select_pre_tag_npm_asset(
            "fongap-labs/other",
            "fongap-labs/plugins",
            "delta",
            "1.2.3",
            false,
            &[]
        )
        .is_err());
        assert_eq!(
            select_pre_tag_npm_asset(
                "fongap-labs/plugins",
                "fongap-labs/plugins",
                "delta",
                "1.2.3-beta.1",
                true,
                &[asset.clone()]
            )
            .unwrap(),
            None
        );
        assert!(select_pre_tag_npm_asset(
            "fongap-labs/plugins",
            "fongap-labs/plugins",
            "delta",
            "1.2.3",
            false,
            &[]
        )
        .is_err());
    }

    #[test]
    fn follow_pin_values_are_format_checked() {
        assert_eq!(pin_format("pins.json").unwrap(), "json");
        assert_eq!(pin_format("pins.toml").unwrap(), "toml");
        assert_eq!(pin_format("pins.yaml").unwrap_err().code, 65);
        assert!(is_pin_value_of("commit", &json!("a".repeat(40))));
        assert!(!is_pin_value_of("commit", &json!("A".repeat(40))));
        assert!(!is_pin_value_of("commit", &json!("main")));
        assert!(is_pin_value_of("version", &json!("1.2.3")));
        assert!(is_pin_value_of("version", &json!("1.2.3-beta.1+build")));
        for invalid in ["1.2", "01.2.3", "v1.2.3", ""] {
            assert!(!is_pin_value_of("version", &json!(invalid)), "{invalid}");
        }
        assert!(!is_pin_value_of("version", &json!(1)));
    }

    #[test]
    fn optional_portable_archive_version_is_bound_from_the_release_request() {
        let contract: Value = serde_json::from_str(include_str!("../../contracts/release-build.json")).unwrap();
        let mut source = json!({
            "schema_version": 1,
            "artifact_name": "release",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "release_name": "Example",
            "release_notes": "",
            "license_expression": "MIT",
            "node_version_file": ".node-version",
            "python_version_file": "",
            "sbom_asset": "",
            "builds": [{
                "id": "windows-x64",
                "runner_profile": "windows-build",
                "target": "x86_64-pc-windows-msvc",
                "script": "build.ps1",
                "assets": ["Example-win-x64.zip"],
                "attest_asset": "Example-win-x64.zip",
                "packaging": {
                    "type": "portable", "platform": "windows", "arch": "x64", "format": "zip",
                    "product": "Example", "versioned_archive": true
                }
            }]
        });
        let manifest = parse_release_build_manifest(&source, &contract).unwrap();
        for (input, expected) in [
            ("v1.2.3", "Example-desktop-1.2.3-win64.zip"),
            ("1.2.3-beta.9", "Example-desktop-1.2.3-beta.9-win64.zip"),
        ] {
            let mut manifest = manifest.clone();
            bind_release_archive_names(&mut manifest, input, &contract).unwrap();
            let build = &manifest.builds[0];
            assert_eq!(build.assets, [expected]);
            assert_eq!(build.attest_asset, expected);
            assert_eq!(build.packaging.as_ref().unwrap()["archive_name"], expected);
        }
        source["builds"][0]["packaging"]["archive_name"] = json!("Example-override.zip");
        assert!(parse_release_build_manifest(&source, &contract).is_err());
        source["builds"][0]["packaging"].as_object_mut().unwrap().remove("archive_name");
        source["builds"][0]["packaging"].as_object_mut().unwrap().remove("versioned_archive");
        let mut legacy = parse_release_build_manifest(&source, &contract).unwrap();
        bind_release_archive_names(&mut legacy, "1.2.3", &contract).unwrap();
        assert_eq!(legacy.builds[0].assets, ["Example-win-x64.zip"]);
    }

    #[test]
    fn build_matrix_resolves_the_runner_and_rejects_non_sandbox_profiles() {
        use crate::runner_policy_gate::{RunnerPolicy, RunnerProfile};
        let contract = json!({});
        let manifest = json!({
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
            "builds": [{
                "id": "linux",
                "runner_profile": "linux-standard",
                "target": "x86_64-unknown-linux-gnu",
                "script": "build/main.mjs",
                "assets": ["app.tar.gz"],
                "attest_asset": "app.tar.gz"
            }]
        });
        let parsed = parse_release_build_manifest(&manifest, &contract).unwrap();
        let profile = |trust_domain: &str| RunnerProfile {
            enabled: true,
            backend: "github".to_string(),
            trust_domain: trust_domain.to_string(),
            labels: vec!["ubuntu-24.04".to_string()],
            fallback_profiles: Vec::new(),
        };
        let policy = RunnerPolicy {
            schema_version: 1,
            profiles: std::collections::BTreeMap::from([(
                "linux-standard".to_string(),
                profile("sandbox"),
            )]),
        };
        let matrix = resolve_release_build_matrix(&parsed, &policy, &contract).unwrap();
        assert_eq!(matrix[0]["runner_profile"], "linux-standard");
        assert_eq!(matrix[0]["runner_labels_json"], "[\"ubuntu-24.04\"]");
        assert_eq!(matrix[0]["setup_rust"], true);
        assert_eq!(matrix[0]["attest_asset"], "app.tar.gz");
        let rejected = RunnerPolicy {
            schema_version: 1,
            profiles: std::collections::BTreeMap::from([(
                "linux-standard".to_string(),
                profile("target"),
            )]),
        };
        assert_eq!(
            resolve_release_build_matrix(&parsed, &rejected, &contract)
                .unwrap_err()
                .code,
            77
        );
    }

    #[test]
    fn release_products_are_discovered_and_follow_pins_must_be_published() {
        use crate::github::GithubError;
        use base64::Engine;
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
        let repository = "fongap-labs/source";
        let sha = "a".repeat(40);
        let manifest = json!({
            "schema_version": 1,
            "root": "app",
            "artifact_name": "release",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "release_name": "Example",
            "release_notes": "Notes",
            "license_expression": "MIT",
            "node_version_file": ".node-version",
            "python_version_file": ".python-version",
            "sbom_asset": "",
            "builds": [{"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "a.mjs", "assets": ["a.tar.gz"], "attest_asset": ""}]
        });
        let contents = |value: &Value| json!({"encoding": "base64", "content": base64::engine::general_purpose::STANDARD.encode(value.to_string())});
        let reader = Reader(BTreeMap::from([
            (
                format!("repos/{repository}/contents/projects?ref={sha}"),
                json!([{"name": "alpha", "type": "dir", "size": 0}]),
            ),
            (
                format!("repos/{repository}/contents/projects/alpha?ref={sha}"),
                json!([{"name": "release.manifest.json", "type": "file", "size": 10}, {"name": "follows.json", "type": "file", "size": 10}]),
            ),
            (
                format!("repos/{repository}/contents/projects/alpha/release.manifest.json?ref={sha}"),
                contents(&manifest),
            ),
            (
                format!("repos/{repository}/contents/projects/alpha/follows.json?ref={sha}"),
                contents(&json!({
                    "upstream": {"repository": "fongap-labs/delta", "release_key": "delta"},
                    "pins": [{"path": "package.json", "key": "/version", "value": "version"}]
                })),
            ),
            (
                format!("repos/{repository}/contents/.github?ref={sha}"),
                json!([]),
            ),
            (
                format!("repos/{repository}/contents/package.json?ref={sha}"),
                contents(&json!({"version": "1.2.3"})),
            ),
        ]));
        let request = ReleaseBuildRequest {
            request_id: "release:1".to_string(),
            source_repository: repository.to_string(),
            source_sha: sha.clone(),
            requested_version: "1.2.3".to_string(),
            source_branch: None,
            branch: "main".to_string(),
            product: None,
            release_notes: None,
        };
        let resolved = resolve_release_build_product(&reader, &request, &json!({})).unwrap();
        assert_eq!(resolved.product, "alpha");
        assert_eq!(resolved.manifest_path, "projects/alpha/release.manifest.json");
        assert!(resolved.follows_text.is_some());
        let follows = resolved.follows_text.unwrap();
        let policy = json!({"fongap-labs/delta": ["release-target"]});
        assert_eq!(
            verify_follow_pins(&reader, repository, &sha, &follows, &policy)
                .unwrap_err()
                .code,
            65
        );
    }

    #[test]
    fn release_preflight_checks_only_declared_script_files_at_the_immutable_source() {
        use crate::github::GithubError;
        use std::cell::RefCell;
        use std::collections::BTreeMap;
        struct Reader {
            replies: BTreeMap<String, Result<Value, GithubError>>,
            calls: RefCell<Vec<String>>,
        }
        impl crate::github::GithubRead for Reader {
            fn get(&self, path: &str) -> Result<Value, GithubError> {
                self.calls.borrow_mut().push(path.to_string());
                self.replies.get(path).cloned().unwrap_or_else(|| Err(GithubError {
                    status: Some(404),
                    message: "not found".to_string(),
                }))
            }
        }
        let repository = "fongap-labs/source";
        let sha = "a".repeat(40);
        let request = ReleaseBuildRequest {
            request_id: "release:1".to_string(),
            source_repository: repository.to_string(),
            source_sha: sha.clone(),
            requested_version: "1.2.3".to_string(),
            source_branch: None,
            branch: "main".to_string(),
            product: None,
            release_notes: None,
        };
        let mut manifest = json!({
            "schema_version": 1,
            "artifact_name": "release",
            "target_repository": "fongap-labs/target",
            "release_key": "example",
            "release_name": "Example",
            "release_notes": "Notes",
            "license_expression": "MIT",
            "node_version_file": ".node-version",
            "python_version_file": "",
            "sbom_asset": "",
            "builds": [
                {"id": "linux", "runner_profile": "linux-standard", "target": "x", "script": "./build//build.mjs", "assets": ["a.tar.gz"], "attest_asset": ""},
                {"id": "linux-two", "runner_profile": "linux-standard", "target": "y", "script": "build/build.mjs", "assets": ["b.tar.gz"], "attest_asset": ""},
                {"id": "windows", "runner_profile": "windows-build", "target": "z", "script": "build/build.ps1", "acceptance_script": "tests/accept.mjs", "assets": ["a.zip"], "attest_asset": ""}
            ]
        });
        for root in ["", "projects/alpha"] {
            if root.is_empty() {
                manifest.as_object_mut().unwrap().remove("root");
            } else {
                manifest["root"] = json!(root);
            }
            let product = ReleaseBuildProduct {
                product: "alpha".to_string(),
                manifest_path: ".github/release.manifest.json".to_string(),
                product_root: root.to_string(),
                manifest: parse_release_build_manifest(&manifest, &json!({})).unwrap(),
                follows_text: None,
            };
            let key = |script: &str| {
                format!("repos/{repository}/contents/{}?ref={sha}", if root.is_empty() {
                    script.to_string()
                } else {
                    format!("{root}/{script}")
                })
            };
            let mut replies = BTreeMap::new();
            for script in ["build/build.mjs", "build/build.ps1", "tests/accept.mjs"] {
                replies.insert(key(script), Ok(json!({"type": "file", "size": 30})));
            }
            let valid = Reader { replies: replies.clone(), calls: RefCell::new(Vec::new()) };
            verify_release_script_entries(&valid, &request, &product).unwrap();
            assert_eq!(*valid.calls.borrow(), vec![
                key("build/build.mjs"), key("build/build.ps1"), key("tests/accept.mjs"),
            ]);
            let missing = key("tests/accept.mjs");
            for reply in [
                None, // 404
                Some(Ok(json!([{"type":"file"}]))), // directory
                Some(Ok(json!({"type":"symlink", "target": "absent-file"}))), // unresolved link
                Some(Ok(json!({"type":"file", "submodule_git_url": "https://example.invalid"}))),
                Some(Err(GithubError { status: Some(403), message: "forbidden".to_string() })),
                Some(Err(GithubError { status: Some(503), message: "temporarily unavailable".to_string() })),
            ] {
                let mut bad = replies.clone();
                match reply {
                    Some(value) => { bad.insert(missing.clone(), value); },
                    None => { bad.remove(&missing); },
                }
                let invalid = Reader { replies: bad, calls: RefCell::new(Vec::new()) };
                let error = verify_release_script_entries(&invalid, &request, &product).unwrap_err();
                assert_eq!(error.code, 65);
                assert!(error.message.contains("tests/accept.mjs"));
            }
            let invalid = Reader { replies: BTreeMap::new(), calls: RefCell::new(Vec::new()) };
            assert!(verify_release_script_entries(&invalid, &request, &product).unwrap_err()
                .message.contains("build/build.mjs"));
            let mut unpinned = request.clone();
            unpinned.source_sha = "main".to_string();
            assert!(verify_release_script_entries(&valid, &unpinned, &product).is_err());
            assert_eq!(valid.calls.borrow().len(), 3);
        }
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
            66
        );
        let mut beta = request();
        beta["source_branch"] = json!("next");
        beta["requested_version"] = json!("1.2.3-beta.1");
        beta["artifact_name"] = json!("next-beta-release");
        let mut beta_manifest = manifest();
        beta_manifest["version"] = json!("1.2.3-beta.1");
        beta_manifest["prerelease"] = json!(true);
        assert!(validate_release(&beta, Some(&beta_manifest), &repository, &branch).is_ok());
    }

    fn beta_release_branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                "fongap-labs/action-worker": {
                    "release_key": "action-worker",
                    "default_branch": "main",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "Protect control main", "template": "protected"}},
                        "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "Protect control next", "template": "protected"}}
                    }
                },
                "fongap-labs/delta": {
                    "release_key": "delta",
                    "default_branch": "custom",
                    "governed_branches": {
                        "main": {"line_id": "main", "release_id": "delta", "channels": ["stable", "beta"], "ruleset": {"name": "Protect delta main", "template": "protected"}},
                        "custom": {"line_id": "custom", "release_id": "delta-custom", "channels": ["stable", "beta"], "ruleset": {"name": "Protect delta custom", "template": "protected"}}
                    }
                }
            }
        })
    }

    fn beta_release_request(policy: &Value) -> ReleaseBuildRequest {
        parse_release_build_request(
            &json!({
                "schema_version": "1",
                "request_id": "manual:fongap-labs-delta:51246817042:1",
                "source_repository": "fongap-labs/delta",
                "source_branch": "custom",
                "source_sha": "a".repeat(40),
                "requested_version": "0.1.0-beta.1"
            }),
            policy,
        )
        .unwrap()
    }

    #[test]
    fn beta_release_validation_accepts_normal_beta_release_with_distinct_defaults() {
        let policy = beta_release_branch_policy();
        let request = beta_release_request(&policy);
        let metadata = json!({"default_branch": "custom", "private": false});
        validate_release_build_request_source(
            &policy,
            &request,
            &metadata,
            "fongap-labs/action-worker",
            "workflow_dispatch",
            "refs/heads/main",
        )
        .unwrap();
    }

    #[test]
    fn beta_release_validation_rejects_forged_control_repository() {
        let policy = beta_release_branch_policy();
        let request = beta_release_request(&policy);
        let metadata = json!({"default_branch": "custom", "private": false});
        for repository in ["fongap-labs/delta", "fongap-labs/other", ""] {
            assert_eq!(
                validate_release_build_request_source(
                    &policy,
                    &request,
                    &metadata,
                    repository,
                    "workflow_dispatch",
                    "refs/heads/main",
                )
                .unwrap_err()
                .code,
                75,
                "control repository {repository}"
            );
        }
    }

    #[test]
    fn beta_release_validation_requires_manual_workflow_dispatch() {
        let policy = beta_release_branch_policy();
        let request = beta_release_request(&policy);
        let metadata = json!({"default_branch": "custom", "private": false});
        for event in ["repository_dispatch", "push", ""] {
            assert_eq!(
                validate_release_build_request_source(
                    &policy,
                    &request,
                    &metadata,
                    "fongap-labs/action-worker",
                    event,
                    "refs/heads/main",
                )
                .unwrap_err()
                .code,
                75,
                "control event {event}"
            );
        }
    }

    #[test]
    fn beta_release_validation_rejects_untrusted_control_branch() {
        let policy = beta_release_branch_policy();
        let request = beta_release_request(&policy);
        let metadata = json!({"default_branch": "custom", "private": false});
        for git_ref in [
            "refs/heads/custom",
            "refs/heads/next",
            "refs/heads/feature",
            "refs/tags/main",
            "",
        ] {
            assert_eq!(
                validate_release_build_request_source(
                    &policy,
                    &request,
                    &metadata,
                    "fongap-labs/action-worker",
                    "workflow_dispatch",
                    git_ref,
                )
                .unwrap_err()
                .code,
                75,
                "control ref {git_ref}"
            );
        }
    }

    #[test]
    fn beta_release_validation_requires_known_source_visibility() {
        let policy = beta_release_branch_policy();
        let request = beta_release_request(&policy);
        for metadata in [
            json!({"default_branch": "custom"}),
            json!({"default_branch": "custom", "private": null}),
            json!({"default_branch": "custom", "private": "false"}),
        ] {
            assert_eq!(
                validate_release_build_request_source(
                    &policy,
                    &request,
                    &metadata,
                    "fongap-labs/action-worker",
                    "workflow_dispatch",
                    "refs/heads/main",
                )
                .unwrap_err()
                .code,
                75
            );
        }
    }

    #[test]
    fn beta_release_validation_still_requires_a_governed_source_default_branch() {
        let policy = beta_release_branch_policy();
        let request = beta_release_request(&policy);
        let metadata = json!({"default_branch": "feature", "private": false});
        assert_eq!(
            validate_release_build_request_source(
                &policy,
                &request,
                &metadata,
                "fongap-labs/action-worker",
                "workflow_dispatch",
                "refs/heads/main",
            )
            .unwrap_err()
            .code,
            75
        );
    }

    #[test]
    fn beta_release_validation_requires_trusted_control_branch_policy() {
        let mut policy = beta_release_branch_policy();
        policy["repositories"]
            .as_object_mut()
            .unwrap()
            .remove("fongap-labs/action-worker");
        let request = beta_release_request(&policy);
        let metadata = json!({"default_branch": "custom", "private": false});
        assert_eq!(
            validate_release_build_request_source(
                &policy,
                &request,
                &metadata,
                "fongap-labs/action-worker",
                "workflow_dispatch",
                "refs/heads/main",
            )
            .unwrap_err()
            .code,
            65
        );
    }

    #[test]
    fn stable_release_validation_keeps_automated_dispatch_supported() {
        let policy = beta_release_branch_policy();
        let request = parse_release_build_request(
            &json!({
                "schema_version": "1",
                "request_id": "dispatch:fongap-labs-delta:1:1",
                "source_repository": "fongap-labs/delta",
                "source_branch": "custom",
                "source_sha": "a".repeat(40),
                "requested_version": "0.1.0"
            }),
            &policy,
        )
        .unwrap();
        let metadata = json!({"default_branch": "custom", "private": false});
        validate_release_build_request_source(
            &policy,
            &request,
            &metadata,
            "fongap-labs/action-worker",
            "repository_dispatch",
            "refs/heads/main",
        )
        .unwrap();
    }
}
