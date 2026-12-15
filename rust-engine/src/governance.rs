//! PR governance evidence verification.
//!
//! The live pull request, its immutable merge snapshot, and the signed CI
//! evidence must all describe the same head before a governance receipt is
//! issued.

use serde_json::Value;

use crate::ci_evidence::{
    has_verified_ci_evidence, GateContract, VerifiedCiEvidenceOptions,
};
use crate::ci_scope::{
    next_governance_receipt, pr_ci_scope_description, read_current_pr_ci_scope,
};
use crate::github::GithubRead;
use crate::policy::{branch_names, pr_title_fingerprint, PolicyError, PolicyResult};
use crate::status::StatusAuthority;

#[allow(clippy::too_many_arguments)]
pub fn verify_dev_governance(
    reader: &dyn GithubRead,
    inputs: &GovernanceInputs,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    security_policy: &Value,
    bridge_template: &str,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<String> {
    let development = branch_names(branch_policy)?.development;
    let scope = read_current_pr_ci_scope(
        reader,
        &inputs.repository,
        inputs.pr_number,
        &inputs.head_sha,
        &development,
        branch_policy,
    )?
    .ok_or_else(|| PolicyError::new("Dev governance base or merge snapshot changed.", 75))?;
    if scope.base_sha != inputs.base_sha {
        return Err(PolicyError::new(
            "Dev governance base or merge snapshot changed.",
            75,
        ));
    }
    let pull = read(
        reader,
        &format!("repos/{}/pulls/{}", inputs.repository, inputs.pr_number),
    )?;
    let base = pull.get("base").unwrap_or(&Value::Null);
    let base_repo = base.get("repo").unwrap_or(&Value::Null);
    let is_private = base_repo.get("private").and_then(Value::as_bool);
    if !pull.is_object()
        || is_private.is_none()
        || pr_title_fingerprint(&title_of(&pull)) != inputs.title_fingerprint
    {
        return Err(PolicyError::new(
            "Dev governance repository or title changed.",
            75,
        ));
    }
    if is_private == Some(true)
        && !crate::private_ci::has_admitted_private_dev_ci(
            reader,
            &inputs.repository,
            inputs.pr_number,
            &scope.base_sha,
            &scope.head_sha,
            branch_policy,
            security_policy,
            bridge_template,
        )
    {
        return Err(PolicyError::new(
            "Private dev governance requires an approved source-owned CI caller.",
            75,
        ));
    }
    let statuses = read(
        reader,
        &format!(
            "repos/{}/commits/{}/status",
            inputs.repository, inputs.head_sha
        ),
    )?;
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = VerifiedCiEvidenceOptions {
        control_repository: &inputs.control_repository,
        target_repository: &inputs.repository,
        target_sha: &inputs.head_sha,
        expected_pr_scope: Some(&scope),
        expected_merge_group_scope: None,
        approved_status_fingerprint: None,
        workflow_paths: &workflow_paths,
        run_attempts: 12,
        status_attempts: 1,
        retry_delay_ms: 5_000,
        trace: &crate::ci_evidence::NoTrace,
    };
    if !has_verified_ci_evidence(
        reader,
        &statuses,
        &options,
        contract,
        branch_policy,
        authority,
        wait,
    )? {
        return Err(PolicyError::new(
            "Dev governance lacks matching signed CI evidence.",
            75,
        ));
    }
    let current = read_current_pr_ci_scope(
        reader,
        &inputs.repository,
        inputs.pr_number,
        &inputs.head_sha,
        &development,
        branch_policy,
    )?
    .ok_or_else(|| PolicyError::new("Dev governance scope changed during verification.", 75))?;
    if pr_ci_scope_description(&current, branch_policy)?
        != pr_ci_scope_description(&scope, branch_policy)?
    {
        return Err(PolicyError::new(
            "Dev governance scope changed during verification.",
            75,
        ));
    }
    crate::ci_scope::dev_governance_receipt(&scope, &inputs.title_fingerprint, branch_policy)
}

pub struct GovernanceInputs {
    pub repository: String,
    pub pr_number: u64,
    pub head_sha: String,
    pub base_sha: String,
    pub title_fingerprint: String,
    pub control_repository: String,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn read(reader: &dyn GithubRead, path: &str) -> PolicyResult<Value> {
    reader
        .get(path)
        .map_err(|error| PolicyError::new(error.message, 75))
}

fn title_of(pull: &Value) -> String {
    text(pull, "title").replace(['\r', '\n'], " ")
}

pub fn verify_next_governance(
    reader: &dyn GithubRead,
    inputs: &GovernanceInputs,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<String> {
    let beta = branch_names(branch_policy)?.beta;
    let scope = read_current_pr_ci_scope(
        reader,
        &inputs.repository,
        inputs.pr_number,
        &inputs.head_sha,
        &beta,
        branch_policy,
    )?
    .ok_or_else(|| PolicyError::new("Next governance base or merge snapshot changed.", 75))?;
    if scope.base_sha != inputs.base_sha {
        return Err(PolicyError::new(
            "Next governance base or merge snapshot changed.",
            75,
        ));
    }
    let pull = read(
        reader,
        &format!("repos/{}/pulls/{}", inputs.repository, inputs.pr_number),
    )?;
    let base = pull.get("base").unwrap_or(&Value::Null);
    let head = pull.get("head").unwrap_or(&Value::Null);
    let valid = pull.is_object()
        && pull.get("number").and_then(Value::as_f64) == Some(inputs.pr_number as f64)
        && text(&pull, "state") == "open"
        && pull.get("merged").and_then(Value::as_bool) == Some(false)
        && pull.get("draft").and_then(Value::as_bool) == Some(false)
        && base.is_object()
        && base.get("repo").is_some_and(Value::is_object)
        && text(base.get("repo").unwrap_or(&Value::Null), "full_name") == inputs.repository
        && base.get("repo").and_then(|repo| repo.get("private")).and_then(Value::as_bool)
            == Some(false)
        && text(base, "ref") == beta
        && text(base, "sha") == inputs.base_sha
        && text(head.get("repo").unwrap_or(&Value::Null), "full_name") == inputs.repository
        && text(head, "sha") == inputs.head_sha
        && pr_title_fingerprint(&title_of(&pull)) == inputs.title_fingerprint;
    if !valid {
        return Err(PolicyError::new(
            "Next governance repository, PR, or title changed.",
            75,
        ));
    }
    let statuses = read(
        reader,
        &format!(
            "repos/{}/commits/{}/status",
            inputs.repository, inputs.head_sha
        ),
    )?;
    let workflow_paths = contract
        .trusted_workflows
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let options = VerifiedCiEvidenceOptions {
        control_repository: &inputs.control_repository,
        target_repository: &inputs.repository,
        target_sha: &inputs.head_sha,
        expected_pr_scope: Some(&scope),
        expected_merge_group_scope: None,
        approved_status_fingerprint: None,
        workflow_paths: &workflow_paths,
        run_attempts: 12,
        status_attempts: 1,
        retry_delay_ms: 5_000,
        trace: &crate::ci_evidence::NoTrace,
    };
    if !has_verified_ci_evidence(
        reader,
        &statuses,
        &options,
        contract,
        branch_policy,
        authority,
        wait,
    )? {
        return Err(PolicyError::new(
            "Next governance lacks matching signed CI evidence.",
            75,
        ));
    }
    let current = read_current_pr_ci_scope(
        reader,
        &inputs.repository,
        inputs.pr_number,
        &inputs.head_sha,
        &beta,
        branch_policy,
    )?
    .ok_or_else(|| PolicyError::new("Next governance scope changed during verification.", 75))?;
    if pr_ci_scope_description(&current, branch_policy)?
        != pr_ci_scope_description(&scope, branch_policy)?
    {
        return Err(PolicyError::new(
            "Next governance scope changed during verification.",
            75,
        ));
    }
    next_governance_receipt(&scope, &inputs.title_fingerprint, branch_policy)
}

pub struct RoutingReader<'a> {
    pub control: &'a dyn GithubRead,
    pub status: &'a dyn GithubRead,
}

impl GithubRead for RoutingReader<'_> {
    fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
        let pattern = regex::Regex::new(
            r"^repos/[^/]+/[^/]+/(?:statuses/[^/?]+|commits/[^/?]+/status(?:es)?)(?:\?|$)",
        )
        .expect("status path");
        if pattern.is_match(path) {
            self.status.get(path)
        } else {
            self.control.get(path)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::{GithubError, GithubRead};
    use serde_json::json;

    struct FakeReader(std::collections::BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, GithubError> {
            self.0.get(path).cloned().ok_or_else(|| GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    #[test]
    fn status_paths_route_to_the_status_credential() {
        let control = FakeReader(std::collections::BTreeMap::from([(
            "repos/a/b/pulls/1".to_string(),
            json!({"from": "control"}),
        )]));
        let status = FakeReader(std::collections::BTreeMap::from([(
            "repos/a/b/commits/abc/status".to_string(),
            json!({"from": "status"}),
        )]));
        let routing = RoutingReader {
            control: &control,
            status: &status,
        };
        assert_eq!(routing.get("repos/a/b/pulls/1").unwrap()["from"], "control");
        assert_eq!(
            routing.get("repos/a/b/commits/abc/status").unwrap()["from"],
            "status"
        );
    }

    #[test]
    fn next_governance_rejects_a_closed_pull_request_before_evidence() {
        let repository = "fongap-labs/action-worker";
        let base = "a".repeat(40);
        let head = "b".repeat(40);
        let merge = "c".repeat(40);
        let responses = std::collections::BTreeMap::from([
            (
                format!("repos/{repository}/pulls/7"),
                json!({"state": "closed", "base": {"ref": "next", "repo": {"full_name": repository}}, "head": {"ref": "feat/x", "sha": head}}),
            ),
            (
                format!("repos/{repository}/branches/next"),
                json!({"commit": {"sha": base}}),
            ),
            (
                format!("repos/{repository}/git/ref/pull/7/merge"),
                json!({"object": {"sha": merge}}),
            ),
            (
                format!("repos/{repository}/git/commits/{merge}"),
                json!({"sha": merge, "parents": [{"sha": base}, {"sha": head}]}),
            ),
        ]);
        let policy: Value = serde_json::from_str(
            &std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../policies/rulesets.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let contract = GateContract::default();
        let authority = StatusAuthority::new(
            crate::status::Migration::from_policy(&json!({
                "schema_version": 1,
                "recorded_before": "2020-01-01T00:00:00Z",
                "fingerprints": []
            }))
            .unwrap(),
            None,
        );
        let inputs = GovernanceInputs {
            repository: repository.to_string(),
            pr_number: 7,
            head_sha: head,
            base_sha: base,
            title_fingerprint: "d".repeat(64),
            control_repository: repository.to_string(),
        };
        assert!(verify_next_governance(
            &FakeReader(responses),
            &inputs,
            &contract,
            &policy,
            &authority,
            &mut |_| {}
        )
        .is_err());
    }
}

