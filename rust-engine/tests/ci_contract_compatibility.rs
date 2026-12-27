use aw_engine::ci_contract_compatibility::{scan, ReadJson, ScanResult};
use serde_json::{json, Value};
use std::cell::Cell;
use std::collections::HashMap;

struct Fixture {
    repositories: Value,
    manifests: HashMap<String, Option<Value>>,
}

impl ReadJson for Fixture {
    fn get(&self, path: &str, _optional: bool) -> Result<Option<Value>, String> {
        if path.starts_with("installation/repositories") {
            return Ok(Some(self.repositories.clone()));
        }
        let name = path
            .strip_prefix("repos/")
            .and_then(|rest| {
                let mut parts = rest.split('/');
                Some(format!("{}/{}", parts.next()?, parts.next()?))
            })
            .unwrap_or_default();
        Ok(self.manifests.get(&name).cloned().flatten())
    }
}

fn fixture(manifests: HashMap<String, Option<Value>>) -> Fixture {
    Fixture {
        repositories: json!({
            "total_count": 3,
            "repositories": [
                { "full_name": "fongap-labs/public-app", "default_branch": "main", "private": false, "archived": false },
                { "full_name": "fongap-labs/private-app", "default_branch": "main", "private": true, "archived": false },
                { "full_name": "fongap-labs/archived-app", "default_branch": "main", "private": true, "archived": true }
            ]
        }),
        manifests,
    }
}

fn encode(manifest: Value) -> Value {
    let bytes = serde_json::to_vec(&manifest).expect("manifest");
    json!({
        "encoding": "base64",
        "content": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
    })
}

fn compatible() -> Value {
    json!({
        "schema_version": "1",
        "operations": { "ci": { "jobs": [
            { "id": "linux", "runner_profile": "linux-standard", "command": ["./test.sh"], "timeout_minutes": 10, "capability_requests": [] }
        ] } }
    })
}

#[test]
fn compatibility_inventory_counts_all_authorized_repositories() {
    let mut manifests = HashMap::new();
    manifests.insert(
        "fongap-labs/public-app".to_string(),
        Some(encode(compatible())),
    );
    manifests.insert(
        "fongap-labs/private-app".to_string(),
        Some(encode(compatible())),
    );
    let result = scan(&fixture(manifests)).expect("scan");
    assert_eq!(
        result,
        ScanResult {
            repositories: 3,
            active: 2,
            archived: 1,
            manifests: 2,
            incompatible: 0,
            maintenance_only: 0,
        }
    );
}

#[test]
fn unsupported_downstream_jobs_block_compatibility() {
    let mut manifests = HashMap::new();
    manifests.insert(
        "fongap-labs/private-app".to_string(),
        Some(encode(json!({
            "schema_version": "1",
            "operations": { "ci": { "jobs": [
                { "id": "linux", "runner_profile": "linux-standard", "command": ["./test.sh"], "timeout_minutes": 10, "capability_requests": [] },
                { "id": "security-regression", "runner_profile": "linux-standard", "command": ["./test.sh"], "timeout_minutes": 10, "capability_requests": [] }
            ] } }
        }))),
    );
    assert_eq!(scan(&fixture(manifests)).expect("scan").incompatible, 1);
}

#[test]
fn missing_manifest_keeps_default_linux_and_invalid_manifest_is_incompatible() {
    let absent = scan(&fixture(HashMap::new())).expect("scan");
    assert_eq!(absent.manifests, 0);
    assert_eq!(absent.incompatible, 0);

    let mut manifests = HashMap::new();
    manifests.insert(
        "fongap-labs/private-app".to_string(),
        Some(json!({ "encoding": "base64", "content": "%%%" })),
    );
    assert_eq!(scan(&fixture(manifests)).expect("scan").incompatible, 1);
}

struct FailingReader;

impl ReadJson for FailingReader {
    fn get(&self, _path: &str, _optional: bool) -> Result<Option<Value>, String> {
        Err("403".to_string())
    }
}

#[test]
fn partial_inventory_duplicate_identity_and_unreadable_contents_fail_closed() {
    let partial = Fixture {
        repositories: json!({ "total_count": 3, "repositories": [] }),
        manifests: HashMap::new(),
    };
    assert!(scan(&partial).unwrap_err().contains("incomplete"));

    let repository =
        json!({ "full_name": "fongap-labs/public-app", "default_branch": "main", "private": false, "archived": false });
    let duplicate = Fixture {
        repositories: json!({ "total_count": 1, "repositories": [repository.clone(), repository] }),
        manifests: HashMap::new(),
    };
    assert!(scan(&duplicate).unwrap_err().contains("invalid"));

    assert!(scan(&FailingReader).unwrap_err().contains("403"));
}

struct ChangingInventory {
    page: Cell<usize>,
}

impl ReadJson for ChangingInventory {
    fn get(&self, path: &str, _optional: bool) -> Result<Option<Value>, String> {
        if !path.starts_with("installation/repositories") {
            return Ok(None);
        }
        let page = self.page.get() + 1;
        self.page.set(page);
        let total_count = if page == 1 { 101 } else { 99 };
        let repositories: Vec<Value> = (0..100)
            .map(|index| {
                json!({
                    "full_name": format!("fongap-labs/repo-{index}"),
                    "default_branch": "main",
                    "private": true,
                    "archived": true
                })
            })
            .collect();
        Ok(Some(json!({ "total_count": total_count, "repositories": repositories })))
    }
}

#[test]
fn truncated_or_inconsistent_pagination_never_reports_success() {
    let reader = ChangingInventory { page: Cell::new(0) };
    assert!(scan(&reader).unwrap_err().contains("changed"));
}

// The actual reviewed #555 manifest bytes, including the final newline.
const DELTA_APPROVED_MANIFEST: &str = r#"{
  "schema_version": "1",
  "operations": {
    "ci": {
      "jobs": [
        {
          "id": "windows",
          "runner_profile": "windows-standard",
          "command": [
            "pwsh",
            "-NoProfile",
            "-File",
            "{central_root}/tests/packs/delta/windows-desktop-ci.ps1",
            "-TargetRoot",
            "{target_root}"
          ],
          "timeout_minutes": 90,
          "capability_requests": [
            "source.read"
          ]
        }
      ]
    }
  }
}
"#;

fn reviewed_delta_fixture(name: &str, private: bool, response: Value) -> Fixture {
    Fixture {
        repositories: json!({
            "total_count": 1,
            "repositories": [{
                "full_name": name, "default_branch": "product", "private": private, "archived": false
            }]
        }),
        manifests: HashMap::from([(name.to_string(), Some(response))]),
    }
}

fn reviewed_delta_response() -> Value {
    json!({
        "type": "file",
        "sha": "3b89571da878bbd35a31f57fb67d1bc70e816a54",
        "encoding": "base64",
        "content": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, DELTA_APPROVED_MANIFEST)
    })
}

#[test]
fn reviewed_delta_manifest_is_classified_as_maintenance_not_product_acceptance() {
    let result = scan(&reviewed_delta_fixture(
        "fongap-labs/delta",
        false,
        reviewed_delta_response(),
    ))
    .expect("scan");
    assert_eq!(result.incompatible, 0);
    assert_eq!(result.maintenance_only, 1);

    // Product and private CI still require real Linux CI.
    let manifest: Value = serde_json::from_str(DELTA_APPROVED_MANIFEST).unwrap();
    assert!(aw_engine::execution::resolve_linux_shards(&manifest).is_err());
    assert!(aw_engine::execution::inspect_private_ci_plan(Some(&manifest), true).is_err());
}

#[test]
fn maintenance_classification_rejects_other_repos_private_and_modified_blobs() {
    let assert_rejected = |name: &str, private: bool, response: Value| {
        let result = scan(&reviewed_delta_fixture(name, private, response)).expect("scan");
        assert_eq!(result.incompatible, 1);
        assert_eq!(result.maintenance_only, 0);
    };
    assert_rejected("fongap-labs/other", false, reviewed_delta_response());
    assert_rejected("fongap-labs/delta", true, reviewed_delta_response());
    let mut changed_sha = reviewed_delta_response();
    changed_sha["sha"] = json!("a".repeat(40));
    assert_rejected("fongap-labs/delta", false, changed_sha);
    let mut changed_type = reviewed_delta_response();
    changed_type["type"] = json!("symlink");
    assert_rejected("fongap-labs/delta", false, changed_type);
    let mut changed_bytes = reviewed_delta_response();
    let changed = DELTA_APPROVED_MANIFEST.replace("90", "91");
    changed_bytes["content"] = json!(base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        changed,
    ));
    assert_rejected("fongap-labs/delta", false, changed_bytes);
    // A normal valid Linux manifest automatically exits the maintenance classification.
    let result = scan(&reviewed_delta_fixture("fongap-labs/delta", false, encode(compatible())))
        .expect("scan");
    assert_eq!(result.incompatible, 0);
    assert_eq!(result.maintenance_only, 0);
}
