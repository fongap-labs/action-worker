use std::fs;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use aw_engine::config_naming_validator::{
    external_policy, should_scan, validate_config_text, ExternalPolicy,
};

fn policy() -> ExternalPolicy {
    let raw = include_str!("../../policies/naming.json");
    let value: Value = serde_json::from_str(raw).expect("naming policy must be valid JSON");
    external_policy(&value).expect("external policy must parse")
}

#[test]
fn config_naming_matches_recorded_typescript_outputs() {
    let policy = policy();
    let raw = include_str!("../corpus/config-naming.json");
    let cases: Vec<Value> = serde_json::from_str(raw).expect("corpus must be valid JSON");
    assert!(!cases.is_empty(), "corpus must contain cases");
    for case in cases {
        let path = case["path"].as_str().expect("case path");
        let text = case["text"].as_str().expect("case text");
        let expected: Vec<String> = case["errors"]
            .as_array()
            .expect("case errors")
            .iter()
            .map(|item| item.as_str().expect("error string").to_string())
            .collect();
        let actual = validate_config_text(&policy, path, text);
        assert_eq!(actual, expected, "case path: {path}");
    }
}

#[test]
fn config_naming_command_reports_violations_with_exit_one() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-config-naming-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(args)
            .current_dir(&root)
            .output()
            .expect("git must run");
        assert!(output.status.success(), "git failed: {args:?}");
        String::from_utf8(output.stdout).expect("git output must be UTF-8")
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "local-test"]);
    fs::write(root.join(".env.example"), "AW_OK=value\n").expect("file must be written");
    git(&["add", "."]);
    git(&["commit", "-qm", "base"]);
    let base = git(&["rev-parse", "HEAD"]).trim().to_string();
    fs::write(
        root.join(".env.example"),
        "AW_DISPATCH_PAT=value\nGENERIC_TOKEN=x\n",
    )
    .expect("file must be written");
    git(&["add", "."]);
    git(&["commit", "-qm", "change"]);
    let head = git(&["rev-parse", "HEAD"]).trim().to_string();

    let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "validate-config-naming",
            concat!(env!("CARGO_MANIFEST_DIR"), "/../policies/naming.json"),
            &base,
            &head,
            root.to_str().expect("UTF-8 root"),
        ])
        .output()
        .expect("engine binary must run");
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8(output.stderr).expect("stderr must be UTF-8");
    assert!(stderr.contains("credential 'AW_DISPATCH_PAT'"));
    assert!(stderr.contains("external configuration 'GENERIC_TOKEN'"));
    assert!(should_scan(".github/workflows/ci.yml"));
    assert!(!should_scan("README.md"));

    fs::remove_dir_all(&root).expect("temp dir must be removed");
}
