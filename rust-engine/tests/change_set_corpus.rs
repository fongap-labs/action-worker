use std::fs;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use aw_engine::parse_change_set;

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
fn change_set_corpus_matches_the_recorded_expectations() {
    for row in include_str!("../corpus/change-set-raw.txt").lines() {
        let (raw, expected) = row.split_once('\t').expect("corpus row has two fields");
        let raw = raw.replace("\\0", "\0");
        let actual = parse_change_set(&raw)
            .iter()
            .map(|entry| format!("{}:{}", entry.status, entry.path))
            .collect::<Vec<String>>()
            .join("|");
        assert_eq!(actual, expected);
    }
}

#[test]
fn changed_files_reports_the_same_statuses_as_a_real_git_diff() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock must work")
        .as_nanos();
    let root = std::env::temp_dir().join(format!("aw-change-set-{unique}"));
    fs::create_dir_all(&root).expect("temp dir must be created");
    {
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Test"]);
        git(&root, &["config", "user.email", "local-test"]);
        fs::write(root.join("modified.txt"), "base\n").expect("file must be written");
        fs::write(root.join("deleted.txt"), "base\n").expect("file must be written");
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "base"]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        fs::write(root.join("modified.txt"), "head\n").expect("file must be written");
        fs::write(root.join("added.txt"), "head\n").expect("file must be written");
        fs::remove_file(root.join("deleted.txt")).expect("file must be removed");
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-qm", "change"]);
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        let output = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .args([
                "changed-files",
                &base,
                &head,
                root.to_str().expect("UTF-8 path"),
            ])
            .output()
            .expect("engine binary must run");
        assert!(output.status.success(), "changed-files must succeed");
        let json = String::from_utf8(output.stdout).expect("output must be UTF-8");
        assert!(json.contains("\"path\":\"added.txt\",\"status\":\"A\""));
        assert!(json.contains("\"path\":\"deleted.txt\",\"status\":\"D\""));
        assert!(json.contains("\"path\":\"modified.txt\",\"status\":\"M\""));
    }
    fs::remove_dir_all(&root).expect("temp dir must be removed");
}
