use aw_engine::ci_contract_compatibility::{scan, ReadJson, ScanResult};
use serde_json::{json, Value};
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
