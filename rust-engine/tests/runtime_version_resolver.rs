use aw_engine::runtime_version_resolver::resolve_runtime_versions;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::process::Command;

fn policy() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policies/dependency-versions.json");
    let raw = std::fs::read_to_string(path).expect("policy file");
    serde_json::from_str(&raw).expect("valid policy")
}

#[test]
fn central_catalog_determines_the_runtime_plan() {
    let plan = resolve_runtime_versions(&policy(), None, "linux").expect("plan");
    assert_eq!(plan["node"], "24.24.0");
    assert_eq!(plan["python"], "3.14.11");
    assert_eq!(plan["pnpm"], "11.28.5");
    assert_eq!(plan["rust"], "1.100.1");
    assert_eq!(plan["actionlint"], "1.17.0");
    assert_eq!(plan["wrangler"], "4.158.0");
    assert_eq!(plan["requires_pnpm"], false);
    let windows_plan = resolve_runtime_versions(&policy(), None, "windows").expect("plan");
    assert_eq!(windows_plan["python"], "3.14.11");
    let macos_plan = resolve_runtime_versions(&policy(), None, "macos").expect("plan");
    assert_eq!(macos_plan["python"], "3.14.11");
    let pnpm_plan =
        resolve_runtime_versions(&policy(), Some("pnpm@11.28.5"), "linux").expect("plan");
    assert_eq!(pnpm_plan["requires_pnpm"], true);
}

#[test]
fn cli_exports_every_exact_runtime_version() {
    let policy_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policies/dependency-versions.json");
    let output_path = std::env::temp_dir().join(format!(
        "aw-runtime-versions-{}-{}.txt",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos()
    ));
    let environment_path = output_path.with_extension("env");
    let summary_path = output_path.with_extension("summary");
    let result = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-runtime-versions",
            policy_path.to_str().expect("UTF-8 policy path"),
            "--github-output",
        ])
        .env("GITHUB_OUTPUT", &output_path)
        .env("GITHUB_ENV", &environment_path)
        .env("GITHUB_STEP_SUMMARY", &summary_path)
        .env("GITHUB_ACTIONS", "true")
        .env("GITHUB_REPOSITORY", "fongap-labs/action-worker")
        .env("GITHUB_SHA", "a".repeat(40))
        .output()
        .expect("runtime resolver CLI starts");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let output = std::fs::read_to_string(&output_path).expect("runtime output file");
    let _ = std::fs::remove_file(output_path);
    let policy_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../policies/dependency-versions.json");
    let policy_bytes = std::fs::read(policy_path).expect("policy bytes");
    let policy_hash = format!("{:x}", Sha256::digest(policy_bytes));
    let expected_python = "python=3.14.11";
    assert!(
        output.lines().any(|line| line == expected_python),
        "missing {expected_python}"
    );
    let expected_lines = vec![
        "node=24.24.0".to_string(),
        "pnpm=11.28.5".to_string(),
        "rust=1.100.1".to_string(),
        "actionlint=1.17.0".to_string(),
        "wrangler=4.158.0".to_string(),
        "requires_pnpm=false".to_string(),
        format!("central_sha={}", "a".repeat(40)),
        format!("policy_sha256={policy_hash}"),
    ];
    for expected in expected_lines {
        assert!(
            output.lines().any(|line| line == expected),
            "missing {expected}"
        );
    }
    let snapshot_line = output
        .lines()
        .find_map(|line| line.strip_prefix("snapshot_json="))
        .expect("snapshot JSON output");
    let snapshot: Value = serde_json::from_str(snapshot_line).expect("valid snapshot JSON");
    assert_eq!(snapshot["central_sha"], "a".repeat(40));
    assert_eq!(snapshot["policy_sha256"], policy_hash);
    let environment = std::fs::read_to_string(&environment_path).expect("runtime environment file");
    assert!(environment.contains("AW_NODE_VERSION=24.24.0"));
    assert!(environment.contains("AW_PYTHON_VERSION=3.14.11"));
    assert!(environment.contains("AW_RUST_VERSION=1.100.1"));
    assert!(environment.contains(&format!("AW_TOOLCHAIN_POLICY_SHA256={policy_hash}")));
    let summary = std::fs::read_to_string(&summary_path).expect("runtime summary file");
    assert!(summary.contains("Central toolchain snapshot"));
    let _ = std::fs::remove_file(environment_path);
    let _ = std::fs::remove_file(summary_path);
}

#[test]
fn invalid_catalog_is_rejected() {
    assert!(resolve_runtime_versions(&json!({"schema_version": 2}), None, "linux").is_err());
    let mut invalid = policy();
    invalid["catalog"]["tool:node"]["version"] = json!("latest");
    assert!(resolve_runtime_versions(&invalid, None, "linux").is_err());
    let mut floating_python = policy();
    floating_python["catalog"]["tool:python-linux"]["version"] = json!("3.12");
    assert!(resolve_runtime_versions(&floating_python, None, "linux").is_err());
    assert!(resolve_runtime_versions(&policy(), None, "freebsd").is_err());
}
