use serde_json::{json, Value};
use std::fs;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use aw_engine::dispatch_payload_gate::{
    assert_task_execution_allowed, task_concurrency_group, validate_dispatch,
    validate_repository_capability,
};
/// Release lines come from the central policy, never from a fixed branch name.
fn delta_branches() -> (String, String) {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/rulesets.json");
    let value: Value =
        serde_json::from_str(&fs::read_to_string(path).expect("central policy")).expect("policy JSON");
    let policy = aw_engine::policy::parse_branch_policy(&value).expect("valid branch policy");
    let branches = policy.repository_branches("fongap-labs/delta");
    let stable = branches
        .iter()
        .find(|record| record.is_default())
        .expect("default line")
        .branch
        .clone();
    // Central policy permits one branch to carry both stable and beta channels.
    let beta = branches
        .iter()
        .find(|record| record.supports("beta") && record.branch != stable)
        .map(|record| record.branch.clone())
        .unwrap_or_else(|| stable.clone());
    (stable, beta)
}

#[test]
fn dispatch_payload_enforces_the_central_branch_policy() {
    let (stable, beta) = delta_branches();
    let raw = include_str!("../corpus/dispatch-payload.json")
        .replace("{{stable}}", &stable)
        .replace("{{beta}}", &beta);
    let corpus: Value = serde_json::from_str(&raw).expect("corpus must be valid JSON");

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
            assert_eq!(
                i64::from(error.exit_code),
                case["exitCode"].as_i64().unwrap()
            );
        }
    }

    let stable_group = task_concurrency_group("fongap-labs/delta", "delta", &stable)
        .expect("valid stable identity");
    assert_eq!(
        stable_group,
        task_concurrency_group("fongap-labs/DELTA", "delta", &stable)
            .expect("case-insensitive repository identity")
    );
    let beta_group =
        task_concurrency_group("fongap-labs/delta", "delta", &beta).expect("valid beta identity");
    // Central policy permits one branch to carry both stable and beta channels;
    // distinct concurrency groups are only required when a separate beta branch exists.
    if beta != stable {
        assert_ne!(stable_group, beta_group);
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
            assert_eq!(
                i64::from(error.exit_code),
                case["exitCode"].as_i64().unwrap()
            );
        }
    }
}

#[test]
fn task_dispatch_cli_reads_event_and_exports_validated_role_without_logging_payload() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let temporary = std::env::temp_dir().join(format!("aw-dispatch-cli-{}-{stamp}", std::process::id()));
    fs::create_dir_all(&temporary).expect("temporary directory");
    let event_path = temporary.join("event.json");
    let output_path = temporary.join("outputs");
    fs::write(
        &event_path,
        json!({
            "client_payload": {
                "schema_version": "1",
                "request_id": "private-request",
                "project": "private-project",
                "bootstrap_ref": "a".repeat(40),
                "repository": "fongap-labs/action-worker"
            }
        })
        .to_string(),
    )
    .expect("event fixture");
    let repository_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repository root");
    let authorization = json!({"fongap-labs/action-worker": ["task"]}).to_string();
    let result = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .arg("validate-dispatch-payload")
        .current_dir(repository_root)
        .env("GITHUB_EVENT_PATH", &event_path)
        .env("GITHUB_OUTPUT", &output_path)
        .env("AW_REPOSITORY_POLICY", authorization)
        .output()
        .expect("engine command must run");
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    assert!(result.stdout.is_empty(), "payload metadata must not be logged");
    let outputs = fs::read_to_string(&output_path).expect("GitHub outputs");
    assert!(outputs.contains(&format!(
        "target_branch={}",
        aw_engine::default_branch("fongap-labs/action-worker").expect("default branch")
    )));
    assert!(outputs.contains("target_channels=stable"));
    assert!(outputs.contains("task_group="));
    let _ = fs::remove_dir_all(temporary);
}

#[test]
fn retired_task_modes_are_enforced_by_the_rust_gate() {
    let modes: Value = serde_json::from_str(include_str!("../../policies/task-execution-modes.json"))
        .expect("task mode policy");
    assert!(assert_task_execution_allowed(&modes, "fongap-labs/internal-vault", "FongapCDN").is_err());
    assert!(assert_task_execution_allowed(&modes, "fongap-labs/internal-vault", "MarketBrief").is_ok());
    assert!(assert_task_execution_allowed(&modes, "fongap-labs/other", "FongapCDN").is_ok());
}

#[test]
fn pr_dispatch_cli_exports_ci_only_role_from_central_policy() {
    let repo = "fongap-labs/delta";
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("repository root");
    let policy: Value = serde_json::from_str(
        &fs::read_to_string(root.join("policies/rulesets.json")).expect("policy"),
    ).expect("policy JSON");
    let parsed = aw_engine::policy::parse_branch_policy(&policy).expect("valid policy");
    let branches = parsed.repository_branches(repo);
    let branch = branches.iter().find(|record| record.ci_only).expect("CI-only branch");
    let stable = branches.iter().find(|record| record.is_default()).expect("default branch");
    let output_path = std::env::temp_dir().join(format!("aw-ci-only-pr-{}-{}", std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()));
    for (record, flag) in [(branch, "true"), (stable, "false")] {
        fs::write(&output_path, "").expect("output file");
        let payload = json!({"schema_version":"1", "request_id":"ci-role-fixture", "repository":repo,
            "pr_number":1, "head_sha":"a".repeat(40), "target_branch":record.branch});
        let result = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .args(["validate-pr-payload", &payload.to_string(), "--central-ci"])
            .current_dir(root)
            .env("GITHUB_OUTPUT", &output_path)
            .env("AW_REPOSITORY_POLICY", json!({"fongap-labs/delta": ["pr"]}).to_string())
            .output().expect("engine command");
        assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
        let outputs = fs::read_to_string(&output_path).expect("outputs");
        assert!(outputs.lines().any(|line| line == format!("target_ci_only={flag}")));
    }
    fs::remove_file(output_path).expect("cleanup");
}
