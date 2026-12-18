use std::fs;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn release_route_command_uses_the_declared_policy() {
    let unique = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let path = std::env::temp_dir().join(format!("aw-release-route-{unique}.json"));
    fs::write(&path, r#"{
        "schema_version": 2,
        "repositories": {"owner/repo": {
            "release_key": "repo",
            "default_branch": "trunk",
            "governed_branches": {
                "trunk": {"line_id": "trunk", "release_id": "repo", "channels": ["stable", "beta"], "ruleset": {"name": "Protect trunk", "template": "protected"}},
                "preview": {"line_id": "preview", "release_id": "repo-preview", "channels": ["beta"], "ruleset": {"name": "Protect preview", "template": "protected"}}
            }
        }},
        "release_routes": {"owner/repo": {
            "trunk": {
                "stable": {"min_inclusive": "1.0.0", "max_exclusive": "2.0.0"},
                "beta": {"min_inclusive": "2.0.0", "max_exclusive": "3.0.0"}
            },
            "preview": {"beta": null}
        }}
    }"#).unwrap();
    for (branch, version, expected) in [
        ("trunk", "1.2.3", 0),
        ("trunk", "2.5.0-beta.1", 0),
        ("preview", "2.0.0-beta.1", 0),
        ("trunk", "2.0.0", 65),
        ("unknown", "1.2.3", 65),
    ] {
        let result = Command::new(env!("CARGO_BIN_EXE_aw-engine"))
            .arg("validate-release-route").arg(&path).args(["owner/repo", branch, version])
            .output().unwrap();
        assert_eq!(result.status.code(), Some(expected), "{branch} {version}: {}", String::from_utf8_lossy(&result.stderr));
    }
    fs::remove_file(path).unwrap();
}
