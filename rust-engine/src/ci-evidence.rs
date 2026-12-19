//! CI Evidence inspection.
//!
//! A commit status is only evidence when it is signed, points at a trusted
//! control-plane run, and was created inside that run's window.

use serde_json::Value;

use crate::status::{StatusAuthority, Subject};

pub const DEFAULT_CONTROL_REPOSITORY: &str = "fongap-labs/action-worker";
pub const POST_MERGE_REMEDIATION_STATUS_PREFIX: &str = "Post-merge CI remediation";

pub fn is_ci_not_run_verdict(description: &str) -> bool {
    description.starts_with("CI not run:")
}

pub fn is_historical_ci_revalidation(description: &str) -> bool {
    description.starts_with("Historical CI revalidated")
}

fn is_repository(value: &str) -> bool {
    crate::is_repository_name(value)
}

pub fn control_repository_of() -> String {
    match std::env::var("GITHUB_REPOSITORY") {
        Ok(value) if is_repository(&value) => value,
        _ => DEFAULT_CONTROL_REPOSITORY.to_string(),
    }
}

pub fn trusted_control_run_id(target_url: &str, control_repository: &str) -> Option<u64> {
    if !is_repository(control_repository) {
        return None;
    }
    let prefix = format!("https://github.com/{control_repository}/actions/runs/");
    let suffix = target_url.strip_prefix(&prefix)?;
    if suffix.is_empty() || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let run_id: u64 = suffix.parse().ok()?;
    (run_id > 0).then_some(run_id)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub fn latest_ci_status(response: &Value, context: &str) -> Option<Value> {
    let statuses = response.get("statuses").and_then(Value::as_array)?;
    let mut matching: Vec<&Value> = statuses
        .iter()
        .filter(|item| item.is_object() && text(item, "context") == context)
        .collect();
    matching.sort_by(|left, right| text(right, "created_at").cmp(text(left, "created_at")));
    matching.first().map(|item| (*item).clone())
}

/// The newest status for a context that claims a control-plane run. Any writer with commit
/// status access can publish a newer status (for example the bridge's "dispatch pending"), but
/// only a control run URL can lead to a signed attestation, so a later untrusted claim must not
/// shadow an earlier governed one. A newer *trusted* status still wins, including pending or
/// failure, so a fresh governance attempt always stays authoritative.
pub fn trusted_ci_status(
    response: &Value,
    context: &str,
    control_repository: &str,
) -> Option<Value> {
    let statuses = response.get("statuses").and_then(Value::as_array)?;
    let mut matching: Vec<&Value> = statuses
        .iter()
        .filter(|item| item.is_object() && text(item, "context") == context)
        .filter(|item| {
            trusted_control_run_id(text(item, "target_url"), control_repository).is_some()
        })
        .collect();
    matching.sort_by(|left, right| text(right, "created_at").cmp(text(left, "created_at")));
    matching.first().map(|item| (*item).clone())
}

pub fn has_trusted_successful_ci_evidence(
    response: &Value,
    context: &str,
    control_repository: &str,
    target_repository: &str,
    target_sha: &str,
    authority: &StatusAuthority,
) -> bool {
    let Some(status) = trusted_ci_status(response, context, control_repository) else {
        return false;
    };
    text(&status, "state") == "success"
        && !is_historical_ci_revalidation(&StatusAuthority::original_status_description(&status))
        && authority.validate(
            &status,
            &Subject {
                repository: target_repository.to_string(),
                sha: target_sha.to_string(),
                context: context.to_string(),
            },
            None,
        )
}

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use crate::ci_scope::{
    merge_group_ci_scope_description, pr_ci_scope_description, MergeGroupCiScope, PrCiScope,
};
use crate::github::GithubRead;
use crate::policy::{PolicyError, PolicyResult};
use crate::status::parse_timestamp;

const RUN_WINDOW_SLACK_MS: i64 = 120_000;

/// Gate status contexts keyed by repository and governed branch.
#[derive(Debug, Clone, Default)]
pub struct GateContract {
    pub contexts: BTreeMap<String, BTreeMap<String, BTreeMap<String, String>>>,
    pub trusted_workflows: BTreeMap<String, Vec<String>>,
}

impl GateContract {
    pub fn contexts_for(&self, repository: &str, branch: &str) -> Option<&BTreeMap<String, String>> {
        self.contexts.get(repository)?.get(branch)
    }

    pub fn context(&self, repository: &str, branch: &str, key: &str) -> Option<&str> {
        self.contexts_for(repository, branch)?.get(key).map(String::as_str)
    }

    pub fn ci_evidence_contexts(&self) -> Vec<String> {
        self.contexts
            .values()
            .flat_map(|branches| branches.values())
            .filter_map(|contexts| contexts.get("ci_evidence").cloned())
            .collect()
    }
}

pub fn parse_gate_contract(value: &Value) -> PolicyResult<GateContract> {
    let object = value
        .as_object()
        .filter(|object| object.get("schema_version").and_then(Value::as_i64) == Some(2))
        .ok_or_else(|| PolicyError::new("Invalid gate contract schema version.", 65))?;
    let contexts = object
        .get("branch_status_contexts")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            PolicyError::new("Invalid gate contract: branch_status_contexts.", 65)
        })?;
    let mut parsed_contexts: BTreeMap<String, BTreeMap<String, BTreeMap<String, String>>> =
        BTreeMap::new();
    for (repository, branches) in contexts {
        if !crate::is_repository_name(repository) {
            return Err(PolicyError::new(
                format!("Invalid gate contract: branch_status_contexts.{repository}"),
                65,
            ));
        }
        let branches = branches.as_object().filter(|branches| !branches.is_empty()).ok_or_else(
            || {
                PolicyError::new(
                    format!("Invalid gate contract: branch_status_contexts.{repository}"),
                    65,
                )
            },
        )?;
        let mut parsed_branches = BTreeMap::new();
        let mut seen_contexts = BTreeSet::new();
        for (branch, entry) in branches {
            let valid_branch = !branch.is_empty()
                && branch
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
            let entry = entry.as_object().filter(|entry| entry.len() == 3);
            if !valid_branch || entry.is_none() {
                return Err(PolicyError::new(
                    format!("Invalid gate contract: branch_status_contexts.{repository}.{branch}"),
                    65,
                ));
            }
            let mut parsed = BTreeMap::new();
            for key in ["pr_governance", "ci_evidence", "merge_validation"] {
                let text = entry
                    .and_then(|entry| entry.get(key))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if text.is_empty() || text.len() > 100 || text.trim() != text {
                    return Err(PolicyError::new(
                        format!(
                            "Invalid gate contract: branch_status_contexts.{repository}.{branch}.{key}"
                        ),
                        65,
                    ));
                }
                if !seen_contexts.insert(text.to_ascii_lowercase()) {
                    return Err(PolicyError::new(
                        "Invalid gate contract: status contexts must be unique.",
                        65,
                    ));
                }
                parsed.insert(key.to_string(), text.to_string());
            }
            parsed_branches.insert(branch.to_string(), parsed);
        }
        parsed_contexts.insert(repository.to_string(), parsed_branches);
    }
    if parsed_contexts.is_empty() {
        return Err(PolicyError::new(
            "Invalid gate contract: branch_status_contexts.",
            65,
        ));
    }
    let workflows = object
        .get("trusted_workflows")
        .and_then(Value::as_object)
        .ok_or_else(|| PolicyError::new("Invalid gate contract: trusted_workflows.", 65))?;
    let mut trusted = BTreeMap::new();
    for role in ["ci_evidence", "ci_failure", "pr_governance", "main_write_guard"] {
        let paths = workflows
            .get(role)
            .and_then(Value::as_array)
            .filter(|paths| !paths.is_empty())
            .ok_or_else(|| {
                PolicyError::new(
                    format!("Invalid gate contract: trusted_workflows.{role} must be nonempty."),
                    65,
                )
            })?;
        let mut parsed = Vec::new();
        for path in paths {
            let path = path.as_str().unwrap_or("");
            if !path.starts_with(".github/workflows/") || !path.ends_with(".yml") && !path.ends_with(".yaml") {
                return Err(PolicyError::new(
                    format!("Invalid gate contract: untrusted workflow path for {role}."),
                    65,
                ));
            }
            parsed.push(path.to_string());
        }
        trusted.insert(role.to_string(), parsed);
    }
    Ok(GateContract {
        contexts: parsed_contexts,
        trusted_workflows: trusted,
    })
}

pub fn gate_contexts_for_branch(
    contract: &GateContract,
    repository: &str,
    branch: &str,
) -> PolicyResult<BTreeMap<String, String>> {
    contract
        .contexts_for(repository, branch)
        .cloned()
        .ok_or_else(|| PolicyError::new("Invalid gate target branch.", 65))
}

pub fn ci_evidence_contexts(contract: &GateContract) -> Vec<String> {
    contract.ci_evidence_contexts()
}

pub trait Trace {
    fn trace(&self, step: &str, detail: &Value);
}

pub struct NoTrace;

impl Trace for NoTrace {
    fn trace(&self, _step: &str, _detail: &Value) {}
}

pub struct VerificationRecorder {
    label: String,
    failure: RefCell<String>,
}

impl VerificationRecorder {
    pub fn new(label: &str) -> Self {
        Self {
            label: label.to_string(),
            failure: RefCell::new("no verification step ran".to_string()),
        }
    }

    pub fn last_failure(&self) -> String {
        self.failure.borrow().clone()
    }
}

impl Trace for VerificationRecorder {
    fn trace(&self, step: &str, detail: &Value) {
        println!(
            "verification {} {step} {}",
            self.label,
            serde_json::to_string(detail).unwrap_or_default()
        );
        if step != "verified" {
            *self.failure.borrow_mut() = step.to_string();
        }
    }
}

pub struct VerifiedCiEvidenceOptions<'a> {
    pub control_repository: &'a str,
    pub target_repository: &'a str,
    pub target_sha: &'a str,
    pub expected_pr_scope: Option<&'a PrCiScope>,
    pub expected_merge_group_scope: Option<&'a MergeGroupCiScope>,
    pub expected_branch: Option<&'a str>,
    pub approved_status_fingerprint: Option<&'a str>,
    pub workflow_paths: &'a [String],
    pub run_attempts: u32,
    pub status_attempts: u32,
    pub retry_delay_ms: u64,
    pub trace: &'a dyn Trace,
}

impl<'a> Default for VerifiedCiEvidenceOptions<'a> {
    fn default() -> Self {
        Self {
            control_repository: DEFAULT_CONTROL_REPOSITORY,
            target_repository: "",
            target_sha: "",
            expected_pr_scope: None,
            expected_merge_group_scope: None,
            expected_branch: None,
            approved_status_fingerprint: None,
            workflow_paths: &[],
            run_attempts: 12,
            status_attempts: 1,
            retry_delay_ms: 5_000,
            trace: &NoTrace,
        }
    }
}

fn run_inside_window(run: &Value, created_at: i64) -> bool {
    let started = parse_timestamp(text(run, "run_started_at"));
    let updated = parse_timestamp(text(run, "updated_at"));
    match (started, updated) {
        (Some(started), Some(updated)) => {
            created_at >= started - RUN_WINDOW_SLACK_MS && created_at <= updated + RUN_WINDOW_SLACK_MS
        }
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn has_verified_control_status(
    reader: &dyn GithubRead,
    response: &Value,
    context: &str,
    options: &VerifiedCiEvidenceOptions<'_>,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<bool> {
    let control_repository = options.control_repository;
    let Some(status) = trusted_ci_status(response, context, control_repository) else {
        options.trace.trace(
            "status-missing",
            &serde_json::json!({
                "context": context,
                "contexts": response.get("statuses").and_then(Value::as_array).map(|items| {
                    items.iter().filter(|item| item.is_object())
                        .map(|item| text(item, "context")).collect::<Vec<&str>>()
                }).unwrap_or_default()
            }),
        );
        return Ok(false);
    };
    let subject = Subject {
        repository: options.target_repository.to_string(),
        sha: options.target_sha.to_string(),
        context: context.to_string(),
    };
    if options.target_repository.is_empty()
        || options.target_sha.is_empty()
        || !authority.validate(&status, &subject, options.approved_status_fingerprint)
    {
        options.trace.trace(
            "status-unattested",
            &serde_json::json!({
                "context": context,
                "repository": options.target_repository,
                "sha": options.target_sha
            }),
        );
        return Ok(false);
    }
    if text(&status, "state") != "success" {
        options.trace.trace(
            "status-not-success",
            &serde_json::json!({"context": context, "state": text(&status, "state")}),
        );
        return Ok(false);
    }
    let description = StatusAuthority::original_status_description(&status);
    if ci_evidence_contexts(contract).contains(&context.to_string())
        && (is_ci_not_run_verdict(&description) || is_historical_ci_revalidation(&description))
    {
        options.trace.trace("ci-not-run", &serde_json::json!({"context": context}));
        return Ok(false);
    }
    if let Some(queue) = options.expected_merge_group_scope {
        let expected_context = gate_contexts_for_branch(contract, options.target_repository, &queue.target_branch)
            .map(|contexts| contexts.get("ci_evidence").cloned().unwrap_or_default())
            .unwrap_or_default();
        if options.expected_pr_scope.is_some()
            || context != expected_context
            || !queue.repository.eq_ignore_ascii_case(options.target_repository)
            || queue.head_sha != options.target_sha
            || description != merge_group_ci_scope_description(queue)?
        {
            options.trace.trace(
                "merge-group-scope-mismatch",
                &serde_json::json!({"context": context}),
            );
            return Ok(false);
        }
    } else if description.starts_with("queue-v1=") {
        options.trace.trace(
            "merge-group-scope",
            &serde_json::json!({"context": context}),
        );
        return Ok(false);
    }
    if let Some(scope) = options.expected_pr_scope {
        let contexts = gate_contexts_for_branch(contract, options.target_repository, &scope.target_branch);
        if contexts.is_err()
            || context
                != contexts
                    .unwrap_or_default()
                    .get("ci_evidence")
                    .cloned()
                    .unwrap_or_default()
            || !scope.repository.eq_ignore_ascii_case(options.target_repository)
            || scope.head_sha != options.target_sha
            || description != pr_ci_scope_description(scope, branch_policy)?
        {
            options.trace.trace(
                "pr-scope-mismatch",
                &serde_json::json!({"context": context}),
            );
            return Ok(false);
        }
    }
    let Some(run_id) = trusted_control_run_id(text(&status, "target_url"), control_repository) else {
        options.trace.trace(
            "status-untimed",
            &serde_json::json!({"context": context, "run_id": Value::Null, "created_at": text(&status, "created_at")}),
        );
        return Ok(false);
    };
    let Some(created_at) = parse_timestamp(text(&status, "created_at")) else {
        options.trace.trace(
            "status-untimed",
            &serde_json::json!({"context": context, "run_id": run_id, "created_at": text(&status, "created_at")}),
        );
        return Ok(false);
    };
    // The central CI run executes on the control repository's default branch.
    let stable = crate::default_branch(control_repository)
        .unwrap_or_default()
        .to_string();
    for attempt in 0..options.run_attempts {
        let run = match reader.get(&format!(
            "repos/{control_repository}/actions/runs/{run_id}"
        )) {
            Ok(run) => run,
            Err(error) if error.is_missing() => {
                options.trace.trace(
                    "run-not-found",
                    &serde_json::json!({"context": context, "run_id": run_id}),
                );
                return Ok(false);
            }
            Err(error) => return Err(PolicyError::new(error.message, 65)),
        };
        let run_number = run.get("id").and_then(Value::as_f64).unwrap_or(0.0);
        let repository_matches =
            text(run.get("repository").unwrap_or(&Value::Null), "full_name")
                == control_repository;
        let run_id_matches = run_number == run_id as f64;
        let workflow_path_matches = options
            .workflow_paths
            .iter()
            .any(|path| path == text(&run, "path"));
        let branch_matches = text(&run, "head_branch") == stable;
        if !run.is_object()
            || !repository_matches
            || !run_id_matches
            || !workflow_path_matches
            || !branch_matches
        {
            options.trace.trace(
                "run-mismatch",
                &serde_json::json!({
                    "context": context,
                    "run_id": run_id,
                    "repository_matches": repository_matches,
                    "run_id_matches": run_id_matches,
                    "workflow_path_matches": workflow_path_matches,
                    "branch_matches": branch_matches
                }),
            );
            return Ok(false);
        }
        if text(&run, "status") == "completed" {
            let conclusion = text(&run, "conclusion");
            if conclusion != "success" {
                options.trace.trace(
                    "run-not-success",
                    &serde_json::json!({"context": context, "run_id": run_id, "conclusion": conclusion}),
                );
                return Ok(false);
            }
            let signed_attempt = StatusAuthority::run_attempt(&status);
            let current_attempt = run.get("run_attempt").and_then(Value::as_f64).unwrap_or(0.0);
            let mut publisher = run;
            if let Some(signed) = signed_attempt {
                if current_attempt > 0.0 && current_attempt != signed as f64 {
                    if signed as f64 > current_attempt || text(&publisher, "head_sha").is_empty() {
                        options.trace.trace(
                            "run-attempt-mismatch",
                            &serde_json::json!({"context": context, "run_id": run_id}),
                        );
                        return Ok(false);
                    }
                    let previous = match reader.get(&format!(
                        "repos/{control_repository}/actions/runs/{run_id}/attempts/{signed}"
                    )) {
                        Ok(previous) => previous,
                        Err(error) if error.is_missing() => {
                            options.trace.trace(
                                "run-not-found",
                                &serde_json::json!({"context": context, "run_id": run_id}),
                            );
                            return Ok(false);
                        }
                        Err(error) => return Err(PolicyError::new(error.message, 65)),
                    };
                    if previous.get("id").and_then(Value::as_f64) != Some(run_id as f64)
                        || previous.get("run_attempt").and_then(Value::as_f64)
                            != Some(signed as f64)
                        || text(previous.get("repository").unwrap_or(&Value::Null), "full_name")
                            != control_repository
                        || text(&previous, "path") != text(&publisher, "path")
                        || text(&previous, "head_branch") != stable
                        || text(&previous, "head_sha") != text(&publisher, "head_sha")
                        || text(&previous, "event") != text(&publisher, "event")
                        || text(&previous, "status") != "completed"
                        || text(&previous, "conclusion") != "success"
                    {
                        options.trace.trace(
                            "run-attempt-mismatch",
                            &serde_json::json!({"context": context, "run_id": run_id}),
                        );
                        return Ok(false);
                    }
                    publisher = previous;
                }
            }
            if !run_inside_window(&publisher, created_at) {
                options.trace.trace(
                    "run-outside-window",
                    &serde_json::json!({"context": context, "run_id": run_id}),
                );
                return Ok(false);
            }
            options
                .trace
                .trace("verified", &serde_json::json!({"context": context, "run_id": run_id}));
            return Ok(true);
        }
        if attempt + 1 < options.run_attempts {
            wait(options.retry_delay_ms);
        }
    }
    options.trace.trace(
        "run-still-running",
        &serde_json::json!({"context": context, "run_id": run_id, "attempts": options.run_attempts}),
    );
    Ok(false)
}

pub fn has_verified_ci_evidence(
    reader: &dyn GithubRead,
    response: &Value,
    options: &VerifiedCiEvidenceOptions<'_>,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<bool> {
    let parsed = crate::policy::parse_branch_policy(branch_policy)?;
    let branch = match (options.expected_pr_scope, options.expected_branch) {
        (Some(scope), _) => scope.target_branch.clone(),
        (None, Some(branch)) => branch.to_string(),
        (None, None) => parsed
            .default_branch(options.target_repository)
            .unwrap_or("")
            .to_string(),
    };
    if parsed.get(options.target_repository, &branch).is_none() {
        return Ok(false);
    }
    let contexts = gate_contexts_for_branch(contract, options.target_repository, &branch)?;
    let context = contexts.get("ci_evidence").cloned().unwrap_or_default();
    has_verified_control_status(
        reader,
        response,
        &context,
        options,
        contract,
        branch_policy,
        authority,
        wait,
    )
}

pub fn is_verified_ci_failure_run(
    run: &Value,
    status: &Value,
    ci_context: &str,
    options: &VerifiedCiEvidenceOptions<'_>,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
) -> bool {
    let control = options.control_repository;
    let target_repository = options.target_repository;
    let target_sha = options.target_sha;
    let context = ci_context.to_string();
    if !status.is_object()
        || text(status, "state") != "failure"
        || text(status, "context") != context
        || target_repository.is_empty()
        || target_sha.is_empty()
        || !authority.validate(
            status,
            &Subject {
                repository: target_repository.to_string(),
                sha: target_sha.to_string(),
                context: context.clone(),
            },
            None,
        )
    {
        return false;
    }
    let Some(run_id) = trusted_control_run_id(text(status, "target_url"), control) else {
        return false;
    };
    let Some(created_at) = parse_timestamp(text(status, "created_at")) else {
        return false;
    };
    let _ = branch_policy;
    let stable = crate::default_branch(control).unwrap_or("");
    let failure_paths = contract
        .trusted_workflows
        .get("ci_failure")
        .cloned()
        .unwrap_or_default();
    run.is_object()
        && text(run.get("repository").unwrap_or(&Value::Null), "full_name") == control
        && run.get("id").and_then(Value::as_f64) == Some(run_id as f64)
        && failure_paths
            .iter()
            .any(|path| path == text(run, "path"))
        && text(run, "head_branch") == stable
        && text(run, "event") == "repository_dispatch"
        && text(run, "status") == "completed"
        && text(run, "conclusion") == "failure"
        && run_inside_window(run, created_at)
        && StatusAuthority::run_attempt(status).is_some()
}

fn merged_queue_scope(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    description: &str,
    branch_policy: &Value,
) -> Option<MergeGroupCiScope> {
    if !crate::is_repository_name(repository) || !is_sha_text(sha) {
        return None;
    }
    let parsed = crate::policy::parse_branch_policy(branch_policy).ok()?;
    let prefix = format!("repos/{repository}");
    let commit = reader.get(&format!("{prefix}/git/commits/{sha}")).ok()?;
    if commit.get("sha").and_then(Value::as_str) != Some(sha) {
        return None;
    }
    let parents = commit.get("parents").and_then(Value::as_array)?;
    let base_sha = parents
        .first()
        .and_then(|parent| parent.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !is_sha_text(base_sha) || base_sha == sha {
        return None;
    }
    let pulls = reader.get(&format!("{prefix}/commits/{sha}/pulls")).ok()?;
    for pull in pulls.as_array()? {
        let base_branch = pull
            .get("base")
            .and_then(|base| base.get("ref"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if pull.get("merge_commit_sha").and_then(Value::as_str) != Some(sha)
            || pull.get("merged_at").and_then(Value::as_str).unwrap_or("").is_empty()
            || parsed.get(repository, base_branch).is_none()
            || pull
                .get("base")
                .and_then(|base| base.get("repo"))
                .and_then(|repo| repo.get("full_name"))
                .and_then(Value::as_str)
                != Some(repository)
        {
            continue;
        }
        let number = pull.get("number").and_then(Value::as_u64).unwrap_or(0);
        if number < 1 {
            continue;
        }
        let scope = MergeGroupCiScope {
            repository: repository.to_string(),
            target_branch: base_branch.to_string(),
            head_ref: format!("refs/heads/gh-readonly-queue/{base_branch}/pr-{number}-{base_sha}"),
            base_sha: base_sha.to_string(),
            head_sha: sha.to_string(),
        };
        if merge_group_ci_scope_description(&scope).ok().as_deref() == Some(description) {
            return Some(scope);
        }
    }
    None
}

fn is_sha_text(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Verify CI evidence for a governed branch, including evidence from its merged queue commit.
pub fn has_verified_ci_evidence_with_queue_fallback(
    reader: &dyn GithubRead,
    response: &Value,
    options: &VerifiedCiEvidenceOptions<'_>,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<bool> {
    let parsed = crate::policy::parse_branch_policy(branch_policy)?;
    let branch = match (options.expected_pr_scope, options.expected_branch) {
        (Some(scope), _) => scope.target_branch.clone(),
        (None, Some(branch)) => branch.to_string(),
        (None, None) => parsed
            .default_branch(options.target_repository)
            .unwrap_or("")
            .to_string(),
    };
    let context = gate_contexts_for_branch(contract, options.target_repository, &branch)?
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let description = latest_ci_status(response, &context)
        .map(|status| StatusAuthority::original_status_description(&status))
        .unwrap_or_default();
    let queue_scope = if options.expected_pr_scope.is_none()
        && options.expected_merge_group_scope.is_none()
        && description.starts_with("queue-v1=")
    {
        merged_queue_scope(
            reader,
            options.target_repository,
            options.target_sha,
            &description,
            branch_policy,
        )
    } else {
        None
    };
    let scoped = VerifiedCiEvidenceOptions {
        control_repository: options.control_repository,
        target_repository: options.target_repository,
        target_sha: options.target_sha,
        expected_pr_scope: options.expected_pr_scope,
        expected_merge_group_scope: options.expected_merge_group_scope.or(queue_scope.as_ref()),
        expected_branch: options.expected_branch,
        approved_status_fingerprint: options.approved_status_fingerprint,
        workflow_paths: options.workflow_paths,
        run_attempts: options.run_attempts,
        status_attempts: options.status_attempts,
        retry_delay_ms: options.retry_delay_ms,
        trace: options.trace,
    };
    has_verified_ci_evidence(
        reader,
        response,
        &scoped,
        contract,
        branch_policy,
        authority,
        wait,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn require_verified_ci_evidence(
    reader: &dyn GithubRead,
    repository: &str,
    sha: &str,
    options: &VerifiedCiEvidenceOptions<'_>,
    contract: &GateContract,
    branch_policy: &Value,
    authority: &StatusAuthority,
    wait: &mut dyn FnMut(u64),
) -> PolicyResult<()> {
    let control = options.control_repository;
    let branch = options
        .expected_pr_scope
        .map(|scope| scope.target_branch.clone())
        .or_else(|| options.expected_branch.map(str::to_string))
        .unwrap_or_else(|| {
            crate::default_branch(repository)
                .unwrap_or_default()
                .to_string()
        });
    let context = gate_contexts_for_branch(contract, repository, &branch)?
        .get("ci_evidence")
        .cloned()
        .unwrap_or_default();
    let commit = format!("{repository}@{}", &sha[..sha.len().min(12)]);
    for attempt in 0..options.status_attempts.max(1) {
        let response = reader
            .get(&format!("repos/{repository}/commits/{sha}/status"))
            .map_err(|error| PolicyError::new(error.message, 65))?;
        let latest = latest_ci_status(&response, &context).unwrap_or(Value::Null);
        let state = text(&latest, "state");
        let run_url = text(&latest, "target_url");
        if state == "success" {
            if has_verified_ci_evidence_with_queue_fallback(
                reader,
                &response,
                options,
                contract,
                branch_policy,
                authority,
                wait,
            )? {
                return Ok(());
            }
            return Err(PolicyError::new(
                format!(
                    "::error::{context} for {commit} was not produced by a successful Action Worker CI run ({run_url}). Open that run to see why, or merge a new commit so central CI runs again."
                ),
                65,
            ));
        }
        if state == "failure" || state == "error" {
            return Err(PolicyError::new(
                format!(
                    "::error::Source SHA failed {context}: central CI failed for {commit} ({run_url}). Open the run to see the failing job, fix it through a pull request, and start this workflow again after the fix is merged and central CI has passed."
                ),
                65,
            ));
        }
        if attempt + 1 < options.status_attempts.max(1) {
            wait(options.retry_delay_ms);
        }
    }
    Err(PolicyError::new(
        format!(
            "::error::Source SHA has no successful Action Worker CI Evidence (control={control}, commit={commit}). Central CI has not reported for this commit within the wait: open Actions > Central CI Dispatch to see whether its run is still queued or running, and start this workflow again after it has passed."
        ),
        65,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::status::{parse_status_signing_keys, CommitStatus, Migration};
    use base64::Engine;
    use serde_json::json;

    const CONTROL: &str = "fongap-labs/action-worker";
    const TARGET: &str = "fongap-labs/example";
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn authority() -> StatusAuthority {
        let key = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
        let keyring = parse_status_signing_keys(
            &json!({"schema_version": 1, "active": "test", "keys": {"test": key}, "legacy_tokens": []})
                .to_string(),
        )
        .unwrap();
        let migration = Migration::from_policy(&json!({
            "schema_version": 1,
            "recorded_before": "2020-01-01T00:00:00Z",
            "fingerprints": []
        }))
        .unwrap();
        StatusAuthority::new(migration, keyring)
    }

    fn status(authority: &StatusAuthority, description: &str) -> Value {
        let target_url = format!("https://github.com/{CONTROL}/actions/runs/42");
        let signed = authority
            .sign(
                &CommitStatus {
                    repository: TARGET.to_string(),
                    sha: SHA.to_string(),
                    state: "success".to_string(),
                    context: "CI Evidence".to_string(),
                    description: description.to_string(),
                    target_url: target_url.clone(),
                },
                "1",
            )
            .unwrap();
        json!({
            "context": "CI Evidence",
            "state": "success",
            "description": signed,
            "target_url": target_url,
            "created_at": "2026-01-01T00:00:00Z"
        })
    }

    #[test]
    fn control_run_ids_require_the_exact_control_url() {
        assert_eq!(
            trusted_control_run_id(
                "https://github.com/fongap-labs/action-worker/actions/runs/42",
                CONTROL
            ),
            Some(42)
        );
        for url in [
            "https://github.com/other/repo/actions/runs/42",
            "https://github.com/fongap-labs/action-worker/actions/runs/",
            "https://github.com/fongap-labs/action-worker/actions/runs/0",
            "https://github.com/fongap-labs/action-worker/actions/runs/abc",
        ] {
            assert_eq!(trusted_control_run_id(url, CONTROL), None, "{url}");
        }
    }

    #[test]
    fn latest_status_is_the_newest_matching_context() {
        let response = json!({"statuses": [
            {"context": "CI Evidence", "state": "failure", "created_at": "2026-01-01T00:00:00Z"},
            {"context": "CI Evidence", "state": "success", "created_at": "2026-01-02T00:00:00Z"},
            {"context": "PR Governance", "state": "success", "created_at": "2026-01-03T00:00:00Z"}
        ]});
        assert_eq!(latest_ci_status(&response, "CI Evidence").unwrap()["state"], "success");
        assert!(latest_ci_status(&json!({}), "CI Evidence").is_none());
    }

    #[test]
    fn a_later_untrusted_status_does_not_shadow_the_newest_trusted_status() {
        let response = json!({"statuses": [
            {"context": "CI Evidence", "state": "pending", "created_at": "2026-01-03T00:00:00Z",
             "target_url": "https://github.com/fongap-labs/mcp-hub/actions/runs/9"},
            {"context": "CI Evidence", "state": "success", "created_at": "2026-01-02T00:00:00Z",
             "target_url": "https://github.com/fongap-labs/action-worker/actions/runs/8"}
        ]});
        assert_eq!(latest_ci_status(&response, "CI Evidence").unwrap()["state"], "pending");
        assert_eq!(trusted_ci_status(&response, "CI Evidence", CONTROL).unwrap()["state"], "success");
        // A newer trusted status still wins over an older success.
        let trusted_pending = json!({"statuses": [
            {"context": "CI Evidence", "state": "pending", "created_at": "2026-01-04T00:00:00Z",
             "target_url": "https://github.com/fongap-labs/action-worker/actions/runs/10"},
            {"context": "CI Evidence", "state": "success", "created_at": "2026-01-02T00:00:00Z",
             "target_url": "https://github.com/fongap-labs/action-worker/actions/runs/8"}
        ]});
        assert_eq!(
            trusted_ci_status(&trusted_pending, "CI Evidence", CONTROL).unwrap()["state"],
            "pending"
        );
    }

    struct FakeReader(std::collections::BTreeMap<String, Value>);

    impl GithubRead for FakeReader {
        fn get(&self, path: &str) -> Result<Value, crate::github::GithubError> {
            self.0.get(path).cloned().ok_or_else(|| crate::github::GithubError {
                status: Some(404),
                message: format!("HTTP 404 {path}"),
            })
        }
    }

    fn contract() -> GateContract {
        let mut branches = std::collections::BTreeMap::new();
        for (branch, ci, pull, merge) in [
            ("main", "CI Evidence", "PR Governance", "validate-merge"),
            ("dev", "Dev CI Evidence", "Dev PR Governance", "validate-merge-dev"),
            ("next", "Next CI Evidence", "Next PR Governance", "validate-merge-next"),
        ] {
            branches.insert(
                branch.to_string(),
                [
                    ("ci_evidence".to_string(), ci.to_string()),
                    ("pr_governance".to_string(), pull.to_string()),
                    ("merge_validation".to_string(), merge.to_string()),
                ]
                .into_iter()
                .collect(),
            );
        }
        let mut contexts = std::collections::BTreeMap::new();
        contexts.insert(TARGET.to_string(), branches.clone());
        contexts.insert(CONTROL.to_string(), branches);
        GateContract {
            contexts,
            trusted_workflows: std::collections::BTreeMap::new(),
        }
    }

    fn branch_policy() -> Value {
        json!({
            "schema_version": 2,
            "repositories": {
                TARGET: {"release_key": "example", "default_branch": "main", "governed_branches": {
                    "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "target-main", "template": "protected"}},
                    "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "target-next", "template": "protected"}}
                }},
                CONTROL: {"release_key": "action-worker", "default_branch": "main", "governed_branches": {
                    "main": {"line_id": "main", "release_id": "", "channels": ["stable"], "ruleset": {"name": "control-main", "template": "protected"}},
                    "next": {"line_id": "next", "release_id": "", "channels": ["beta"], "ruleset": {"name": "control-next", "template": "protected"}}
                }}
            }
        })
    }

    #[test]
    fn verified_control_status_requires_a_successful_run_inside_the_status_window() {
        let authority = authority();
        let control = CONTROL;
        let run_id = 42;
        let mut status = status(&authority, "Central CI passed");
        status["created_at"] = json!("2026-01-01T00:05:00Z");
        let run_path = format!("repos/{control}/actions/runs/{run_id}");
        let run = json!({
            "id": run_id,
            "repository": {"full_name": control},
            "path": ".github/workflows/central-ci-dispatch.yml",
            "head_branch": "main",
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 1,
            "head_sha": SHA,
            "event": "repository_dispatch",
            "run_started_at": "2026-01-01T00:00:00Z",
            "updated_at": "2026-01-01T00:10:00Z"
        });
        let reader = FakeReader(std::collections::BTreeMap::from([(run_path, run)]));
        let workflows = vec![".github/workflows/central-ci-dispatch.yml".to_string()];
        let response = json!({"statuses": [status.clone()]});
        let verify = |response: &Value, run_attempts: u32| {
            has_verified_control_status(
                &reader,
                response,
                "CI Evidence",
                &VerifiedCiEvidenceOptions {
                    target_repository: TARGET,
                    target_sha: SHA,
                    workflow_paths: &workflows,
                    run_attempts,
                    retry_delay_ms: 0,
                    ..Default::default()
                },
                &contract(),
                &branch_policy(),
                &authority,
                &mut |_| {},
            )
            .unwrap()
        };
        assert!(verify(&response, 3));

        let mut outside = status.clone();
        outside["created_at"] = json!("2026-02-01T00:00:00Z");
        assert!(!verify(&json!({"statuses": [outside]}), 3));

        let mut unsigned = status.clone();
        unsigned["description"] = json!("unsigned");
        assert!(!verify(&json!({"statuses": [unsigned]}), 3));
        assert!(!verify(&json!({"statuses": []}), 3));
    }

    #[test]
    fn evidence_requires_a_trusted_run_signature_and_real_verdict() {
        let authority = authority();
        let good = status(&authority, "Central CI passed");
        assert!(has_trusted_successful_ci_evidence(
            &json!({"statuses": [good.clone()]}),
            "CI Evidence",
            CONTROL,
            TARGET,
            SHA,
            &authority
        ));
        let mut untrusted = good.clone();
        untrusted["target_url"] = json!("https://github.com/other/repo/actions/runs/42");
        assert!(!has_trusted_successful_ci_evidence(
            &json!({"statuses": [untrusted]}),
            "CI Evidence",
            CONTROL,
            TARGET,
            SHA,
            &authority
        ));
        let historical = status(&authority, "Historical CI revalidated");
        assert!(!has_trusted_successful_ci_evidence(
            &json!({"statuses": [historical]}),
            "CI Evidence",
            CONTROL,
            TARGET,
            SHA,
            &authority
        ));
        assert!(!has_trusted_successful_ci_evidence(
            &json!({"statuses": [{"context": "CI Evidence", "state": "success", "target_url": format!("https://github.com/{CONTROL}/actions/runs/42")}]}),
            "CI Evidence",
            CONTROL,
            TARGET,
            SHA,
            &authority
        ));
    }
}
