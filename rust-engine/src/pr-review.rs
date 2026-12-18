//! Advisory PR review display gate.
//!
//! The label and comment are advisory and must follow the current PR head
//! rather than a stale workflow's claimed verdict. The authoritative merge
//! guard independently verifies each run.

use serde_json::Value;

use crate::ci_evidence::{
    has_trusted_successful_ci_evidence, latest_ci_status, trusted_control_run_id, GateContract,
};
use crate::github::GithubClient;
use crate::ocr_review::is_review_complete;
use crate::policy::{PolicyError, PolicyResult};
use crate::status::StatusAuthority;

pub const GATE_ROLES: [&str; 3] = ["pr_governance", "ci_evidence", "merge_validation"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeDisplayGate {
    pub current: bool,
    pub status: &'static str,
}

pub fn requires_merge_blocked_label(status: &str) -> bool {
    status != "success"
}

fn required_gate_contexts(
    contract: &GateContract,
    repository: &str,
    branch: &str,
) -> Vec<String> {
    GATE_ROLES
        .iter()
        .filter_map(|role| contract.context(repository, branch, role).map(str::to_string))
        .collect()
}

pub fn evaluate_merge_display_gate(
    pull: &Value,
    combined_status: &Value,
    expected_head_sha: &str,
    control_repository: &str,
    target_repository: &str,
    target_branch: &str,
    contract: &GateContract,
    authority: &StatusAuthority,
) -> MergeDisplayGate {
    let current_head = pull
        .get("head")
        .filter(|head| head.is_object())
        .and_then(|head| head.get("sha"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_sha = expected_head_sha.len() == 40
        && expected_head_sha
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    if !is_sha || current_head != expected_head_sha {
        return MergeDisplayGate {
            current: false,
            status: "failure",
        };
    }
    let required = required_gate_contexts(contract, target_repository, target_branch);
    let all_passed = !required.is_empty()
        && required.iter().all(|context| {
            has_trusted_successful_ci_evidence(
                combined_status,
                context,
                control_repository,
                target_repository,
                expected_head_sha,
                authority,
            )
        });
    MergeDisplayGate {
        current: true,
        status: if all_passed { "success" } else { "failure" },
    }
}

/// Advisory diagnosis of the current head; it cannot change the merge verdict.
pub fn blocked_gate_diagnostics(
    combined_status: &Value,
    control_repository: &str,
    target_repository: &str,
    target_branch: &str,
    target_sha: &str,
    contract: &GateContract,
    authority: &StatusAuthority,
) -> Vec<String> {
    let mut lines = Vec::new();
    for context in required_gate_contexts(contract, target_repository, target_branch) {
        if has_trusted_successful_ci_evidence(
            combined_status,
            &context,
            control_repository,
            target_repository,
            target_sha,
            authority,
        ) {
            continue;
        }
        let latest = latest_ci_status(combined_status, &context).unwrap_or(Value::Null);
        let reported = latest.get("state").and_then(Value::as_str).unwrap_or("");
        let state = if ["success", "failure", "error", "pending"].contains(&reported) {
            reported.to_string()
        } else {
            "not-reported".to_string()
        };
        let url = latest.get("target_url").and_then(Value::as_str).unwrap_or("");
        let link = match trusted_control_run_id(url, control_repository) {
            Some(_) => format!(" · [Inspect control run]({url})"),
            None => String::new(),
        };
        lines.push(format!(
            "- `{context}`: reported `{state}`, not a verified passing gate{link}"
        ));
    }
    lines
}

const MARKER: &str = "<!-- action-worker-pr-governance -->";

fn required_contexts_text(contract: &GateContract, repository: &str, branch: &str) -> String {
    required_gate_contexts(contract, repository, branch)
        .iter()
        .map(|context| format!("`{context}`"))
        .collect::<Vec<String>>()
        .join(", ")
}

#[allow(clippy::too_many_arguments)]
pub fn build_review(
    status: &str,
    run_url: &str,
    plan_value: &Value,
    result_value: &Value,
    is_review_queued: bool,
    deploy_gap_hint: &str,
    is_review_finished: bool,
    gate_diagnostics: &[String],
    contract: &GateContract,
    repository: &str,
    target_branch: &str,
) -> String {
    let gate = if status == "success" { "PASS" } else { "FAIL" };
    let branch_governance = contract
        .context(repository, target_branch, "pr_governance")
        .unwrap_or_default();
    let mut lines = vec![
        MARKER.to_string(),
        format!("## {branch_governance}"),
        String::new(),
        format!("- Gate: **{gate}**"),
    ];
    if requires_merge_blocked_label(status) {
        lines.push(format!(
            "- **DO NOT MERGE:** The current PR head is not authorized for merging. Wait until {} are all successful on the exact current commit. GitHub may still show the Merge button for private repositories without enforceable branch protection.",
            required_contexts_text(contract, repository, target_branch)
        ));
    }
    if status == "failure" && !gate_diagnostics.is_empty() {
        lines.push("### Deterministic gate diagnostics".to_string());
        lines.push(String::new());
        lines.extend(gate_diagnostics.iter().cloned());
        lines.push(String::new());
        lines.push("Use linked CI/Action Worker job annotations and logs to locate exact file and line references; AI Review cannot override the gate.".to_string());
    }
    lines.push("- AI Review role: advisory only; findings do not determine the gate.".to_string());
    if plan_value.is_object() {
        let context = plan_value.get("context").cloned().unwrap_or(Value::Null);
        let triage = plan_value.get("triage").cloned().unwrap_or(Value::Null);
        let value = |object: &Value, key: &str| -> String {
            object.get(key).and_then(Value::as_str).unwrap_or("").to_string()
        };
        lines.push(format!(
            "- Risk: `{}`",
            if value(&context, "risk").is_empty() {
                "unknown".to_string()
            } else {
                value(&context, "risk")
            }
        ));
        lines.push(format!(
            "- Triage: `{} / {}`",
            if value(&triage, "status").is_empty() {
                "not-run".to_string()
            } else {
                value(&triage, "status")
            },
            if value(&triage, "action").is_empty() {
                "keep".to_string()
            } else {
                value(&triage, "action")
            }
        ));
        lines.push(format!(
            "- Review: `{}`",
            if value(plan_value, "review_agent").is_empty() {
                "none".to_string()
            } else {
                value(plan_value, "review_agent")
            }
        ));
        let model = value(plan_value, "review_model");
        if !model.is_empty() {
            lines.push(format!("- Model: `{model}`"));
        }
    }
    if is_review_complete(result_value) && result_value.is_object() {
        let comments: Vec<&Value> = result_value
            .get("comments")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter(|item| item.is_object()).collect())
            .unwrap_or_default();
        let severity = |name: &str| {
            comments
                .iter()
                .filter(|item| {
                    item.get("severity")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_lowercase()
                        == name
                })
                .count()
        };
        lines.push("- AI Review: **COMPLETE**".to_string());
        lines.push(format!(
            "- Findings: {} (critical {} · high {} · medium {} · low {})",
            comments.len(),
            severity("critical"),
            severity("high"),
            severity("medium"),
            severity("low")
        ));
        lines.push(String::new());
        if comments.is_empty() {
            lines.push("AI Review found no issues.".to_string());
        } else {
            lines.push("### Findings".to_string());
            lines.push(String::new());
            for comment in comments.iter().take(40) {
                let severity = comment
                    .get("severity")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("unknown")
                    .to_uppercase();
                let path = comment
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("?");
                let line = comment
                    .get("start_line")
                    .and_then(Value::as_f64)
                    .or_else(|| comment.get("end_line").and_then(Value::as_f64))
                    .unwrap_or(0.0);
                let category = comment
                    .get("category")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("other");
                let content: String = comment
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .replace(['\r', '\n'], " ")
                    .chars()
                    .take(600)
                    .collect();
                lines.push(format!(
                    "- **{severity}** `{path}:{line}` [{category}] — {content}"
                ));
            }
            if comments.len() > 40 {
                lines.push(String::new());
                lines.push("_Only the first 40 findings are shown; see the Action Worker run for the complete result._".to_string());
            }
        }
    } else if is_review_queued {
        lines.push("- AI Review: queued; this comment is updated when it finishes and it does not affect the merge gate.".to_string());
    } else if is_review_finished
        || plan_value.get("review_required").and_then(Value::as_bool) == Some(true)
    {
        lines.push("- AI Review: **FAILED or incomplete**; no successful AI assessment is available. Check the linked review run. The merge gate is unaffected.".to_string());
    }
    if !deploy_gap_hint.trim().is_empty() {
        lines.push(deploy_gap_hint.trim().to_string());
    }
    lines.push(String::new());
    lines.push(format!("[Action Worker run]({run_url})"));
    format!("{}\n", lines.join("\n"))
}

fn github_exists(client: &GithubClient, path: &str) -> Result<bool, String> {
    match client.get(path) {
        Ok(_) => Ok(true),
        Err(error) if error.is_missing() => Ok(false),
        Err(error) => Err(error.message),
    }
}

pub fn sync_merge_blocked_label(
    client: &GithubClient,
    repository: &str,
    pr_number: &str,
    status: &str,
    merge_blocked_label: &str,
) -> Result<(), String> {
    let issue_label =
        format!("repos/{repository}/issues/{pr_number}/labels/{merge_blocked_label}");
    if !requires_merge_blocked_label(status) {
        if github_exists(client, &issue_label)? {
            client
                .request("DELETE", &issue_label, None)
                .map_err(|error| error.message)?;
        }
        return Ok(());
    }
    let repository_label = format!("repos/{repository}/labels/{merge_blocked_label}");
    if !github_exists(client, &repository_label)? {
        client
            .request(
                "POST",
                &format!("repos/{repository}/labels"),
                Some(&serde_json::json!({
                    "name": merge_blocked_label,
                    "color": "B60205",
                    "description": "Central merge gate is not yet successful"
                })),
            )
            .map_err(|error| error.message)?;
    }
    if !github_exists(client, &issue_label)? {
        client
            .request(
                "POST",
                &format!("repos/{repository}/issues/{pr_number}/labels"),
                Some(&serde_json::json!({"labels": [merge_blocked_label]})),
            )
            .map_err(|error| error.message)?;
    }
    Ok(())
}

fn optional_json(path: &str) -> Option<Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

fn list_comments(client: &GithubClient, repository: &str, pr_number: &str) -> Result<Vec<Value>, String> {
    let mut comments = Vec::new();
    for page in 1..=100 {
        let response = client
            .get(&format!(
                "repos/{repository}/issues/{pr_number}/comments?per_page=100&page={page}"
            ))
            .map_err(|error| error.message)?;
        let rows = response
            .as_array()
            .ok_or_else(|| "GitHub API returned an invalid comment response.".to_string())?;
        comments.extend(rows.iter().cloned());
        if rows.len() < 100 {
            return Ok(comments);
        }
    }
    Err("PR comment list exceeds the supported pagination limit.".to_string())
}

#[allow(clippy::too_many_arguments)]
pub fn publish_review(
    repository: &str,
    pr_number: &str,
    raw_status: &str,
    run_url: &str,
    plan_path: &str,
    result_path: &str,
    review_state: &str,
    deploy_gap_hint: &str,
    expected_head_sha: &str,
    control_repository: &str,
    issue: &GithubClient,
    status_client: &GithubClient,
    control: &GithubClient,
    contract: &GateContract,
    authority: &StatusAuthority,
    merge_blocked_label: &str,
) -> PolicyResult<()> {
    let pull = control
        .get(&format!("repos/{repository}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let target_branch = pull
        .get("base")
        .and_then(|base| base.get("ref"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let combined_status = status_client
        .get(&format!(
            "repos/{repository}/commits/{expected_head_sha}/status"
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let gate = evaluate_merge_display_gate(
        &pull,
        &combined_status,
        expected_head_sha,
        control_repository,
        repository,
        target_branch,
        contract,
        authority,
    );
    if !gate.current {
        println!(
            "::notice::PR review publication skipped for a stale head: {repository}#{pr_number}@{expected_head_sha}."
        );
        return Ok(());
    }
    let status = gate.status;
    if raw_status == "success" && status != "success" {
        eprintln!(
            "::warning::PR review cannot claim success without current-head central gates: {repository}#{pr_number}."
        );
    }
    let diagnostics = if status == "failure" {
        blocked_gate_diagnostics(
            &combined_status,
            control_repository,
            repository,
            target_branch,
            expected_head_sha,
            contract,
            authority,
        )
    } else {
        Vec::new()
    };
    let body = build_review(
        status,
        run_url,
        &optional_json(plan_path).unwrap_or(Value::Null),
        &optional_json(result_path).unwrap_or(Value::Null),
        review_state == "queued",
        deploy_gap_hint,
        review_state == "finished",
        &diagnostics,
        contract,
        repository,
        target_branch,
    );
    if let Err(error) =
        sync_merge_blocked_label(issue, repository, pr_number, status, merge_blocked_label)
    {
        eprintln!(
            "::warning::Could not synchronize advisory {merge_blocked_label} label for {repository}#{pr_number}: {error}"
        );
    }
    let comments = list_comments(issue, repository, pr_number)
        .map_err(|error| PolicyError::new(error, 65))?;
    let current = comments
        .iter()
        .find(|comment| {
            comment
                .get("body")
                .and_then(Value::as_str)
                .is_some_and(|body| body.contains(MARKER))
        })
        .cloned();
    let comment_id = current
        .as_ref()
        .and_then(|comment| comment.get("id"))
        .and_then(Value::as_f64)
        .map(|id| id.to_string())
        .unwrap_or_default();
    if comment_id.is_empty() && status == "success" && review_state.is_empty() {
        println!("PR governance passed; no comment needed: {repository}#{pr_number}");
        return Ok(());
    }
    if !comment_id.is_empty() {
        issue
            .request(
                "PATCH",
                &format!("repos/{repository}/issues/comments/{comment_id}"),
                Some(&serde_json::json!({"body": body})),
            )
            .map_err(|error| PolicyError::new(error.message, 65))?;
        println!("PR governance comment updated: {repository}#{pr_number}");
    } else {
        issue
            .request(
                "POST",
                &format!("repos/{repository}/issues/{pr_number}/comments"),
                Some(&serde_json::json!({"body": body})),
            )
            .map_err(|error| PolicyError::new(error.message, 65))?;
        println!("PR governance comment created: {repository}#{pr_number}");
    }
    Ok(())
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

    fn contract() -> GateContract {
        let branches = [(
            "main".to_string(),
            [
                ("ci_evidence", "CI Evidence"),
                ("pr_governance", "PR Governance"),
                ("merge_validation", "validate-merge"),
            ]
            .into_iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect(),
        )]
        .into_iter()
        .collect();
        GateContract {
            contexts: std::collections::BTreeMap::from([(TARGET.to_string(), branches)]),
            trusted_workflows: std::collections::BTreeMap::new(),
        }
    }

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

    fn attested(authority: &StatusAuthority, context: &str) -> Value {
        let target_url = format!("https://github.com/{CONTROL}/actions/runs/42");
        let description = authority
            .sign(
                &CommitStatus {
                    repository: TARGET.to_string(),
                    sha: SHA.to_string(),
                    state: "success".to_string(),
                    context: context.to_string(),
                    description: "passed".to_string(),
                    target_url: target_url.clone(),
                },
                "1",
            )
            .unwrap();
        json!({
            "context": context,
            "state": "success",
            "description": description,
            "target_url": target_url,
            "created_at": "2026-01-01T00:00:00Z"
        })
    }

    #[test]
    fn display_gate_follows_the_current_head() {
        let authority = authority();
        let contract = contract();
        let pull = json!({"head": {"sha": SHA}});
        let statuses = json!({"statuses": [
            attested(&authority, "PR Governance"),
            attested(&authority, "CI Evidence"),
            attested(&authority, "validate-merge")
        ]});
        assert_eq!(
            evaluate_merge_display_gate(&pull, &statuses, SHA, CONTROL, TARGET, "main", &contract, &authority),
            MergeDisplayGate { current: true, status: "success" }
        );
        assert_eq!(
            evaluate_merge_display_gate(&pull, &statuses, &"b".repeat(40), CONTROL, TARGET, "main", &contract, &authority),
            MergeDisplayGate { current: false, status: "failure" }
        );
        let empty = json!({"statuses": []});
        assert_eq!(
            evaluate_merge_display_gate(&pull, &empty, SHA, CONTROL, TARGET, "main", &contract, &authority).status,
            "failure"
        );
        assert!(requires_merge_blocked_label("failure"));
        assert!(!requires_merge_blocked_label("success"));
    }

    #[test]
    fn diagnostics_name_each_unverified_gate_without_claiming_success() {
        let authority = authority();
        let lines = blocked_gate_diagnostics(
            &json!({"statuses": []}),
            CONTROL,
            TARGET,
            "main",
            SHA,
            &contract(),
            &authority,
        );
        assert_eq!(lines.len(), 3);
        assert!(lines.iter().all(|line| line.contains("not a verified passing gate")));
        let lines = blocked_gate_diagnostics(
            &json!({"statuses": [attested(&authority, "CI Evidence")]}),
            CONTROL,
            TARGET,
            "main",
            SHA,
            &contract(),
            &authority,
        );
        assert_eq!(lines.len(), 2);
    }
}
