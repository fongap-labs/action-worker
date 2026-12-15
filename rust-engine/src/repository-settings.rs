//! Repository settings payloads.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

/// GitHub Free organizations may reject native auto-merge on private
/// repositories. The separately attested squash-merge path still provides
/// CI-green automatic merging without relaxing any status gate.
pub fn setting_matches_platform(
    key: &str,
    expected: &Value,
    actual: &Value,
    is_private_repository: bool,
) -> bool {
    actual == expected
        || (is_private_repository
            && key == "allow_auto_merge"
            && expected == &Value::Bool(true)
            && actual == &Value::Bool(false))
}

pub fn settings_payload(
    value: &Value,
    should_preserve_managed_dev: bool,
) -> PolicyResult<Value> {
    let object = value.as_object().ok_or_else(|| {
        PolicyError::new("repository policy must be a JSON object", 2)
    })?;
    let mut payload = object.clone();
    payload.remove("schema_version");
    if should_preserve_managed_dev {
        payload.insert("delete_branch_on_merge".to_string(), Value::Bool(false));
    }
    Ok(Value::Object(payload))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn auto_merge_is_tolerated_only_for_private_repositories() {
        assert!(setting_matches_platform(
            "allow_auto_merge",
            &json!(true),
            &json!(true),
            false
        ));
        assert!(setting_matches_platform(
            "allow_auto_merge",
            &json!(true),
            &json!(false),
            true
        ));
        assert!(!setting_matches_platform(
            "allow_auto_merge",
            &json!(true),
            &json!(false),
            false
        ));
        assert!(!setting_matches_platform(
            "has_issues",
            &json!(true),
            &json!(false),
            true
        ));
    }

    #[test]
    fn payloads_drop_schema_metadata_and_can_preserve_dev() {
        assert_eq!(
            settings_payload(&json!({"schema_version": 1, "has_issues": true}), false).unwrap(),
            json!({"has_issues": true})
        );
        assert_eq!(
            settings_payload(
                &json!({"schema_version": 1, "delete_branch_on_merge": true}),
                true
            )
            .unwrap(),
            json!({"delete_branch_on_merge": false})
        );
        assert!(settings_payload(&json!([]), false).is_err());
    }
}
