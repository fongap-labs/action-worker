use std::fs;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn git(root: &std::path::Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

#[test]
fn dependency_drift_command_matches_the_local_mode_contract() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-dependency-gate-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "local-test"]);
    fs::write(
        root.join("package.json"),
        "{\"dependencies\":{\"typescript\":\"7.0.2\"}}\n",
    )
    .expect("manifest must be written");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    fs::write(
        root.join("package.json"),
        "{\"dependencies\":{\"typescript\":\"7.0.3\"}}\n",
    )
    .expect("manifest must be written");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "change"]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "validate-dependency-drift",
            "local",
            "fongap-labs/action-worker",
            "main",
            &base,
            &head,
            root.to_str().expect("UTF-8 root"),
        ])
        .env("AW_DEPENDENCY_POLICY", concat!(env!("CARGO_MANIFEST_DIR"), "/../policies/dependency-versions.json"))
        .output()
        .expect("engine binary must run");
    let stdout = String::from_utf8(output.stdout).expect("stdout must be UTF-8");
    let stderr = String::from_utf8(output.stderr).expect("stderr must be UTF-8");
    assert_eq!(output.status.code(), Some(1));
    assert!(stdout.contains("\"mode\":\"ratchet\""), "stdout: {stdout} stderr: {stderr}");
    assert!(stdout.contains("\"changed\":1"), "stdout: {stdout} stderr: {stderr}");
    assert!(stdout.contains("\"introduced\":1"), "stdout: {stdout} stderr: {stderr}");
    assert!(stderr.contains("rejected new dependency version drift"), "stderr: {stderr}");

    let _ = fs::remove_dir_all(&root);
}
