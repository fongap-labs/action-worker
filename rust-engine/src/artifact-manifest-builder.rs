use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn field(source: &str, key: &str) -> String {
    for line in source.lines() {
        if let Some((name, value)) = line.split_once('=') {
            if name.trim() == key {
                return value.trim().trim_matches('"').to_string();
            }
        }
    }
    String::new()
}

pub fn verify_artifact(binary: &[u8], manifest: &Value, expected_name: &str) -> Result<(), String> {
    let name = manifest
        .get("name")
        .and_then(Value::as_str)
        .ok_or("Artifact manifest is missing its name.")?;
    if name != expected_name {
        return Err("Artifact name does not match the trusted engine.".to_string());
    }
    let bytes = manifest
        .get("bytes")
        .and_then(Value::as_u64)
        .ok_or("Artifact manifest is missing its byte count.")?;
    if bytes != binary.len() as u64 {
        return Err("Artifact byte count does not match the binary.".to_string());
    }
    let expected = manifest
        .get("sha256")
        .and_then(Value::as_str)
        .ok_or("Artifact manifest is missing its digest.")?;
    if expected.len() != 64 || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Artifact digest is malformed.".to_string());
    }
    let digest = Sha256::digest(binary)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    if digest != expected {
        return Err("Artifact digest does not match the binary.".to_string());
    }
    Ok(())
}

pub fn artifact_manifest(
    cargo_toml: &str,
    binary: &str,
    target: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    let name = field(cargo_toml, "name");
    let version = field(cargo_toml, "version");
    let is_version = version.split('.').count() == 3
        && version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    if name.is_empty() || !is_version || bytes.is_empty() {
        return Err("Rust engine artifact identity is invalid.".to_string());
    }
    let digest = Sha256::digest(bytes);
    let sha256 = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    Ok(json!({
        "schema_version": 1,
        "name": name,
        "version": version,
        "target": target,
        "binary": binary,
        "sha256": sha256,
        "bytes": bytes.len(),
    }))
}
