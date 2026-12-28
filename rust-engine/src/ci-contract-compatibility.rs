use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;

const MAX_PAGES: usize = 5;
const MANIFEST: &str = ".github/execution-manifest.json";

#[derive(Debug, PartialEq, Eq)]
pub struct ScanResult {
    pub repositories: usize,
    pub active: usize,
    pub archived: usize,
    pub manifests: usize,
    pub incompatible: usize,
}

pub trait ReadJson {
    fn get(&self, path: &str, is_optional: bool) -> Result<Option<Value>, String>;
}

fn object(value: &Value) -> Result<&serde_json::Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| "CI compatibility inventory is malformed.".to_string())
}

fn decode_manifest(value: &Value) -> Result<Value, String> {
    let data = object(value)?;
    if data.get("encoding").and_then(Value::as_str) != Some("base64") {
        return Err("CI compatibility manifest response is invalid.".to_string());
    }
    let content = data
        .get("content")
        .and_then(Value::as_str)
        .ok_or("CI compatibility manifest response is invalid.")?;
    let compact: String = content.chars().filter(|ch| !ch.is_whitespace()).collect();
    if compact.len() > 131072 {
        return Err("CI compatibility manifest encoding is invalid.".to_string());
    }
    let bytes = STANDARD
        .decode(&compact)
        .map_err(|_| "CI compatibility manifest encoding is invalid.".to_string())?;
    if STANDARD.encode(&bytes) != compact {
        return Err("CI compatibility manifest is not canonical base64.".to_string());
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| "CI compatibility manifest is malformed.".to_string())
}

fn manifest_is_compatible(value: &Value, public_repository: bool) -> bool {
    let root = match object(value) {
        Ok(value) => value,
        Err(_) => return false,
    };
    let schema_ok = root.get("schema_version").and_then(Value::as_i64) == Some(1)
        || root.get("schema_version").and_then(Value::as_str) == Some("1");
    if !schema_ok {
        return false;
    }
    let operations = match root.get("operations").and_then(Value::as_object) {
        Some(value) => value,
        None => return false,
    };
    let jobs = match operations
        .get("ci")
        .and_then(Value::as_object)
        .and_then(|ci| ci.get("jobs"))
        .and_then(Value::as_array)
    {
        Some(value) => value,
        None => return false,
    };
    if jobs.len() > 32 {
        return false;
    }
    let mut has_linux = false;
    for job in jobs {
        let id = match job.get("id").and_then(Value::as_str) {
            Some(value) => value,
            None => return false,
        };
        if id != "linux" && id != "windows" {
            return false;
        }
        if id == "linux" {
            has_linux = true;
        }
    }
    // The public Central CI planner already supports exactly one Windows job
    // and schedules the trusted unsharded Linux fallback. This inventory checks
    // declaration compatibility only; it cannot certify product execution.
    // Private CI's Linux entrypoint requirement remains unchanged.
    let public_windows_only = public_repository
        && jobs.len() == 1
        && jobs[0].get("id").and_then(Value::as_str) == Some("windows")
        && crate::execution::parse_execution_manifest(value).is_ok();
    (!jobs.is_empty() && has_linux) || public_windows_only
}

pub fn scan(reader: &dyn ReadJson) -> Result<ScanResult, String> {
    let mut result = ScanResult {
        repositories: 0,
        active: 0,
        archived: 0,
        manifests: 0,
        incompatible: 0,
    };
    let mut seen = std::collections::HashSet::new();
    let mut expected_total: Option<u64> = None;

    for page in 1..=MAX_PAGES {
        let path = format!("installation/repositories?per_page=100&page={page}");
        let response = reader
            .get(&path, false)?
            .ok_or("CI compatibility inventory is malformed.")?;
        let response = object(&response)?;
        let entries = response
            .get("repositories")
            .and_then(Value::as_array)
            .ok_or("CI compatibility inventory pagination is invalid.")?;
        let total = response
            .get("total_count")
            .and_then(Value::as_u64)
            .ok_or("CI compatibility inventory pagination is invalid.")?;
        if let Some(expected) = expected_total {
            if expected != total {
                return Err("CI compatibility inventory changed during scan.".to_string());
            }
        }
        expected_total = Some(total);
        if entries.len() > 100 {
            return Err("CI compatibility inventory page is too large.".to_string());
        }
        for item in entries {
            let entry = object(item)?;
            let name = entry
                .get("full_name")
                .and_then(Value::as_str)
                .ok_or("CI compatibility repository metadata is invalid.")?;
            let branch = entry
                .get("default_branch")
                .and_then(Value::as_str)
                .ok_or("CI compatibility repository metadata is invalid.")?;
            if !name.starts_with("fongap-labs/")
                || name.len() <= "fongap-labs/".len()
                || !name
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '/'))
                || branch.is_empty()
                || branch.contains("..")
                || branch.chars().any(|ch| ch.is_control())
                || !entry.get("private").and_then(Value::as_bool).is_some()
                || !entry.get("archived").and_then(Value::as_bool).is_some()
                || !seen.insert(name.to_string())
            {
                return Err("CI compatibility repository metadata is invalid.".to_string());
            }
            result.repositories += 1;
            if entry.get("archived").and_then(Value::as_bool) == Some(true) {
                result.archived += 1;
                continue;
            }
            result.active += 1;
            let encoded = format!("repos/{name}/contents/{MANIFEST}?ref={branch}");
            let response = reader.get(&encoded, true)?;
            let Some(response) = response else { continue };
            result.manifests += 1;
            let public_repository = entry.get("private").and_then(Value::as_bool) == Some(false);
            match decode_manifest(&response) {
                Ok(value) if manifest_is_compatible(&value, public_repository) => {}
                _ => result.incompatible += 1,
            }
        }
        if seen.len() as u64 == total {
            return Ok(result);
        }
        if entries.len() < 100 {
            return Err("CI compatibility inventory is incomplete.".to_string());
        }
    }
    Err("CI compatibility inventory exceeded pagination budget.".to_string())
}
