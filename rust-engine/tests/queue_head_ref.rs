use std::process::Command;

use aw_engine::{parse_queue_head, QueueHead};

const SHA: &str = "abcdef0123456789abcdef0123456789abcdef01";

#[test]
fn library_matches_the_type_script_head_ref_rule() {
    let head_ref = format!("refs/heads/gh-readonly-queue/next/pr-12-{SHA}");
    assert_eq!(
        parse_queue_head(&head_ref),
        Some(QueueHead {
            target_branch: "next",
            pr_number: 12,
            head_ref: &head_ref,
        })
    );

    let rejected = format!("refs/heads/gh-readonly-queue/legacy/pr-12-{SHA}");
    assert_eq!(parse_queue_head(&rejected), None);
}

#[test]
fn cli_emits_structured_result_and_usage_exit_codes() {
    let head_ref = format!("refs/heads/gh-readonly-queue/next/pr-3-{SHA}");
    let parsed = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args(["parse-queue-head", &head_ref])
        .output()
        .expect("engine binary must run");
    assert!(parsed.status.success());
    assert_eq!(
        String::from_utf8(parsed.stdout).unwrap().trim(),
        format!("{{\"target_branch\":\"next\",\"pr_number\":3,\"head_ref\":\"{head_ref}\"}}")
    );

    let unmatched = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args(["parse-queue-head", "refs/heads/feature/topic"])
        .output()
        .expect("engine binary must run");
    assert!(unmatched.status.success());
    assert_eq!(String::from_utf8(unmatched.stdout).unwrap().trim(), "null");

    let invalid_usage = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .output()
        .expect("engine binary must run");
    assert_eq!(invalid_usage.status.code(), Some(64));
    assert!(String::from_utf8(invalid_usage.stderr)
        .unwrap()
        .contains("Usage"));
}
