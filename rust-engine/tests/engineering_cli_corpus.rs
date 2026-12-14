use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use aw_engine::engineering_gate::validate_engineering_diff;

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

fn expand(value: &str) -> String {
    value
        .replace("{{TITLE}}", &["\u{4e2d}", "\u{6587}", "\u{6807}", "\u{9898}"].concat())
        .replace("{{BODY}}", &[
            "\u{8fd9}", "\u{662f}", "\u{4e2d}", "\u{6587}", "\u{6b63}", "\u{6587}", "\u{8bf4}",
            "\u{660e}", "\u{6587}", "\u{672c}", "\u{5185}", "\u{5bb9}", "\u{8db3}", "\u{591f}",
            "\u{957f}", "\u{7528}", "\u{4e8e}", "\u{8bed}", "\u{8a00}", "\u{68c0}", "\u{6d4b}",
            "\u{89c4}", "\u{5219}", "\u{751f}", "\u{6548}", "\u{3002}",
        ].concat())
        .replace("{{COMMENT}}", &["\u{4e2d}", "\u{6587}", "\u{6ce8}", "\u{91ca}", "\u{8bf4}", "\u{660e}"].concat())
        .replace("{{NAME}}", &["\u{4e2d}", "\u{6587}", "\u{6587}", "\u{6863}"].concat())
        .replace("{{OLD}}", "old document")
}

#[test]
fn engineering_gate_full_matches_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/engineering-cli.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");
    let policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");

    for case in corpus["scenarios"].as_array().expect("scenarios") {
        let label = case["label"].as_str().expect("label");
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must work")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("aw-eng-full-{label}-{unique}"));
        fs::create_dir_all(&root).expect("temp dir must be created");
        let policies = root.join("policies");
        fs::create_dir_all(&policies).expect("policies dir must be created");
        fs::write(policies.join("security.json"), fs::read(&policy).expect("policy")).expect("policy write");
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Corpus Author"]);
        git(&root, &["config", "user.email", "corpus@localhost"]);
        fs::write(root.join("README.md"), "# old document\n").expect("readme");
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "base\n\nbase commit."]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        for (path, content) in case["fixtures"].as_object().expect("fixtures") {
            let full = root.join(expand(path.as_str()));
            fs::create_dir_all(full.parent().expect("parent")).expect("parent dir");
            fs::write(full, expand(content.as_str().expect("content"))).expect("file write");
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "change\n\nchange commit."]);
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        let (files, additions, failures, _) = validate_engineering_diff(
            &base,
            &head,
            &root,
            &policies.join("security.json"),
            None,
        )
        .expect("engineering diff");
        assert_eq!(files, case["fixtures"].as_object().expect("fixtures").len(), "files: {label}");
        assert_eq!(additions, case["additions"].as_u64().unwrap_or(0) as usize, "additions: {label}");
        assert_eq!(failures, case["failures"].as_u64().unwrap_or(0) as usize, "failures: {label}");
        fs::remove_dir_all(&root).expect("temp dir must be removed");
    }
}
