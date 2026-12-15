//! Business repository preflight checks.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const PREFLIGHT_TOOLS: [&str; 6] = ["npm", "pnpm", "node", "python", "python3", "cargo"];
pub const MAX_BUSINESS_CHECKS: usize = 12;
pub const MAX_CHECK_ARGS: usize = 20;
pub const MAX_ARG_LENGTH: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreflightCheck {
    pub id: String,
    pub command: String,
    pub args: Vec<String>,
    pub mode: String,
}

fn invalid(message: &str) -> PolicyError {
    PolicyError::new(message, 65)
}

pub fn parse_business_checks(value: Option<&Value>) -> PolicyResult<Vec<PreflightCheck>> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let object = value
        .as_object()
        .filter(|object| {
            let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
            keys.sort_unstable();
            keys == ["checks", "schema_version"]
        })
        .filter(|object| object.get("schema_version").and_then(Value::as_i64) == Some(1))
        .filter(|object| {
            object
                .get("checks")
                .and_then(Value::as_array)
                .is_some_and(|checks| checks.len() <= MAX_BUSINESS_CHECKS)
        })
        .ok_or_else(|| invalid("Business preflight config is invalid."))?;
    let mut ids = std::collections::BTreeSet::new();
    let mut checks = Vec::new();
    for entry in object
        .get("checks")
        .and_then(Value::as_array)
        .unwrap_or(&Vec::new())
    {
        let entry_object = entry.as_object();
        let id = entry.get("id").and_then(Value::as_str).unwrap_or("");
        let command = entry.get("command").and_then(Value::as_str).unwrap_or("");
        let mode = entry.get("mode").and_then(Value::as_str).unwrap_or("");
        let args = entry.get("args").and_then(Value::as_array);
        let exact_keys = entry_object.is_some_and(|object| {
            let mut keys: Vec<&str> = object.keys().map(String::as_str).collect();
            keys.sort_unstable();
            keys == ["args", "command", "id", "mode"]
        });
        let id_pattern = regex::Regex::new(r"^[a-z][a-z0-9-]{0,63}$").expect("check id");
        let args_valid = args.is_some_and(|items| {
            items.len() <= MAX_CHECK_ARGS
                && items.iter().all(|arg| {
                    arg.as_str().is_some_and(|arg| {
                        !arg.is_empty()
                            && arg.len() <= MAX_ARG_LENGTH
                            && !arg.contains(['\r', '\n', '\0'])
                    })
                })
        });
        if !exact_keys
            || !id_pattern.is_match(id)
            || !ids.insert(id.to_string())
            || !PREFLIGHT_TOOLS.contains(&command)
            || !matches!(mode, "quick" | "full")
            || !args_valid
        {
            return Err(invalid("Business preflight check is invalid or duplicated."));
        }
        checks.push(PreflightCheck {
            id: id.to_string(),
            command: command.to_string(),
            args: args
                .unwrap_or(&Vec::new())
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect(),
            mode: mode.to_string(),
        });
    }
    Ok(checks)
}

pub fn execute_business_checks(
    project_root: &str,
    checks: &[PreflightCheck],
    mode: &str,
) -> PolicyResult<()> {
    for check in checks {
        if mode == "quick" && check.mode != "quick" {
            continue;
        }
        let command = if cfg!(windows) && matches!(check.command.as_str(), "npm" | "pnpm") {
            format!("{}.cmd", check.command)
        } else {
            check.command.clone()
        };
        println!("[preflight] {}: {command} {}", check.id, check.args.join(" "));
        let status = std::process::Command::new(&command)
            .args(&check.args)
            .current_dir(project_root)
            .status();
        match status {
            Ok(status) if status.success() => {}
            Ok(status) => {
                return Err(PolicyError::new(
                    format!("Business preflight failed: {}", check.id),
                    status.code().map(|code| code as u8).unwrap_or(66),
                ))
            }
            Err(_) => {
                return Err(PolicyError::new(
                    format!("Business preflight failed: {}", check.id),
                    66,
                ))
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn check(id: &str, command: &str, mode: &str) -> Value {
        json!({"id": id, "command": command, "mode": mode, "args": ["run", "test"]})
    }

    #[test]
    fn business_checks_are_bounded_and_allowlisted() {
        let config = json!({"schema_version": 1, "checks": [check("unit", "npm", "quick"), check("types", "cargo", "full")]});
        let checks = parse_business_checks(Some(&config)).unwrap();
        assert_eq!(checks.len(), 2);
        assert_eq!(checks[0].command, "npm");
        assert!(parse_business_checks(None).unwrap().is_empty());
        for invalid in [
            json!({"schema_version": 2, "checks": []}),
            json!({"schema_version": 1, "checks": [], "extra": true}),
            json!({"schema_version": 1, "checks": [check("Unit", "npm", "quick")]}),
            json!({"schema_version": 1, "checks": [check("unit", "bash", "quick")]}),
            json!({"schema_version": 1, "checks": [check("unit", "npm", "slow")]}),
            json!({"schema_version": 1, "checks": [check("unit", "npm", "quick"), check("unit", "npm", "quick")]}),
            json!({"schema_version": 1, "checks": [{"id": "unit", "command": "npm", "mode": "quick", "args": ["line\nbreak"]}]}),
            json!({"schema_version": 1, "checks": [{"id": "unit", "command": "npm", "mode": "quick", "args": [""]}]}),
        ] {
            assert!(parse_business_checks(Some(&invalid)).is_err(), "{invalid}");
        }
    }
}
