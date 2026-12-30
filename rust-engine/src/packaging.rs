//! Packaging target validation and central name derivation.
//!
//! The target must be one of the combinations declared by the versioned
//! release-build contract; names are derived deterministically from it.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

const ALLOWED: [&str; 8] = [
    "type",
    "platform",
    "arch",
    "format",
    "product",
    "signature_required",
    "versioned_archive",
    "archive_name",
];

fn invalid() -> PolicyError {
    PolicyError::new("The packaging target is invalid.", 65)
}

fn is_product(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_alphabetic()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

fn includes(rule: &Value, key: &str, value: &str) -> bool {
    rule.get(key)
        .and_then(|field| field.get("enum"))
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(value)))
}

fn equals(rule: &Value, key: &str, value: &str) -> bool {
    rule.get(key)
        .and_then(|field| field.get("const"))
        .and_then(Value::as_str)
        == Some(value)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackagingTarget {
    pub kind: String,
    pub platform: String,
    pub arch: String,
    pub format: String,
    pub product: Option<String>,
    pub signature_required: bool,
}

pub fn parse_packaging_target(target: &Value, contract: &Value) -> PolicyResult<PackagingTarget> {
    let entry = target.as_object().ok_or_else(invalid)?;
    if entry.keys().any(|key| !ALLOWED.contains(&key.as_str())) {
        return Err(invalid());
    }
    if entry
        .get("product")
        .is_some_and(|product| !product.as_str().is_some_and(is_product))
        || entry
            .get("signature_required")
            .is_some_and(|signature| !signature.is_boolean())
        || entry
            .get("versioned_archive")
            .is_some_and(|value| !value.is_boolean())
        || entry.get("archive_name").is_some_and(|value| {
            entry.get("versioned_archive").and_then(Value::as_bool) != Some(true)
                || !value
                    .as_str()
                    .is_some_and(|name| crate::release::is_asset_name(name, false))
        })
    {
        return Err(invalid());
    }
    let text = |key: &str| entry.get(key).and_then(Value::as_str).unwrap_or("");
    let (kind, platform, arch, format) = (text("type"), text("platform"), text("arch"), text("format"));
    if kind.is_empty() || platform.is_empty() || arch.is_empty() || format.is_empty() {
        return Err(invalid());
    }
    let combinations = contract
        .pointer("/properties/builds/items/properties/packaging/oneOf")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let matched = combinations.iter().any(|combination| {
        combination.get("properties").is_some_and(|rule| {
            equals(rule, "type", kind)
                && equals(rule, "platform", platform)
                && includes(rule, "arch", arch)
                && includes(rule, "format", format)
        })
    });
    if !matched {
        return Err(PolicyError::new("Packaging target combination is invalid.", 65));
    }
    let product = entry.get("product").and_then(Value::as_str);
    if kind == "portable" && product.is_none() {
        return Err(PolicyError::new("Portable packaging requires a product name.", 65));
    }
    if entry.get("versioned_archive").and_then(Value::as_bool) == Some(true) && kind != "portable" {
        return Err(invalid());
    }
    let supports_signature = ["exe", "dmg", "apk", "aab", "ipa"].contains(&format)
        || (kind == "portable" && ["windows", "macos"].contains(&platform));
    let signature_required = entry.get("signature_required").and_then(Value::as_bool) == Some(true);
    if signature_required && !supports_signature {
        return Err(PolicyError::new(
            "The declared packaging format does not support required signing.",
            65,
        ));
    }
    Ok(PackagingTarget {
        kind: kind.to_string(),
        platform: platform.to_string(),
        arch: arch.to_string(),
        format: format.to_string(),
        product: product.map(str::to_string),
        signature_required,
    })
}

pub fn resolve_packaging_names(
    target: &Value,
    contract: &Value,
) -> PolicyResult<Vec<(String, String)>> {
    let parsed = parse_packaging_target(target, contract)?;
    let kind = parsed.kind.as_str();
    let platform = parsed.platform.as_str();
    let arch = parsed.arch.as_str();
    let format = parsed.format.as_str();
    let product = parsed.product.as_deref().unwrap_or("");
    if product.is_empty() {
        return Err(PolicyError::new(
            "A product name is required to derive packaging names.",
            65,
        ));
    }
    let platform_name = if platform == "windows" { "win" } else { platform };
    let command = product.to_lowercase();
    let executable = if platform == "windows" {
        format!("{command}.exe")
    } else {
        command.clone()
    };
    let launcher = match platform {
        "macos" => format!("{product}.app"),
        "windows" => format!("{product}.exe"),
        _ => product.to_string(),
    };
    let suffix = match kind {
        "installer" => "-setup",
        "cli" => "-cli",
        _ => "",
    };
    let stem = format!("{product}{suffix}-{platform_name}-{arch}");
    let cli = if platform == "windows" {
        format!("{command}.cmd")
    } else {
        command.clone()
    };
    Ok(vec![
        ("productRoot".to_string(), product.to_string()),
        ("executable".to_string(), executable),
        ("launcher".to_string(), launcher),
        ("command".to_string(), command),
        ("cli".to_string(), cli),
        (
            "archive".to_string(),
            target
                .get("archive_name")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("{stem}.{format}")),
        ),
    ])
}

pub fn assert_packaging_runner(target: &PackagingTarget, labels: &[String]) -> PolicyResult<()> {
    let mut systems = BTreeSet::new();
    for label in labels {
        let name = label.to_lowercase();
        if name.starts_with("windows") && (name.len() == 7 || name.as_bytes()[7] == b'-') {
            systems.insert("windows");
        } else if name.starts_with("ubuntu-")
            || (name.starts_with("linux") && (name.len() == 5 || name.as_bytes()[5] == b'-'))
        {
            systems.insert("linux");
        } else if name.starts_with("macos") && (name.len() == 5 || name.as_bytes()[5] == b'-') {
            systems.insert("macos");
        }
    }
    let required = if target.platform == "ios" {
        "macos"
    } else {
        target.platform.as_str()
    };
    if systems.len() != 1 || (required != "any" && required != "android" && !systems.contains(required)) {
        return Err(PolicyError::new(
            "The resolved runner operating system does not match the packaging target.",
            65,
        ));
    }
    Ok(())
}

pub fn verify_release_output(
    directory: &str,
    target: &Value,
    assets: &Value,
    build_id: &str,
    report_path: &str,
    contract: &Value,
) -> PolicyResult<()> {
    let names = resolve_packaging_names(target, contract)?;
    let root = std::path::absolute(directory).map_err(|_| {
        PolicyError::new("Release packaging output declaration is invalid.", 65)
    })?;
    let asset = assets
        .as_array()
        .filter(|items| items.len() == 1)
        .and_then(|items| items[0].as_str())
        .filter(|name| {
            let bytes = name.as_bytes();
            !bytes.is_empty()
                && bytes[0].is_ascii_alphanumeric()
                && bytes.iter().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')
                })
        });
    let valid_build = !build_id.is_empty()
        && build_id.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        });
    let Some(name) = asset.filter(|_| valid_build) else {
        return Err(PolicyError::new(
            "Release packaging output declaration is invalid.",
            65,
        ));
    };
    if target.get("product").is_some_and(Value::is_string) {
        let archive = names
            .iter()
            .find(|(key, _)| key == "archive")
            .map(|(_, value)| value.as_str())
            .unwrap_or("");
        if archive != name {
            return Err(PolicyError::new(
                "Release asset name does not match central packaging rules.",
                65,
            ));
        }
    }
    let path = root.join(name);
    let relative = path
        .strip_prefix(&root)
        .map_err(|_| {
            PolicyError::new(
                "Release packaging asset must stay within its output directory.",
                65,
            )
        })?;
    if relative.as_os_str().is_empty() {
        return Err(PolicyError::new(
            "Release packaging asset must stay within its output directory.",
            65,
        ));
    }
    let metadata = std::fs::symlink_metadata(&path).map_err(|error| {
        PolicyError::new(format!("Release packaging asset is unavailable: {error}"), 1)
    })?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(PolicyError::new(
            "Release packaging asset must be a regular file.",
            66,
        ));
    }
    let names_value = Value::Object(
        names
            .iter()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect(),
    );
    let result = crate::asset_verify::verify_asset(target, &names_value, &path, "native", contract)
        .map_err(|error| PolicyError::new(format!("::error::{error}"), 66))?;
    if path.file_name().and_then(|name| name.to_str()) != Some(name) {
        return Err(PolicyError::new(
            "Release packaging asset path is invalid.",
            65,
        ));
    }
    let digest = crate::asset_verify::sha256_file(&path)
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    let report = serde_json::json!({
        "schema_version": 1,
        "build_id": build_id,
        "target": target,
        "asset_name": name,
        "sha256": digest,
        "status": "verified",
        "mode": "native",
        "signature": result.get("signature").cloned().unwrap_or(Value::Null)
    });
    let rendered = format!(
        "{}\n",
        serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
    );
    if let Some(parent) = std::path::Path::new(report_path).parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            PolicyError::new(format!("Release verification report is unavailable: {error}"), 1)
        })?;
    }
    std::fs::write(report_path, rendered).map_err(|error| {
        PolicyError::new(format!("Release verification report is unavailable: {error}"), 1)
    })
}

pub fn packaging_name_environment(
    target: &Value,
    contract: &Value,
) -> PolicyResult<String> {
    Ok(resolve_packaging_names(target, contract)?
        .into_iter()
        .map(|(key, value)| format!("AW_PACKAGE_{}={value}", key.to_uppercase()))
        .collect::<Vec<String>>()
        .join("\n"))
}

fn normalize_sbom(value: &Value, home: &str, is_actions: bool) -> Value {
    match value {
        Value::String(text) => {
            if is_actions && !home.is_empty() {
                Value::String(text.replace(home, "/build-runner"))
            } else {
                value.clone()
            }
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| normalize_sbom(item, home, is_actions))
                .collect(),
        ),
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, item)| (key.clone(), normalize_sbom(item, home, is_actions)))
                .collect(),
        ),
        other => other.clone(),
    }
}

pub fn normalize_release_sbom(path: &str) -> PolicyResult<()> {
    let raw = std::fs::read_to_string(path)
        .map_err(|_| PolicyError::new("CycloneDX SBOM is unreadable.", 65))?;
    let document: Value = serde_json::from_str(&raw)
        .map_err(|_| PolicyError::new("CycloneDX SBOM is invalid JSON.", 65))?;
    if document.get("bomFormat").and_then(Value::as_str) != Some("CycloneDX")
        || !document.get("specVersion").is_some_and(Value::is_string)
    {
        return Err(PolicyError::new("invalid CycloneDX SBOM", 65));
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let is_actions = std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true");
    let normalized = normalize_sbom(&document, &home, is_actions);
    let output = serde_json::to_string(&normalized)
        .map_err(|_| PolicyError::new("CycloneDX SBOM is invalid JSON.", 65))?;
    std::fs::write(path, format!("{output}\n"))
        .map_err(|_| PolicyError::new("CycloneDX SBOM is not writable.", 65))?;
    println!("Normalized generated CycloneDX SBOM runner-home paths.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn contract() -> Value {
        json!({"properties": {"builds": {"items": {"properties": {"packaging": {
            "oneOf": [
                {"properties": {"type": {"const": "portable"}, "platform": {"const": "windows"}, "arch": {"enum": ["x64"]}, "format": {"enum": ["zip"]}}},
                {"properties": {"type": {"const": "cli"}, "platform": {"const": "linux"}, "arch": {"enum": ["x64"]}, "format": {"enum": ["tar.gz"]}}}
            ]
        }}}}}})
    }

    #[test]
    fn names_are_derived_from_a_contract_combination() {
        let names = resolve_packaging_names(
            &json!({"type": "portable", "platform": "windows", "arch": "x64", "format": "zip", "product": "Delta"}),
            &contract(),
        )
        .unwrap();
        assert_eq!(
            names,
            [
                ("productRoot".to_string(), "Delta".to_string()),
                ("executable".to_string(), "delta.exe".to_string()),
                ("launcher".to_string(), "Delta.exe".to_string()),
                ("command".to_string(), "delta".to_string()),
                ("cli".to_string(), "delta.cmd".to_string()),
                ("archive".to_string(), "Delta-win-x64.zip".to_string()),
            ]
        );
        assert!(packaging_name_environment(
            &json!({"type": "cli", "platform": "linux", "arch": "x64", "format": "tar.gz", "product": "Delta"}),
            &contract()
        )
        .unwrap()
        .contains("AW_PACKAGE_ARCHIVE=Delta-cli-linux-x64.tar.gz"));
    }

    #[test]
    fn packaging_targets_must_match_the_runner_os() {
        let target = PackagingTarget {
            kind: "portable".to_string(),
            platform: "windows".to_string(),
            arch: "x64".to_string(),
            format: "zip".to_string(),
            product: Some("Sample".to_string()),
            signature_required: false,
        };
        assert!(assert_packaging_runner(&target, &["windows-2025".to_string()]).is_ok());
        assert!(assert_packaging_runner(&target, &["ubuntu-24.04".to_string()]).is_err());
        assert!(assert_packaging_runner(
            &target,
            &["windows-2025".to_string(), "ubuntu-24.04".to_string()]
        )
        .is_err());
        let ios = PackagingTarget {
            platform: "ios".to_string(),
            ..target
        };
        assert!(assert_packaging_runner(&ios, &["macos-15".to_string()]).is_ok());
    }

    #[test]
    fn sbom_runner_home_paths_are_normalized_only_in_actions() {
        let document = json!({
            "bomFormat": "CycloneDX",
            "specVersion": "1.5",
            "components": ["/tmp/runner/work/a", {"path": "/tmp/runner/.cargo"}, 7]
        });
        let normalized = normalize_sbom(&document, "/tmp/runner", true);
        assert_eq!(normalized["components"][0], "/build-runner/work/a");
        assert_eq!(normalized["components"][1]["path"], "/build-runner/.cargo");
        assert_eq!(normalized["components"][2], 7);
        assert_eq!(normalize_sbom(&document, "/tmp/runner", false), document);
        assert_eq!(normalize_sbom(&document, "", true), document);
    }

    #[test]
    fn unsupported_combinations_and_fields_fail_closed() {
        for target in [
            json!({"type": "portable", "platform": "linux", "arch": "x64", "format": "zip", "product": "Delta"}),
            json!({"type": "portable", "platform": "windows", "arch": "arm64", "format": "zip", "product": "Delta"}),
            json!({"type": "portable", "platform": "windows", "arch": "x64", "format": "zip"}),
            json!({"type": "portable", "platform": "windows", "arch": "x64", "format": "zip", "product": "Delta", "extra": true}),
            json!({"type": "portable", "platform": "windows", "arch": "x64", "format": "zip", "product": "1bad"}),
            json!({"type": "cli", "platform": "linux", "arch": "x64", "format": "tar.gz", "product": "Delta", "signature_required": true}),
            json!([]),
        ] {
            assert!(resolve_packaging_names(&target, &contract()).is_err(), "{target}");
        }
    }
}
