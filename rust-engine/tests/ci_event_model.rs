use aw_engine::ci_event_normalizer::normalize_ci_event;
use serde_json::{json, Value};

fn contract() -> Value {
    json!({
        "status_contexts": { "merge_validation": "validate-merge" },
        "dev_status_contexts": { "merge_validation": "validate-merge-dev" },
        "next_status_contexts": { "merge_validation": "validate-merge-next" }
    })
}

fn repository() -> &'static str {
    "fongap-labs/plugins"
}

fn base() -> String {
    "a".repeat(40)
}

fn head() -> String {
    "b".repeat(40)
}

fn pull_request(branch: &str) -> Value {
    json!({
        "repository": { "full_name": repository() },
        "pull_request": {
            "base": { "ref": branch, "sha": base(), "repo": { "full_name": repository() } },
            "head": { "sha": head() }
        }
    })
}

#[test]
fn pull_requests_use_the_branch_gate_context() {
    for (branch, context) in [
        ("main", "validate-merge"),
        ("dev", "validate-merge-dev"),
        ("next", "validate-merge-next"),
    ] {
        let event = normalize_ci_event(
            "pull_request",
            &pull_request(branch),
            repository(),
            "refs/pull/7/merge",
            "c".repeat(40).as_str(),
            "d".repeat(40).as_str(),
            &contract(),
        )
        .expect("valid pull request");
        assert_eq!(event["target_branch"], branch);
        assert_eq!(event["check_context"], context);
        assert_eq!(event["event_type"], "pull_request");
    }
}

#[test]
fn invalid_events_are_rejected() {
    let policy = "d".repeat(40);
    let run = "c".repeat(40);
    let invalid = normalize_ci_event(
        "pull_request",
        &json!({ "repository": { "full_name": repository() } }),
        repository(),
        "refs/pull/7/merge",
        &run,
        &policy,
        &contract(),
    );
    assert!(invalid.is_err());
    let wrong_repo = normalize_ci_event(
        "pull_request",
        &pull_request("main"),
        "other/repository",
        "refs/pull/7/merge",
        &run,
        &policy,
        &contract(),
    );
    assert!(wrong_repo.is_err());
}
