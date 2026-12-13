use std::fs;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

fn git(root: &std::path::Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git command failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

fn run(binary: &str, root: &std::path::Path, envs: &[(&str, &str)]) -> String {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let output = std::env::temp_dir().join(format!("aw-ci-range-{unique}.txt"));
    let mut command = Command::new(binary);
    command
        .arg("resolve-ci-range")
        .arg(root)
        .env("GITHUB_OUTPUT", &output);
    for (key, value) in envs {
        command.env(key, value);
    }
    let result = command.output().expect("engine binary must run");
    assert!(result.status.success(), "resolve-ci-range must succeed");
    fs::read_to_string(output).expect("output file must exist")
}

#[test]
fn merge_group_range_uses_the_validated_queue_base() {
    let base = "a".repeat(40);
    let head = "b".repeat(40);
    let text = run(
        env!("CARGO_BIN_EXE_aw-engine"),
        std::path::Path::new("."),
        &[
            ("AW_CI_EVENT_NAME", "merge_group"),
            ("GITHUB_SHA", &head),
            ("MERGE_GROUP_BASE_SHA", &base),
            ("MERGE_GROUP_HEAD_SHA", &head),
        ],
    );
    assert_eq!(text, format!("base={base}\nhead={head}\n"));
}

#[test]
fn default_range_falls_back_to_the_parent_commit() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-ci-range-repo-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "local-test"]);
    fs::write(root.join("README.md"), "base\n").expect("file must be written");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
    fs::write(root.join("README.md"), "head\n").expect("file must be written");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "head"]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    let text = run(
        env!("CARGO_BIN_EXE_aw-engine"),
        &root,
        &[("GITHUB_EVENT_NAME", ""), ("GITHUB_SHA", &head)],
    );
    assert_eq!(text, format!("base={base}\nhead={head}\n"));
    fs::remove_dir_all(&root).expect("temp dir must be removed");
}
