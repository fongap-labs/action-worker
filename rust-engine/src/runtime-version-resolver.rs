use serde_json::Value;

pub fn resolve_runtime_versions(
    policy: &Value,
    package_manager: Option<&str>,
    platform: &str,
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
    let python_key = match platform {
        "linux" => "tool:python-linux",
        "windows" | "macos" => "tool:python",
        _ => return Err("Central runtime catalog contains an invalid platform.".to_string()),
    };
    let python = version(python_key)?;
    let pnpm = version("tool:pnpm")?;
    let rust = version("tool:rust")?;
    let actionlint = version("tool:actionlint")?;
    let wrangler = version("tool:wrangler")?;
    let exact = |value: &str| {
        value.split('.').count() == 3
            && value
                .split('.')
                .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
    };
    if !exact(&node)
        || !exact(&python)
        || !exact(&pnpm)
        || !exact(&rust)
        || !exact(&actionlint)
        || !exact(&wrangler)
    {
        return Err("Central runtime catalog contains an invalid version.".to_string());
    }
    Ok(serde_json::json!({
        "node": node,
        "python": python,
        "pnpm": pnpm,
        "rust": rust,
        "actionlint": actionlint,
        "wrangler": wrangler,
        "requires_pnpm": package_manager.unwrap_or("").starts_with("pnpm@"),
    }))
}
