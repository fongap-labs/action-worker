//! Runtime reconciliation of injected Repository Variables.
//!
//! The snapshot describes what the workflow injected. The environment must
//! contain exactly those values; a mismatch is a runtime collision, never a
//! silent override.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub fn value_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Object(_) | Value::Array(_) => value.to_string(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
    }
}

pub fn is_reserved(name: &str) -> bool {
    name.starts_with("GITHUB_")
        || name.starts_with("RUNNER_")
        || name.starts_with("ACTIONS_")
        || name == "NODE_OPTIONS"
}

pub fn validate_snapshot(
    snapshot: &Value,
    environment: &BTreeMap<String, String>,
) -> PolicyResult<()> {
    let object = snapshot
        .as_object()
        .ok_or_else(|| PolicyError::new("::error::Repository Variables snapshot is invalid.", 1))?;
    for name in object.keys() {
        if is_reserved(name) {
            continue;
        }
        let Some(actual) = environment.get(name) else {
            return Err(PolicyError::new(
                format!("::error::Repository Variable missing from runtime environment: {name}"),
                1,
            ));
        };
        if *actual != value_text(&object[name]) {
            return Err(PolicyError::new(
                format!("::error::Repository Variable runtime collision: {name}"),
                1,
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn environment(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
        entries
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    #[test]
    fn matching_runtime_values_pass_and_reserved_names_are_ignored() {
        let snapshot = json!({"ALPHA": "one", "EMPTY": "", "MULTI": "a\nb", "GITHUB_TOKEN": "ignored"});
        assert!(validate_snapshot(
            &snapshot,
            &environment(&[("ALPHA", "one"), ("EMPTY", ""), ("MULTI", "a\nb")])
        )
        .is_ok());
    }

    #[test]
    fn missing_or_colliding_values_fail_closed() {
        let snapshot = json!({"ALPHA": "one"});
        assert!(validate_snapshot(&snapshot, &environment(&[]))
            .unwrap_err()
            .message
            .contains("missing from runtime environment"));
        assert!(validate_snapshot(&snapshot, &environment(&[("ALPHA", "two")]))
            .unwrap_err()
            .message
            .contains("runtime collision"));
        assert!(validate_snapshot(&json!(["not", "an", "object"]), &environment(&[])).is_err());
    }

    #[test]
    fn structured_values_use_compact_json() {
        assert_eq!(value_text(&json!({"a": 1})), "{\"a\":1}");
        assert_eq!(value_text(&json!([1, 2])), "[1,2]");
        assert_eq!(value_text(&json!(true)), "true");
        assert_eq!(value_text(&Value::Null), "");
    }
}
