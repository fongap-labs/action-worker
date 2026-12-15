//! One-way task ops Variable handoff.
//!
//! This moves one non-sensitive Cloudflare Account ID for an explicitly
//! approved source and project. It never handles task Secrets or arbitrary
//! ops Variables, and never logs the value.

use crate::policy::{PolicyError, PolicyResult};

pub const OPS_REPOSITORY: &str = "fongap-labs/internal-vault";
pub const APPROVED_PROJECTS: [&str; 4] =
    ["EngineSuite", "FongapBlog", "MarketChina", "MarketGlobal"];
pub const VARIABLE_NAME: &str = "CLOUDFLARE_ACCOUNT_ID_PRIMARY";

fn is_account_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn approved_task_ops_account_id(
    repository: &str,
    project: &str,
    from_ops: Option<&str>,
    from_job: Option<&str>,
) -> PolicyResult<Option<String>> {
    let Some(from_ops) = from_ops.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if repository != OPS_REPOSITORY || !APPROVED_PROJECTS.contains(&project) {
        return Err(PolicyError::new(
            "Task ops Variable handoff is not authorized for this source.",
            77,
        ));
    }
    if !is_account_id(from_ops) {
        return Err(PolicyError::new(
            "Approved task ops Account ID is unavailable or invalid.",
            77,
        ));
    }
    if let Some(from_job) = from_job.filter(|value| !value.is_empty()) {
        if from_job != from_ops {
            return Err(PolicyError::new(
                "Task Account ID has conflicting Variable sources.",
                77,
            ));
        }
    }
    Ok(Some(from_ops.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn a_task_imports_only_a_validated_account_id_for_its_approved_source() {
        assert_eq!(
            approved_task_ops_account_id(OPS_REPOSITORY, "EngineSuite", Some(ID), None).unwrap(),
            Some(ID.to_string())
        );
        assert_eq!(
            approved_task_ops_account_id(OPS_REPOSITORY, "EngineSuite", None, Some(ID)).unwrap(),
            None
        );
        assert_eq!(
            approved_task_ops_account_id(OPS_REPOSITORY, "EngineSuite", Some(ID), Some(ID)).unwrap(),
            Some(ID.to_string())
        );
        assert!(approved_task_ops_account_id(
            OPS_REPOSITORY,
            "EngineSuite",
            Some("invalid"),
            None
        )
        .is_err());
        assert!(approved_task_ops_account_id(
            OPS_REPOSITORY,
            "EngineSuite",
            Some(ID),
            Some("ffffffffffffffffffffffffffffffff")
        )
        .is_err());
        for (repository, project) in [
            ("fongap-labs/ai-gateway", "EngineSuite"),
            (OPS_REPOSITORY, "FongapCDN"),
            (OPS_REPOSITORY, "AdFilter"),
        ] {
            assert!(
                approved_task_ops_account_id(repository, project, Some(ID), Some("")).is_err()
            );
        }
    }
}
