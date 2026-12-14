use serde_json::Value;

use aw_engine::dispatch_payload_gate::{
    assert_task_execution_allowed, task_concurrency_group, validate_dispatch,
    validate_repository_capability,
};

#[test]
fn dispatch_payload_matches_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/dispatch-payload.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");

    for case in corpus["dispatch"].as_array().expect("dispatch") {
        let input = &case["input"];
        let actual = validate_dispatch(input);
        if case["ok"].as_bool() == Some(true) {
            let result = actual.expect("expected success");
            let expected = &case["result"];
            assert_eq!(result.agent_domain, expected["agent_domain"].as_str().unwrap());
            assert_eq!(result.operation, expected["operation"].as_str().unwrap());
            assert_eq!(result.target_branch, expected["target_branch"].as_str().unwrap());
        } else {
            let error = actual.expect_err("expected failure");
            assert_eq!(error.message, case["message"].as_str().unwrap());
            assert_eq!(
                i64::from(error.exit_code),
                case["exitCode"].as_i64().unwrap()
            );
        }
    }

    for case in corpus["concurrency"].as_array().expect("concurrency") {
        let actual = task_concurrency_group(
            case["repository"].as_str().unwrap(),
            case["project"].as_str().unwrap(),
            case["branch"].as_str().unwrap(),
        )
        .expect("valid identity");
        assert_eq!(actual, case["result"].as_str().unwrap());
    }

    for case in corpus["modes"].as_array().expect("modes") {
        let actual = assert_task_execution_allowed(
            &case["policy"],
            case["repository"].as_str().unwrap(),
            case["project"].as_str().unwrap(),
        );
        if case["ok"].as_bool() == Some(true) {
            actual.expect("expected success");
        } else {
            let error = actual.expect_err("expected failure");
            assert_eq!(error.message, case["message"].as_str().unwrap());
            assert_eq!(
                i64::from(error.exit_code),
                case["exitCode"].as_i64().unwrap()
            );
        }
    }

    for case in corpus["capabilities"].as_array().expect("capabilities") {
        let actual = validate_repository_capability(
            case["repository"].as_str().unwrap(),
            &case["policy"],
            case["capability"].as_str().unwrap(),
        );
        if case["ok"].as_bool() == Some(true) {
            actual.expect("expected success");
        } else {
            let error = actual.expect_err("expected failure");
            assert_eq!(error.message, case["message"].as_str().unwrap());
            assert_eq!(
                i64::from(error.exit_code),
                case["exitCode"].as_i64().unwrap()
            );
        }
    }
}
