use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git command failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

fn fixture() -> (std::path::PathBuf, String) {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-pre-push-{stamp}"));
    fs::create_dir_all(&root).expect("fixture dir");
    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Synthetic Tester"]);
    let fixture_email = ["synthetic", "example.invalid"].join("@");
    git(&root, &["config", "user.email", &fixture_email]);
    fs::write(root.join("README.md"), "Fixture\n").expect("fixture file");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
    (root, base)
}

fn run(root: &Path, policy: &Path, stdin: &str) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "privacy-push-preflight",
            root.to_str().expect("root path"),
            policy.to_str().expect("policy path"),
            "origin",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("engine must run");
    child
        .stdin
        .take()
        .expect("stdin must be available")
        .write_all(stdin.as_bytes())
        .expect("input must be written");
    child.wait_with_output().expect("engine must finish")
}

#[test]
fn pre_push_scans_every_new_commit_and_suppresses_sensitive_details() {
    let (root, base) = fixture();
    let policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");
    let token = format!("ghp_{}", "A".repeat(26));
    fs::write(root.join("config.txt"), format!("TOKEN={token}\n")).expect("token file");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "temporary unsafe change"]);
    fs::remove_file(root.join("config.txt")).expect("remove token");
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "remove temporary change"]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    let result = run(
        &root,
        &policy,
        &format!("refs/heads/topic {head} refs/heads/topic {base}\n"),
    );
    assert!(!result.status.success());
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(stderr.contains("github-token"));
    assert!(!stderr.contains(&token));
    assert!(!stderr.contains("config.txt"));
    let _ = fs::remove_dir_all(root);
}

#[test]
fn pre_push_skips_ref_deletions_and_rejects_malformed_or_unavailable_history() {
    let (root, base) = fixture();
    let policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");
    let zero = "0".repeat(40);
    let deleted = run(
        &root,
        &policy,
        &format!("refs/heads/topic {zero} refs/heads/topic {base}\n"),
    );
    assert!(deleted.status.success());
    assert!(String::from_utf8_lossy(&deleted.stdout).contains("0 new commits checked"));

    let malformed = run(&root, &policy, "refs/heads/topic invalid refs/heads/topic invalid\n");
    assert!(!malformed.status.success());

    let missing = run(
        &root,
        &policy,
        &format!(
            "refs/heads/topic {base} refs/heads/topic {}\n",
            "f".repeat(40)
        ),
    );
    assert!(!missing.status.success());
    let _ = fs::remove_dir_all(root);
}
