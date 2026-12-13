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
