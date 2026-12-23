use aw_engine::runtime_version_resolver::resolve_runtime_versions;
use serde_json::{Value, json};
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
    assert_eq!(plan["node"], "26.13.1");
    assert_eq!(plan["python"], "3.12.16");
    assert_eq!(plan["pnpm"], "11.28.5");
    assert_eq!(plan["rust"], "1.100.1");
    assert_eq!(plan["requires_pnpm"], false);
    let windows_plan = resolve_runtime_versions(&policy(), None, "windows").expect("plan");
    assert_eq!(windows_plan["python"], "3.12.10");
    let macos_plan = resolve_runtime_versions(&policy(), None, "macos").expect("plan");
    assert_eq!(macos_plan["python"], "3.12.10");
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
    let result = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-runtime-versions",
            policy_path.to_str().expect("UTF-8 policy path"),
            "--github-output",
        ])
        .env("GITHUB_OUTPUT", &output_path)
        .output()
        .expect("runtime resolver CLI starts");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let output = std::fs::read_to_string(&output_path).expect("runtime output file");
    let _ = std::fs::remove_file(output_path);
    let expected_python = if cfg!(target_os = "linux") {
        "python=3.12.16"
    } else {
        "python=3.12.10"
    };
    assert!(
        output.lines().any(|line| line == expected_python),
        "missing {expected_python}"
    );
    for expected in [
        "node=26.13.1",
        "pnpm=11.28.5",
        "rust=1.100.1",
        "requires_pnpm=false",
    ] {
        assert!(
            output.lines().any(|line| line == expected),
            "missing {expected}"
        );
    }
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
