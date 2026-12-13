use serde_json::Value;

use aw_engine::change_record_validator::{
    added_unreleased_entries, contains_han, validate_commit_message, validate_pr_body,
};

fn result(value: Result<String, String>) -> String {
    match value {
        Ok(value) => format!("ok:{value}"),
        Err(error) => format!("error:{error}"),
    }
}

#[test]
fn change_record_matches_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/change-record.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");

    for case in corpus["commit_messages"].as_array().expect("commit messages") {
        let message = case["message"].as_str().expect("message");
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{error}")
        } else {
            "ok:".to_string()
        };
        let actual = result(validate_commit_message(message).map(|_| String::new()));
        assert_eq!(actual, expected, "commit message: {message}");
    }

    for case in corpus["pr_bodies"].as_array().expect("pr bodies") {
        let body = case["body"].as_str().expect("body");
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{error}")
        } else {
            "ok:".to_string()
        };
        let actual = result(validate_pr_body(body).map(|_| String::new()));
        assert_eq!(actual, expected, "pr body: {body}");
    }

    for case in corpus["changelogs"].as_array().expect("changelogs") {
        let base = case["base"].as_str().expect("base");
        let head = case["head"].as_str().expect("head");
        let expected = if let Some(error) = case.get("error").and_then(Value::as_str) {
            format!("error:{error}")
        } else {
            let entries: Vec<&str> = case["ok"]
                .as_array()
                .expect("ok entries")
                .iter()
                .map(|item| item.as_str().expect("entry"))
                .collect();
            format!("ok:{}", entries.join("\n"))
        };
        let actual = result(added_unreleased_entries(base, head).map(|entries| entries.join("\n")));
        assert_eq!(actual, expected, "changelog base: {base}");
    }

    for case in corpus["han"].as_array().expect("han") {
        let text = case["text"].as_str().expect("text");
        let expected = case["value"].as_bool().expect("value");
        assert_eq!(contains_han(text), expected, "han text: {text:?}");
    }
}
