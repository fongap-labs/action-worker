//! The one reviewed exception for Delta's intentionally empty, fresh history.
//!
//! This is not a general permission to rewrite main or bypass code/CI checks.

use serde_json::Value;

use crate::policy::{PolicyError, PolicyResult};

pub const DELTA_CLEAN_ROOT_SHA: &str = "96d36e875dcd24a28926b9993843ddac9ed11a8f";
pub const DELTA_CLEAN_ROOT_TREE_SHA: &str = "81ea6bd9875553526e0c808544448bd31ada1047";
pub const DELTA_REPOSITORY: &str = "fongap-labs/delta";

pub fn is_delta_clean_root_target(repository: &str, sha: &str) -> bool {
    repository == DELTA_REPOSITORY && sha == DELTA_CLEAN_ROOT_SHA
}

/// GitHub REST commits nest the tree under `commit.tree`; Git commit objects
/// expose it at the top level.
pub fn verify_delta_clean_root_commit(
    repository: &str,
    sha: &str,
    commit: &Value,
) -> PolicyResult<()> {
    if !is_delta_clean_root_target(repository, sha) || !commit.is_object() {
        return Err(PolicyError::new(
            "Delta clean-root approval is restricted to the pinned repository and SHA.",
            65,
        ));
    }
    let object = commit
        .get("commit")
        .filter(|value| value.is_object())
        .unwrap_or(commit);
    if commit.get("sha").and_then(Value::as_str) != Some(DELTA_CLEAN_ROOT_SHA)
        || commit.get("parents").and_then(Value::as_array).map(Vec::len) != Some(0)
        || object
            .get("tree")
            .and_then(|tree| tree.get("sha"))
            .and_then(Value::as_str)
            != Some(DELTA_CLEAN_ROOT_TREE_SHA)
    {
        return Err(PolicyError::new(
            "Delta clean-root commit identity, parents or tree does not match the reviewed initialization.",
            65,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_pinned_repository_sha_and_tree_are_approved() {
        let commit = json!({
            "sha": DELTA_CLEAN_ROOT_SHA,
            "parents": [],
            "commit": {"tree": {"sha": DELTA_CLEAN_ROOT_TREE_SHA}}
        });
        assert!(
            verify_delta_clean_root_commit(DELTA_REPOSITORY, DELTA_CLEAN_ROOT_SHA, &commit).is_ok()
        );
        let nested = json!({
            "sha": DELTA_CLEAN_ROOT_SHA,
            "parents": [],
            "tree": {"sha": DELTA_CLEAN_ROOT_TREE_SHA}
        });
        assert!(
            verify_delta_clean_root_commit(DELTA_REPOSITORY, DELTA_CLEAN_ROOT_SHA, &nested).is_ok()
        );
        assert!(verify_delta_clean_root_commit(
            "fongap-labs/action-worker",
            DELTA_CLEAN_ROOT_SHA,
            &commit
        )
        .is_err());
        assert!(verify_delta_clean_root_commit(
            DELTA_REPOSITORY,
            DELTA_CLEAN_ROOT_SHA,
            &json!({"sha": DELTA_CLEAN_ROOT_SHA, "parents": [{"sha": "a"}], "commit": {"tree": {"sha": DELTA_CLEAN_ROOT_TREE_SHA}}})
        )
        .is_err());
        assert!(verify_delta_clean_root_commit(
            DELTA_REPOSITORY,
            DELTA_CLEAN_ROOT_SHA,
            &json!({"sha": DELTA_CLEAN_ROOT_SHA, "parents": [], "commit": {"tree": {"sha": "b".repeat(40)}}})
        )
        .is_err());
    }
}
