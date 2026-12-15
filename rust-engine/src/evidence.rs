//! CI Evidence document validation.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn validate_evidence(value: &Value) -> PolicyResult<()> {
    let nonempty = |key: &str| {
        value
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|text| !text.is_empty())
    };
    let valid = value.is_object()
        && nonempty("repository")
        && value
            .get("head_sha")
            .and_then(Value::as_str)
            .is_some_and(is_sha)
        && nonempty("workflow")
        && nonempty("gate_job")
        && value.get("run_id").is_some_and(Value::is_number)
        && value.get("jobs").is_some_and(Value::is_array);
    if !valid {
        return Err(PolicyError::new("::error::Invalid CI Evidence format.", 65));
    }
    if value.get("gate_conclusion").and_then(Value::as_str) != Some("success") {
        let gate_job = value.get("gate_job").and_then(Value::as_str).unwrap_or("");
        let run_id = value
            .get("run_id")
            .map(ToString::to_string)
            .unwrap_or_default();
        let conclusion = value
            .get("gate_conclusion")
            .and_then(Value::as_str)
            .unwrap_or("missing");
        return Err(PolicyError::new(
            format!(
                "::error::Repository CI lacks a successful {gate_job}: run={run_id} conclusion={conclusion}"
            ),
            1,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SHA: &str = "0123456789abcdef0123456789abcdef01234567";

    fn evidence() -> Value {
        json!({
            "repository": "fongap/example",
            "head_sha": SHA,
            "workflow": "ci.yml",
            "gate_job": "ci-evidence",
            "run_id": 12,
            "gate_conclusion": "success",
            "jobs": []
        })
    }

    #[test]
    fn complete_successful_evidence_is_accepted() {
        assert!(validate_evidence(&evidence()).is_ok());
    }

    #[test]
    fn failed_or_incomplete_evidence_is_rejected() {
        let mut failed = evidence();
        failed["gate_conclusion"] = json!("failure");
        assert_eq!(validate_evidence(&failed).unwrap_err().code, 1);
        let mut missing = evidence();
        missing["gate_conclusion"] = Value::Null;
        assert!(validate_evidence(&missing)
            .unwrap_err()
            .message
            .contains("conclusion=missing"));
        for invalid in [
            json!({}),
            json!({"repository": "", "head_sha": SHA, "workflow": "a", "gate_job": "b", "run_id": 1, "jobs": []}),
            json!({"repository": "a/b", "head_sha": "main", "workflow": "a", "gate_job": "b", "run_id": 1, "jobs": []}),
            json!({"repository": "a/b", "head_sha": SHA, "workflow": "a", "gate_job": "b", "run_id": "1", "jobs": []}),
            json!({"repository": "a/b", "head_sha": SHA, "workflow": "a", "gate_job": "b", "run_id": 1, "jobs": {}}),
        ] {
            assert_eq!(validate_evidence(&invalid).unwrap_err().code, 65);
        }
    }
}
