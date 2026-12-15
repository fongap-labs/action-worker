use std::process::Command;

#[test]
fn resolve_ci_control_reads_the_control_token() {
    let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "resolve-ci-control-ref",
            "fongap-labs/ai-gateway",
            "718",
            "0000000000000000000000000000000000000000",
        ])
        .env_remove("GH_TOKEN")
        .env_remove("AW_CI_COMPAT_READ_TOKEN")
        .env("AW_CONTROL_TOKEN", "not a token")
        .output()
        .expect("engine binary must run");
    assert_eq!(output.status.code(), Some(65));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("read token is invalid"),
        "expected the control token to reach the GitHub reader, got: {stderr}"
    );
}
