//! Merge queue CI request resolution.
//!
//! The bridge payload only wakes Central CI; every identity is re-read and
//! verified before the queued combined commit is tested.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};
use crate::parse_queue_head;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeGroupCiRequest {
    pub repository: String,
    pub target_branch: String,
    pub head_ref: String,
    pub base_sha: String,
    pub head_sha: String,
    pub request_id: String,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn is_base_ancestor_comparison(value: &Value, base: &str) -> bool {
    value.get("status").and_then(Value::as_str) == Some("ahead")
        && value.get("merge_base_commit").and_then(|v| v.get("sha")).and_then(Value::as_str) == Some(base)
}

fn is_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 200
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub fn parse_merge_group_ci_request(payload: &Value) -> PolicyResult<MergeGroupCiRequest> {
    if !payload.is_object() || text(payload, "schema_version") != "1" {
        return Err(PolicyError::new("Unsupported merge group CI request.", 64));
    }
    let repository = text(payload, "repository");
    let head_ref = text(payload, "head_ref");
    let head_sha = text(payload, "head_sha");
    let base_sha = text(payload, "merge_group_base_sha");
    let request_id = text(payload, "request_id");
    let target_branch = parse_queue_head(head_ref)
        .map(|queue| queue.target_branch.to_string())
        .unwrap_or_default();
    if !crate::is_repository_name(repository)
        || repository
            .split('/')
            .any(|segment| segment == "." || segment == "..")
    {
        return Err(PolicyError::new(
            "Invalid merge group CI repository.",
            64,
        ));
    }
    if target_branch.is_empty() || text(payload, "target_branch") != target_branch
        || !crate::is_queue_branch(repository, &target_branch) {
        return Err(PolicyError::new(
            "Merge group head_ref does not match its target branch.",
            64,
        ));
    }
    if !is_sha(head_sha) || !is_sha(base_sha) || head_sha == base_sha {
        return Err(PolicyError::new(
            "Merge group CI requires distinct full base and head SHAs.",
            64,
        ));
    }
    if !is_request_id(request_id) {
        return Err(PolicyError::new(
            "Invalid merge group CI request_id.",
            64,
        ));
    }
    Ok(MergeGroupCiRequest {
        repository: repository.to_string(),
        target_branch,
        head_ref: head_ref.to_string(),
        base_sha: base_sha.to_string(),
        head_sha: head_sha.to_string(),
        request_id: request_id.to_string(),
    })
}

fn read_queue_head(
    get: &mut dyn FnMut(&str) -> Result<Option<Value>, String>,
    path: &str,
    head_ref: &str,
) -> Result<String, String> {
    let reference = get(path)?;
    let Some(reference) = reference else {
        return Ok(String::new());
    };
    if reference.get("ref").and_then(Value::as_str) != Some(head_ref)
        || reference
            .get("object")
            .and_then(|object| object.get("type"))
            .and_then(Value::as_str)
            != Some("commit")
    {
        return Ok(String::new());
    }
    Ok(reference
        .get("object")
        .and_then(|object| object.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string())
}

/// True only while the queue ref still points at the exact combined commit
/// built on the given base.
pub fn verify_live_merge_group(
    get: &mut dyn FnMut(&str) -> Result<Option<Value>, String>,
    request: &MergeGroupCiRequest,
) -> Result<bool, String> {
    let prefix = format!("repos/{}", request.repository);
    let ref_path = format!(
        "{prefix}/git/ref/{}",
        request.head_ref.strip_prefix("refs/").unwrap_or(&request.head_ref)
    );
    if read_queue_head(get, &ref_path, &request.head_ref)? != request.head_sha {
        return Ok(false);
    }
    let commit = get(&format!("{prefix}/git/commits/{}", request.head_sha))?;
    let Some(commit) = commit else {
        return Ok(false);
    };
    let parents = commit.get("parents").and_then(Value::as_array);
    let first = parents.and_then(|items| items.first()).and_then(|parent| parent.get("sha"))
        .and_then(Value::as_str).unwrap_or("");
    let mut valid = commit.get("sha").and_then(Value::as_str) == Some(&request.head_sha)
        && parents.is_some_and(|items| (1..=2).contains(&items.len()))
        && is_sha(first);
    if valid && first != request.base_sha {
        valid = parents.is_some_and(|items| items.len() == 2)
            && get(&format!("{prefix}/compare/{}...{first}", request.base_sha))?
                .is_some_and(|comparison| is_base_ancestor_comparison(&comparison, &request.base_sha));
    }
    if !valid {
        return Ok(false);
    }
    // A rebuild between the reads replaces the ref; the pinned commit must still be queued.
    Ok(read_queue_head(get, &ref_path, &request.head_ref)? == request.head_sha)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const PR_HEAD: &str = "cccccccccccccccccccccccccccccccccccccccc";

    fn head_ref(branch: &str) -> String {
        format!("refs/heads/gh-readonly-queue/{branch}/pr-638-{PR_HEAD}")
    }

    fn payload() -> Value {
        json!({
            "schema_version": "1",
            "request_id": "queue-1-42-1",
            "repository": "fongap-labs/ai-gateway",
            "target_branch": "next",
            "head_ref": head_ref("next"),
            "head_sha": HEAD,
            "merge_group_base_sha": BASE
        })
    }

    #[test]
    fn requests_bind_repository_queue_ref_base_and_combined_commit() {
        let request = parse_merge_group_ci_request(&payload()).unwrap();
        assert_eq!(request.target_branch, "next");
        assert_eq!(request.head_ref, head_ref("next"));
        let mut beta = payload();
        beta["target_branch"] = json!("next");
        beta["head_ref"] = json!(head_ref("next"));
        assert_eq!(
            parse_merge_group_ci_request(&beta).unwrap().target_branch,
            "next"
        );
        for changed in [
            json!({"schema_version": "2"}),
            json!({"target_branch": "main"}),
            json!({"head_ref": "refs/heads/feature/x"}),
            json!({"head_ref": format!("refs/heads/gh-readonly-queue/release/pr-638-{PR_HEAD}")}),
            json!({"head_sha": BASE}),
            json!({"merge_group_base_sha": "abc"}),
            json!({"repository": "fongap-labs/.."}),
            json!({"request_id": ""}),
        ] {
            let mut candidate = payload();
            if let (Some(target), Some(extra)) = (candidate.as_object_mut(), changed.as_object()) {
                for (key, item) in extra {
                    target.insert(key.clone(), item.clone());
                }
            }
            assert!(parse_merge_group_ci_request(&candidate).is_err(), "{changed}");
        }
        assert!(parse_merge_group_ci_request(&Value::Null).is_err());
    }

    #[test]
    fn live_queue_must_point_at_the_combined_commit() {
        let request = parse_merge_group_ci_request(&payload()).unwrap();
        let ref_path = format!(
            "repos/fongap-labs/ai-gateway/git/ref/heads/gh-readonly-queue/next/pr-638-{PR_HEAD}"
        );
        let commit_path = format!("repos/fongap-labs/ai-gateway/git/commits/{HEAD}");
        let live = |reference: Value, commit: Value| {
            let mut responses = std::collections::BTreeMap::new();
            responses.insert(ref_path.clone(), reference);
            responses.insert(commit_path.clone(), commit);
            move |path: &str| Ok(responses.get(path).cloned())
        };
        let reference = json!({"ref": head_ref("next"), "object": {"type": "commit", "sha": HEAD}});
        let commit = json!({"sha": HEAD, "parents": [{"sha": BASE}]});
        assert!(verify_live_merge_group(&mut live(reference.clone(), commit.clone()), &request).unwrap());
        // A later entry of a multi-PR queue is built on the previous entry.
        let later = json!({"sha": HEAD, "parents": [{"sha": BASE}, {"sha": PR_HEAD}]});
        assert!(verify_live_merge_group(&mut live(reference.clone(), later), &request).unwrap());
        for (reference, commit) in [
            (json!({"ref": head_ref("next"), "object": {"type": "commit", "sha": "e".repeat(40)}}), commit.clone()),
            (json!({"ref": head_ref("next"), "object": {"type": "tag", "sha": HEAD}}), commit.clone()),
            (reference.clone(), json!({"sha": HEAD, "parents": [{"sha": "f".repeat(40)}]})),
            (reference.clone(), json!({"sha": HEAD, "parents": []})),
        ] {
            assert!(!verify_live_merge_group(&mut live(reference, commit), &request).unwrap());
        }
        // The ref is read again after the commit; a rebuild invalidates the request.
        let mut reads = 0;
        let rebuilt_sha = "e".repeat(40);
        let mut rebuilt = |path: &str| {
            if path == ref_path {
                reads += 1;
                return Ok(Some(json!({
                    "ref": head_ref("next"),
                    "object": {"type": "commit", "sha": if reads == 1 { HEAD } else { rebuilt_sha.as_str() }}
                })));
            }
            Ok(Some(commit.clone()))
        };
        assert!(!verify_live_merge_group(&mut rebuilt, &request).unwrap());
    }

    #[test]
    fn later_queue_entry_requires_the_base_to_be_an_ancestor() {
        let request = parse_merge_group_ci_request(&payload()).unwrap();
        let previous = "e".repeat(40);
        let reference = json!({"ref": head_ref("next"), "object": {"type": "commit", "sha": HEAD}});
        let commit = json!({"sha": HEAD, "parents": [{"sha": previous}, {"sha": PR_HEAD}]});
        for (status, ancestor, expected) in [("ahead", BASE, true), ("diverged", BASE, false), ("ahead", PR_HEAD, false)] {
            let mut read = |path: &str| Ok(if path.contains("/git/ref/") {
                Some(reference.clone())
            } else if path.contains("/git/commits/") {
                Some(commit.clone())
            } else if path.ends_with(&format!("/compare/{BASE}...{previous}")) {
                Some(json!({"status": status, "merge_base_commit": {"sha": ancestor}}))
            } else { None });
            assert_eq!(verify_live_merge_group(&mut read, &request).unwrap(), expected);
        }
    }
}
