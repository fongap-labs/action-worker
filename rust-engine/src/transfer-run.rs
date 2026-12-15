//! Prepare stage of the transfer execution state machine.

use serde_json::Value;

use crate::approval::{assert_automatic_bootstrap_transfer_authorization, assert_manual_branch_authorization, BRANCH_AUTHORIZATION_WORKFLOW};
use crate::ci_evidence::GateContract;
use crate::ci_scope::PrCiScope;
use crate::github::GithubRead;
use crate::policy::{branch_names, PolicyError, PolicyResult};
use crate::status::StatusAuthority;
use crate::transfer::{
    parse_transfer_execution_environment, assert_transfer_compare,
    assert_transfer_ready, is_automatic_bootstrap_transfer_invocation,
    require_equivalent_transfer_snapshot, TransferExecutionEnvironment,
};
use crate::transfer_intent::{
    create_staged_transfer, read_transfer_plan, TransferIntent, TransferPublisher, TransferReadPlan,
    TransferWriter,
};

#[derive(Debug, Clone, Default)]
pub struct TransferAuthorization {
    pub mode: String,
    pub pr_number: u64,
    pub source_sha: String,
    pub promotion_path: String,
    pub request_id: String,
    pub authorization_run_id: u64,
    pub authorization_run_attempt: u64,
    pub dispatch_run_id: u64,
    pub dispatch_run_attempt: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransferPrepareDecision {
    CheckOnly(String),
    Noop,
    PrivateBootstrap(Vec<String>),
    Authorized {
        scope: PrCiScope,
        title: String,
        title_fingerprint: String,
        staging_ref: String,
        original_pr: u64,
        original_head: String,
        original_snapshot: String,
    },
}

enum Original<'a> {
    Scope(&'a PrCiScope),
    Intent(&'a TransferIntent),
}

impl Original<'_> {
    fn base_sha(&self) -> &str {
        match self {
            Original::Scope(scope) => &scope.base_sha,
            Original::Intent(intent) => &intent.base_sha,
        }
    }

    fn target_branch(&self) -> &str {
        match self {
            Original::Scope(scope) => &scope.target_branch,
            Original::Intent(intent) => &intent.target_branch,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn prepare_transfer(
    reader: &dyn GithubRead,
    writer: TransferWriter<'_>,
    publish: TransferPublisher<'_>,
    policy: &Value,
    branch_policy: &Value,
    contract: &GateContract,
    authority: &StatusAuthority,
    approved_template: &str,
    values: &std::collections::BTreeMap<String, String>,
    authorization: &TransferAuthorization,
    _run_url: &str,
    control_repository: &str,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<TransferPrepareDecision> {
    let names = branch_names(branch_policy)?;
    let environment: TransferExecutionEnvironment =
        parse_transfer_execution_environment("prepare", values, &names.stable)?;
    if authorization.mode == "automatic-bootstrap-transfer" {
        let event = values.get("GITHUB_EVENT_NAME").cloned().unwrap_or_default();
        if !is_automatic_bootstrap_transfer_invocation(
            &event,
            authorization.dispatch_run_id,
            authorization.dispatch_run_attempt,
            authorization.authorization_run_attempt,
        ) {
            return Err(PolicyError::new(
                "Automatic transfer requires an exact bootstrap request.",
                75,
            ));
        }
        assert_automatic_bootstrap_transfer_authorization(
            reader,
            control_repository,
            &environment.repository,
            authorization.pr_number,
            &authorization.source_sha,
            &authorization.promotion_path,
            &authorization.request_id,
            authorization.authorization_run_id,
            authorization.authorization_run_attempt,
            authorization.dispatch_run_id,
            authorization.dispatch_run_attempt,
            branch_policy,
        )?;
    } else if authorization.mode == "manual" {
        assert_manual_branch_authorization(
            reader,
            control_repository,
            &environment.repository,
            authorization.authorization_run_id,
            authorization.authorization_run_attempt,
            false,
            BRANCH_AUTHORIZATION_WORKFLOW,
            &names.stable,
        )?;
    } else {
        return Err(PolicyError::new(
            "Unsupported branch authorization mode.",
            65,
        ));
    }
    let repository_metadata = reader
        .get(&format!("repos/{}", environment.repository))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let private = repository_metadata.get("private").and_then(Value::as_bool);
    if !repository_metadata.is_object()
        || private.is_none()
        || repository_metadata.get("default_branch").and_then(Value::as_str)
            != Some(names.stable.as_str())
        || repository_metadata.get("full_name").and_then(Value::as_str)
            != Some(environment.repository.as_str())
        || environment.repository == control_repository
    {
        return Err(PolicyError::new(
            "Transfer execution requires a protected downstream repository with known visibility.",
            75,
        ));
    }
    let grants = policy;
    if !crate::dev_write::dev_merge_policy_enabled(
        branch_policy,
        &environment.repository,
        control_repository,
        grants,
        contract,
    )? {
        return Err(PolicyError::new(
            "Both managed branches must have enabled strict protected merge policy.",
            75,
        ));
    }
    let is_private_bootstrap = private == Some(true);
    let stable_queue =
        crate::repository_settings::merge_queue_rule(branch_policy, &environment.repository, &names.stable, grants)?;
    let development_queue =
        crate::repository_settings::dev_merge_queue_rule(branch_policy, &environment.repository, grants)?;
    crate::repository_settings::require_live_protection(
        reader,
        &environment.repository,
        control_repository,
        is_private_bootstrap,
        stable_queue.as_ref(),
        development_queue.as_ref(),
        contract,
        branch_policy,
    )?;
    let original_pr = if environment.staging_ref.is_empty() {
        environment.pr_number
    } else {
        values
            .get("TRANSFER_ORIGINAL_PR")
            .and_then(|value| value.parse().ok())
            .unwrap_or(0)
    };
    let original_head = if environment.staging_ref.is_empty() {
        environment.head_sha.clone()
    } else {
        values.get("TRANSFER_ORIGINAL_HEAD").cloned().unwrap_or_default()
    };
    let original_snapshot = if environment.staging_ref.is_empty() {
        environment.snapshot.clone()
    } else {
        values
            .get("TRANSFER_ORIGINAL_SNAPSHOT")
            .cloned()
            .unwrap_or_default()
    };
    let title_fingerprint = values
        .get("TRANSFER_TITLE_FINGERPRINT")
        .cloned()
        .unwrap_or_default();
    if crate::transfer::resolve_transfer_pr_number(reader, &environment.repository, original_pr, branch_policy)?
        != original_pr
    {
        return Err(PolicyError::new(
            "Transfer must use the locked original PR number.",
            75,
        ));
    }
    let promotion = if environment.promotion_path.is_empty() {
        None
    } else {
        Some(environment.promotion_path.as_str())
    };
    let require_original_plan = |expected_title: &str| -> PolicyResult<TransferReadPlan> {
        let plan = read_transfer_plan(
            reader,
            &environment.repository,
            original_pr,
            &original_head,
            promotion,
            branch_policy,
            approved_template,
        )?;
        if plan.description(branch_policy)? != original_snapshot
            || (!expected_title.is_empty()
                && crate::policy::pr_title_fingerprint(plan.title()) != expected_title)
        {
            return Err(PolicyError::new(
                "Original transfer intent or title changed; authorize again.",
                75,
            ));
        }
        Ok(plan)
    };
    let plan = require_original_plan(&title_fingerprint)?;
    let original_title = plan.title().to_string();
    if is_private_bootstrap {
        let allowed = matches!(&plan, TransferReadPlan::Direct { .. })
            || matches!(&plan, TransferReadPlan::Staged { intent, .. } if matches!(intent.mode.as_str(), "source-tree" | "private-docs-tree"));
        if !allowed {
            return Err(PolicyError::new(
                "Private bootstrap requires an exact approved source tree.",
                75,
            ));
        }
    }
    let original = match &plan {
        TransferReadPlan::Direct { scope, .. } => Original::Scope(scope),
        TransferReadPlan::Staged { intent, .. } | TransferReadPlan::Noop { intent, .. } => {
            Original::Intent(intent)
        }
    };
    let main_sha = if names.role_of(original.target_branch()) == Some("stable") {
        original.base_sha().to_string()
    } else {
        original_head.clone()
    };
    let dev_sha = if names.role_of(original.target_branch()) == Some("development") {
        original.base_sha().to_string()
    } else {
        original_head.clone()
    };
    crate::main_write::assert_trusted_main_write(
        reader, None, &environment.repository, &main_sha, true, contract, branch_policy, authority, wait,
    )?;
    crate::dev_write::assert_trusted_dev_write(
        reader, None, &environment.repository, &dev_sha, control_repository, contract, branch_policy, authority,
    )?;
    if matches!(plan, TransferReadPlan::Noop { .. }) {
        return Ok(TransferPrepareDecision::Noop);
    }
    if !environment.is_confirmed {
        return Ok(TransferPrepareDecision::CheckOnly(plan.mode().to_string()));
    }
    let mut staging_ref = environment.staging_ref.clone();
    let mut pr_number = environment.pr_number;
    let mut snapshot = environment.snapshot.clone();
    let original_title = original_title;
    let observed: PrCiScope = match plan {
        TransferReadPlan::Direct { scope, .. } => {
            if !staging_ref.is_empty() {
                return Err(PolicyError::new(
                    "Staged transfer cannot become a direct transfer.",
                    75,
                ));
            }
            scope
        }
        TransferReadPlan::Staged { intent, .. } => {
            let created = create_staged_transfer(
                reader,
                writer,
                publish,
                &intent,
                &original_title,
                environment.run_id,
                &|| {
                    let current = require_original_plan(&crate::policy::pr_title_fingerprint(&original_title))?;
                    if !matches!(current, TransferReadPlan::Staged { .. }) {
                        return Err(PolicyError::new(
                            "Original staged transfer intent changed.",
                            75,
                        ));
                    }
                    Ok(())
                },
                wait,
                branch_policy,
                approved_template,
            )?;
            staging_ref = created.reference.clone();
            pr_number = created.scope.pr_number;
            snapshot = crate::ci_scope::pr_ci_scope_description(&created.scope, branch_policy)?;
            created.scope
        }
        TransferReadPlan::Noop { .. } => unreachable!(),
    };
    if crate::ci_scope::pr_ci_scope_description(&observed, branch_policy)? != snapshot {
        return Err(PolicyError::new(
            "Transfer snapshot changed; a new manual authorization is required.",
            75,
        ));
    }
    require_equivalent_transfer_snapshot(reader, &observed, &observed)?;
    let pull = reader
        .get(&format!("repos/{}/pulls/{pr_number}", environment.repository))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let title = assert_transfer_ready(
        &observed,
        &snapshot,
        &pull,
        &title_fingerprint,
        &staging_ref,
        branch_policy,
    )?;
    if !original_title.is_empty() && title != original_title {
        return Err(PolicyError::new(
            "Staged PR title differs from the authorized original.",
            75,
        ));
    }
    let compare = reader
        .get(&format!(
            "repos/{}/compare/{}...{}",
            environment.repository, observed.base_sha, observed.head_sha
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    assert_transfer_compare(&observed, &compare)?;
    Ok(TransferPrepareDecision::Authorized {
        scope: observed,
        title,
        title_fingerprint,
        staging_ref,
        original_pr,
        original_head,
        original_snapshot,
    })
}

#[cfg(test)]
mod tests {
    use crate::transfer::parse_transfer_cleanup_scope;

    /// The cleanup scope helper stays the single source for stage parsing.
    #[test]
    fn cleanup_scope_is_reused() {
        assert!(parse_transfer_cleanup_scope(
            "1",
            &"a".repeat(40),
            &format!("scope-v1={}", "A".repeat(43)),
            "main"
        )
        .is_ok());
    }
}
