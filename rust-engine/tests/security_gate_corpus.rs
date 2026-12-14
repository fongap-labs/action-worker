use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use aw_engine::security_gate::collect_security_violations;

fn expand_fixture(value: &str) -> String {
    value
        .replace("{{GH_PAT}}", &format!("github_pat_{}", "a".repeat(20)))
        .replace("{{GHP}}", &format!("ghp_{}", "a".repeat(20)))
        .replace("{{EMAIL}}", &format!("author{}example.com", '@'))
        .replace("{{AWS}}", &format!("AKIA{}", "A".repeat(16)))
        .replace(
            "{{JWT}}",
            &format!("eyJ{}.eyJ{}.{}", "a".repeat(8), "a".repeat(8), "a".repeat(8)),
        )
}

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

#[test]
fn security_gate_matches_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/security-gate.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");
    let policy = Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/security.json");

    for case in corpus["scenarios"].as_array().expect("scenarios") {
        let label = case["label"].as_str().expect("label");
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must work")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("aw-security-{label}-{unique}"));
        fs::create_dir_all(&root).expect("temp dir must be created");
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Corpus Author"]);
        git(&root, &["config", "user.email", "corpus@localhost"]);
        git(&root, &["commit", "--allow-empty", "-qm", "base\n\n基线提交。"]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        for (path, content) in case["files"].as_object().expect("files") {
            let full = root.join(path.as_str());
            fs::create_dir_all(full.parent().expect("parent")).expect("parent dir");
            fs::write(full, expand_fixture(content.as_str().expect("content")))
                .expect("file must be written");
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "change\n\n变更提交。"]);
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        let actual = collect_security_violations(&root, &base, &head, &policy, None)
            .expect("security scan");
        let actual = actual
            .iter()
            .map(|item| {
                format!(
                    "{}|{}|{}",
                    item.rule,
                    item.path,
                    item.line.map(|line| line.to_string()).unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let expected = case["violations"]
            .as_array()
            .expect("violations")
            .iter()
            .map(|item| {
                format!(
                    "{}|{}|{}",
                    item["rule"].as_str().expect("rule"),
                    item["path"].as_str().expect("path"),
                    item["line"].as_u64().map(|line| line.to_string()).unwrap_or_default()
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(actual, expected, "security scenario: {label}");
        fs::remove_dir_all(&root).expect("temp dir must be removed");
    }
}
