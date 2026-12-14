use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use aw_engine::change_record_gate::{
    assert_attribution_free, change_record_json, validate_change, validate_commit_gate,
    validate_pr_body_gate,
};

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git must run");
    assert!(output.status.success(), "git failed: {args:?}");
    String::from_utf8(output.stdout).expect("git output must be UTF-8")
}

fn normalize_shas(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut output = String::new();
    let mut index = 0;
    while index < chars.len() {
        if index + 7 <= chars.len()
            && chars[index..index + 7]
                .iter()
                .all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(ch))
        {
            output.push_str("SHA");
            index += 7;
        } else {
            output.push(chars[index]);
            index += 1;
        }
    }
    output
}

fn result<T>(value: Result<T, String>, render: impl FnOnce(T) -> String) -> String {
    match value {
        Ok(value) => format!("ok:{}", render(value)),
        Err(error) => format!("error:{}", normalize_shas(&error)),
    }
}

#[test]
fn change_record_gate_matches_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/change-record-cli.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");

    for case in corpus["commit_messages"].as_array().expect("commit messages") {
        let message = case["message"].as_str().expect("message");
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{error}")
        } else {
            "ok:".to_string()
        };
        assert_eq!(result(validate_commit_gate(message), |_| String::new()), expected, "commit: {message}");
    }

    for case in corpus["pr_bodies"].as_array().expect("pr bodies") {
        let body = case["body"].as_str().expect("body");
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{error}")
        } else {
            "ok:".to_string()
        };
        assert_eq!(result(validate_pr_body_gate(body), |_| String::new()), expected, "body: {body}");
    }

    for case in corpus["attributions"].as_array().expect("attributions") {
        let label = case["label"].as_str().expect("label");
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must work")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("aw-attr-{label}-{unique}"));
        fs::create_dir_all(&root).expect("temp dir must be created");
        let policies = root.join("policies");
        fs::create_dir_all(&policies).expect("policies dir must be created");
        fs::write(
            policies.join("attribution.json"),
            include_str!("../../policies/attribution.json"),
        )
        .expect("attribution policy");
        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Human"]);
        git(&root, &["config", "user.email", "human@localhost"]);
        fs::write(root.join("README.md"), "base\n").expect("readme");
        git(&root, &["add", "."]);
        git(&root, &["commit", "-qm", "base\n\n基线提交。"]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
        fs::write(root.join("README.md"), "head\n").expect("readme");
        git(&root, &["add", "."]);
        let author = case["author"].as_object().expect("author");
        let name = author["name"].as_str().expect("name");
        let email = author["email"].as_str().expect("email");
        git(
            &root,
            &[
                "-c",
                &format!("user.name={name}"),
                "-c",
                &format!("user.email={email}"),
                "commit",
                "-qm",
                case["message"].as_str().expect("message"),
            ],
        );
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();
        let policy = aw_engine::change_record_gate::load_attribution_policy(&policies.join("attribution.json"))
            .expect("attribution policy");
        let actual = result(
            assert_attribution_free(
                case["title"].as_str().expect("title"),
                &base,
                &head,
                &root,
                &policy,
                case["authorized"].as_bool().unwrap_or(false),
            ),
            |_| String::new(),
        );
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{}", normalize_shas(error))
        } else {
            "ok:".to_string()
        };
        assert_eq!(actual, expected, "attribution: {label}");
        fs::remove_dir_all(&root).expect("temp dir must be removed");
    }

    for case in corpus["scenarios"].as_array().expect("scenarios") {
        let label = case["label"].as_str().expect("label");
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock must work")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("aw-change-cli-{label}-{unique}"));
        fs::create_dir_all(&root).expect("temp dir must be created");
        let policies = root.join("policies");
        fs::create_dir_all(&policies).expect("policies dir must be created");
        fs::write(
            policies.join("release.json"),
            include_str!("../../policies/release.json"),
        )
        .expect("release policy must be written");
        fs::write(
            policies.join("attribution.json"),
            include_str!("../../policies/attribution.json"),
        )
        .expect("attribution policy must be written");

        git(&root, &["init", "-q"]);
        git(&root, &["config", "user.name", "Corpus Author"]);
        git(&root, &["config", "user.email", "corpus@localhost"]);
        let base_changelog = case["baseChangelog"].as_str().expect("base changelog");
        if case["noBaseChangelog"].as_bool() != Some(true) {
            fs::write(root.join("CHANGELOG.md"), base_changelog).expect("changelog must be written");
        }
        git(&root, &["add", "."]);
        git(&root, &["commit", "--allow-empty", "-qm", "base\n\n基线提交。"]);
        let base = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        fs::write(
            root.join("CHANGELOG.md"),
            case["changelog"].as_str().expect("changelog"),
        )
        .expect("changelog must be written");
        let commits: Vec<&str> = case["commits"]
            .as_array()
            .expect("commits")
            .iter()
            .map(|item| item.as_str().expect("commit"))
            .collect();
        git(&root, &["add", "."]);
        git(&root, &["commit", "--allow-empty", "-qm", commits[0]]);
        for message in commits.iter().skip(1) {
            git(&root, &["commit", "--allow-empty", "-qm", message]);
        }
        let head = git(&root, &["rev-parse", "HEAD"]).trim().to_string();

        let actual = validate_change(
            case["title"].as_str().expect("title"),
            &base,
            &head,
            &root,
            &policies,
            false,
            None,
        );
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{}", normalize_shas(error))
        } else {
            format!("ok:{}", change_record_json(&serde_json::from_value::<aw_engine::change_record_gate::ChangeRecord>(case["ok"].clone()).expect("record")))
        };
        let actual = result(actual, |record| change_record_json(&record));
        assert_eq!(actual, expected, "scenario: {label}");
        fs::remove_dir_all(&root).expect("temp dir must be removed");
    }
}
