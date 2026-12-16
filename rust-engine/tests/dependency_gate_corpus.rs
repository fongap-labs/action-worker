use std::collections::BTreeMap;

use serde_json::Value;

use aw_engine::dependency_gate::{
    compare_dependency_trees, evaluate_declaration, inspect_manifest, parse_dependency_policy, Blob,
    Tree,
};

fn policy() -> aw_engine::dependency_gate::DependencyPolicy {
    let raw = include_str!("../../policies/dependency-versions.json");
    let value: Value = serde_json::from_str(raw).expect("policy must be valid JSON");
    parse_dependency_policy(&value, "fongap-labs").expect("policy must parse")
}

fn test_policy() -> aw_engine::dependency_gate::DependencyPolicy {
    let raw = r#"{
      "schema_version": 1,
      "mode": "ratchet",
      "default_class": "project",
      "catalog": {
        "tool:node": { "class": "toolchain", "version": "26.13.1" },
        "npm:typescript": { "class": "engineering", "version": "7.0.2" },
        "npm:react": { "class": "framework", "version": null }
      },
      "exceptions": [
        {
          "repository": "fongap-labs/example",
          "branch": "next",
          "dependency": "tool:node",
          "declaration": "20.0.0",
          "reason": "Temporary migration",
          "expires_on": "2026-11-27"
        }
      ]
    }"#;
    let value: Value = serde_json::from_str(raw).expect("test policy must be valid JSON");
    parse_dependency_policy(&value, "fongap-labs").expect("test policy must parse")
}

fn render(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        Value::String(value) => value.clone(),
        Value::Array(values) => values.iter().map(render).collect::<Vec<_>>().join(","),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, value)| format!("{key}={}", render(value)))
            .collect::<Vec<_>>()
            .join(";"),
    }
}

#[test]
fn dependency_gate_matches_recorded_typescript_outputs() {
    let policy = policy();
    let raw = include_str!("../corpus/dependency-gate.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");

    for case in corpus["manifests"].as_array().expect("manifests") {
        let path = case["path"].as_str().expect("path");
        let content = case["content"].as_str().expect("content");
        let should_fail = case.get("error").is_some();
        let actual = inspect_manifest(path, content);
        if should_fail {
            assert!(actual.is_err(), "manifest should fail: {path}");
            continue;
        }
        let value = actual.expect("manifest must parse");
        let declarations = value
            .declarations
            .iter()
            .map(|item| format!("key={};version={}", item.key, item.version))
            .collect::<Vec<_>>()
            .join(",");
        let expected = format!("ok:{}", render(&case["ok"]));
        assert_eq!(
            format!("ok:declarations={declarations};unsupported={}", value.unsupported),
            expected,
            "manifest: {path}"
        );
    }

    for case in corpus["evaluations"].as_array().expect("evaluations") {
        let status = evaluate_declaration(
            &policy,
            case["repository"].as_str().expect("repository"),
            case["branch"].as_str().expect("branch"),
            case["key"].as_str().expect("key"),
            case["version"].as_str().expect("version"),
            "2026-12-14",
        )
        .expect("evaluation");
        assert_eq!(status.as_str(), case["status"].as_str().expect("status"), "evaluation: {case}");
    }

    for case in corpus["trees"].as_array().expect("trees") {
        let build = |fields: &Value| -> Tree {
            let mut tree = BTreeMap::new();
            for (path, blob) in fields.as_object().expect("tree object") {
                tree.insert(
                    path.clone(),
                    Blob {
                        sha: blob["sha"].as_str().expect("sha").to_string(),
                        size: None,
                    },
                );
            }
            tree
        };
        // The recorded corpus stores tree maps in serialized form; build them
        // from the case fields preserved by the generator.
        let (before, after, blobs) = tree_case(case);
        let reader = |blob: &Blob| -> Result<String, String> {
            blobs
                .get(&blob.sha)
                .cloned()
                .ok_or_else(|| "missing blob".to_string())
        };
        let selected_policy = if case["policy"].as_str() == Some("test") {
            test_policy()
        } else {
            policy.clone()
        };
        let actual = compare_dependency_trees(
            &selected_policy,
            case["repository"].as_str().unwrap_or("fongap-labs/action-worker"),
            case["branch"].as_str().unwrap_or("main"),
            &before,
            &after,
            reader,
            case["today"].as_str().unwrap_or("2026-12-14"),
        );
        let label = case["label"].as_str().unwrap_or("tree");
        if case.get("error").is_some() {
            assert!(actual.is_err(), "tree case should fail: {label}");
            continue;
        }
        let actual = actual.unwrap_or_else(|error| panic!("tree case failed: {label}: {error}"));
        let expected = format!("ok:{},{}", case["ok"]["changed"], case["ok"]["introduced"]);
        assert_eq!(
            format!("ok:{},{}", actual.0, actual.1),
            expected,
            "tree case: {label}"
        );
        let _ = build;
    }
}

fn tree_case(case: &Value) -> (Tree, Tree, BTreeMap<String, String>) {
    let mut before = BTreeMap::new();
    let mut after = BTreeMap::new();
    let mut blobs = BTreeMap::new();
    for (path, blob) in case["before"].as_object().expect("before") {
        before.insert(
            path.clone(),
            Blob {
                sha: blob["sha"].as_str().expect("sha").to_string(),
                size: None,
            },
        );
    }
    for (path, blob) in case["after"].as_object().expect("after") {
        after.insert(
            path.clone(),
            Blob {
                sha: blob["sha"].as_str().expect("sha").to_string(),
                size: None,
            },
        );
    }
    for (sha, content) in case["blobs"].as_object().expect("blobs") {
        blobs.insert(sha.clone(), content.as_str().expect("content").to_string());
    }
    (before, after, blobs)
}
