use serde_json::Value;

use aw_engine::downstream_compat_gate::{compatibility_regressions, profiles_from_manifest};
use aw_engine::runner_policy_gate::parse_runner_policy;

#[test]
fn downstream_compatibility_handles_policy_and_manifest_cases() {
    let raw = include_str!("../corpus/downstream-compat.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");
    let baseline = parse_runner_policy(&corpus["baseline"]).expect("baseline must parse");

    let consumers = [
        ("fongap-labs/alpha", "deploy.json", "control-standard"),
        ("fongap-labs/beta", ".github/release.manifest.json#linux", "windows-build"),
        ("fongap-labs/gamma", "deploy.json", "control-self-hosted"),
        ("fongap-labs/delta", "deploy.json", "missing-profile"),
    ]
    .into_iter()
    .map(|(repository, path, runner_profile)| aw_engine::downstream_compat_gate::Consumer {
        repository: repository.to_string(),
        path: path.to_string(),
        runner_profile: runner_profile.to_string(),
    })
    .collect::<Vec<_>>();

    for case in corpus["cases"].as_array().expect("cases") {
        let label = case["label"].as_str().expect("label");
        if let Some(error) = case.get("error").and_then(Value::as_str) {
            assert!(
                parse_runner_policy(&case["value"]).is_err(),
                "invalid policy must be rejected: {label} ({error})"
            );
            continue;
        }
        let candidate = parse_runner_policy(&case["value"]).expect("candidate must parse");
        let expected: Vec<String> = case["findings"]
            .as_array()
            .expect("findings")
            .iter()
            .map(|item| item.as_str().expect("finding").to_string())
            .collect();
        let actual = compatibility_regressions(&consumers, &baseline, &candidate);
        assert_eq!(actual, expected, "case: {label}");
    }

    for case in corpus["manifests"].as_array().expect("manifests") {
        let path = case["path"].as_str().expect("path");
        if let Some(error) = case.get("error").and_then(Value::as_str) {
            assert!(
                profiles_from_manifest("fongap-labs/alpha", path, &case["manifest"]).is_err(),
                "invalid manifest must be rejected: {path} ({error})"
            );
        } else {
            let expected: Vec<aw_engine::downstream_compat_gate::Consumer> = case["profiles"]
                .as_array()
                .expect("profiles")
                .iter()
                .map(|item| aw_engine::downstream_compat_gate::Consumer {
                    repository: item["repository"].as_str().expect("repository").to_string(),
                    path: item["path"].as_str().expect("path").to_string(),
                    runner_profile: item["runner_profile"].as_str().expect("runner_profile").to_string(),
                })
                .collect();
            let actual = profiles_from_manifest("fongap-labs/alpha", path, &case["manifest"])
                .expect("manifest must parse");
            assert_eq!(actual, expected, "manifest: {path}");
        }
    }
}
