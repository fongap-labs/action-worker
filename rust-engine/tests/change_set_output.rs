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

#[test]
fn prepare_change_set_writes_the_trusted_file_format() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-change-set-output-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    git(&root, &["init", "-q"]);
    git(&root, &["config", "user.name", "Test"]);
    git(&root, &["config", "user.email", "local-test"]);
    fs::write(root.join("README.md"), "base\n").expect("file must be written");
    fs::write(root.join("deleted.txt"), "base\n").expect("file must be written");
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    fs::write(root.join("README.md"), "head\n").expect("file must be written");
    fs::write(root.join("added.txt"), "head\n").expect("file must be written");
    fs::remove_file(root.join("deleted.txt")).expect("file must be removed");
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "change"]);
    let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

    let output_path = root.join("shared.json");
    let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
        .args([
            "prepare-change-set",
            &base,
            &head,
            root.to_str().expect("UTF-8 path"),
            output_path.to_str().expect("UTF-8 path"),
        ])
        .output()
        .expect("engine binary must run");
    assert!(output.status.success(), "prepare-change-set must succeed");
    let json = fs::read_to_string(&output_path).expect("output file must exist");
    assert!(json.contains("\"changed_files\": [\"README.md\", \"added.txt\", \"deleted.txt\"]"));
    assert!(json.contains("\"acmr_paths\": [\"README.md\", \"added.txt\"]"));
    assert!(json.contains("\"acmrt_paths\": [\"README.md\", \"added.txt\"]"));
    assert!(json.contains("\"acr_paths\": [\"added.txt\"]"));
    assert!(json.contains("\"acmrd_paths\": [\"README.md\", \"added.txt\", \"deleted.txt\"]"));
    fs::remove_dir_all(&root).expect("temp dir must be removed");
}
