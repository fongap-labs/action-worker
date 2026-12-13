use serde_json::Value;

pub fn resolve_runtime_versions(
    policy: &Value,
    package_manager: Option<&str>,
) -> Result<Value, String> {
    let catalog = policy
        .get("catalog")
        .and_then(Value::as_object)
        .ok_or("Central runtime catalog is invalid.")?;
    if policy.get("schema_version").and_then(Value::as_i64) != Some(1) {
        return Err("Central runtime catalog is invalid.".to_string());
    }
    let version = |key: &str| -> Result<String, String> {
        let entry = catalog
            .get(key)
            .and_then(Value::as_object)
            .ok_or("Required runtime baseline is missing.")?;
        if entry.get("class").and_then(Value::as_str) != Some("toolchain") {
            return Err("Required runtime baseline is missing.".to_string());
        }
        entry
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or("Required runtime baseline is missing.".to_string())
    };
    let node = version("tool:node")?;
    let python = version("tool:python")?;
    let pnpm = version("tool:pnpm")?;
    let exact = |value: &str| {
        value.split('.').count() == 3
            && value
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    };
    let python_ok = python.split('.').count() >= 2
        && python.split('.').count() <= 3
        && python
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    if !exact(&node) || !python_ok || !exact(&pnpm) {
        return Err("Central runtime catalog contains an invalid version.".to_string());
    }
    Ok(serde_json::json!({
        "node": node,
        "python": python,
        "pnpm": pnpm,
        "requires_pnpm": package_manager.unwrap_or("").starts_with("pnpm@"),
    }))
}
