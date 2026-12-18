use std::fs;
use std::path::Path;
use std::process::Command;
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

fn unique() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos()
}

fn repository(unique: u128) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("aw-ci-range-repo-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "local-test"]);
    root
}

fn commit(root: &Path, message: &str) -> String {
    fs::write(root.join("README.md"), format!("{message}\n")).expect("file must be written");
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", message]);
    git(root, &["rev-parse", "HEAD"]).trim().to_string()
}

fn run(binary: &str, root: &Path, envs: &[(&str, &str)]) -> String {
    let output = std::env::temp_dir().join(format!("aw-ci-range-{}.txt", unique()));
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
        Path::new("."),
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
    let root = repository(unique());
    let base = commit(&root, "base");
    let head = commit(&root, "head");

    let text = run(
        env!("CARGO_BIN_EXE_aw-engine"),
        &root,
        &[("GITHUB_EVENT_NAME", ""), ("GITHUB_SHA", &head)],
    );
    assert_eq!(text, format!("base={base}\nhead={head}\n"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn push_range_keeps_an_available_ancestor_base() {
    let root = repository(unique());
    let base = commit(&root, "base");
    let head = commit(&root, "head");

    let text = run(
        env!("CARGO_BIN_EXE_aw-engine"),
        &root,
        &[
            ("AW_CI_EVENT_NAME", "push"),
            ("PUSH_BEFORE_SHA", &base),
            ("GITHUB_SHA", &head),
        ],
    );
    assert_eq!(text, format!("base={base}\nhead={head}\n"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn push_range_uses_the_common_ancestor_for_a_rewritten_base() {
    let root = repository(unique());
    let base = commit(&root, "base");
    let old_head = commit(&root, "old head");
    let tree = git(&root, &["rev-parse", &format!("{old_head}^{{tree}}")]);
    let rewritten = git(
        &root,
        &["commit-tree", tree.trim(), "-p", &base, "-m", "rewritten head"],
    )
    .trim()
    .to_string();

    let text = run(
        env!("CARGO_BIN_EXE_aw-engine"),
        &root,
        &[
            ("AW_CI_EVENT_NAME", "push"),
            ("PUSH_BEFORE_SHA", &old_head),
            ("GITHUB_SHA", &rewritten),
        ],
    );
    assert_eq!(text, format!("base={base}\nhead={rewritten}\n"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn push_range_validates_the_whole_tree_when_the_base_is_missing_or_unrelated() {
    let root = repository(unique());
    let root_commit = commit(&root, "base");
    let head = commit(&root, "head");
    let tree = git(&root, &["rev-parse", "HEAD^{tree}"]);
    let unrelated = git(&root, &["commit-tree", tree.trim(), "-m", "unrelated"])
        .trim()
        .to_string();

    for base in ["c".repeat(40), unrelated] {
        let text = run(
            env!("CARGO_BIN_EXE_aw-engine"),
            &root,
            &[
                ("AW_CI_EVENT_NAME", "push"),
                ("PUSH_BEFORE_SHA", &base),
                ("GITHUB_SHA", &head),
            ],
        );
        assert_eq!(text, format!("base={root_commit}\nhead={head}\n"));
    }
    let _ = fs::remove_dir_all(&root);
}
