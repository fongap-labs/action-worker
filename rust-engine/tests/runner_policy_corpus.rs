use serde_json::Value;

use aw_engine::runner_policy_gate::{parse_runner_policy, resolve_runner_profile};

#[test]
fn runner_policy_handles_valid_invalid_and_fallback_cases() {
    let raw = include_str!("../corpus/runner-policy.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");
    let policy = parse_runner_policy(&corpus["policy"]).expect("policy must parse");

    for case in corpus["resolves"].as_array().expect("resolves") {
        let name = case["name"].as_str().expect("name");
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{error}")
        } else {
            format!("ok:{}", case["ok"]["name"].as_str().expect("resolved name"))
        };
        let actual = match resolve_runner_profile(&policy, name) {
            Ok((resolved, _)) => format!("ok:{resolved}"),
            Err(error) => format!("error:{error}"),
        };
        assert_eq!(actual, expected, "resolve: {name}");
    }

    for case in corpus["invalid"].as_array().expect("invalid") {
        let label = case["label"].as_str().expect("label");
        let expected = case["error"].as_str().expect("error");
        let actual = parse_runner_policy(&case["value"])
            .expect_err("invalid policy must be rejected");
        assert_eq!(actual, expected, "invalid: {label}");
    }
}
