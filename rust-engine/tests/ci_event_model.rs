use aw_engine::ci_event_normalizer::normalize_ci_event;
use serde_json::{json, Value};

fn contract() -> Value {
    serde_json::from_str(include_str!("../../policies/gate-contract.json")).expect("gate policy")
}

fn branch_contexts() -> Vec<(String, String)> {
    let rulesets: Value = serde_json::from_str(include_str!("../../policies/rulesets.json"))
        .expect("branch policy");
    let policy = aw_engine::policy::parse_branch_policy(&rulesets).expect("valid branch policy");
    let contract = contract();
    policy
        .repository_branches(repository())
        .iter()
        .map(|record| {
            (
                record.branch.clone(),
                contract["branch_status_contexts"][repository()][&record.branch]
                    ["merge_validation"]
                    .as_str()
                    .expect("merge context")
                    .to_string(),
            )
        })
        .collect()
}

fn repository() -> &'static str {
    "fongap-labs/ai-gateway"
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
    for (branch, context) in branch_contexts() {
        let event = normalize_ci_event(
            "pull_request",
            &pull_request(&branch),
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
        &pull_request(&branch_contexts()[0].0),
        "other/repository",
        "refs/pull/7/merge",
        &run,
        &policy,
        &contract(),
    );
    assert!(wrong_repo.is_err());
}
