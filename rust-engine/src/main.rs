use base64::Engine;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{read_to_string, write, OpenOptions};
use std::io::{Read, Write};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aw_engine::{
    artifact_manifest::artifact_manifest,
    change_record_gate::{
        change_record_json, validate_change, validate_pr_writing,
    },
    ci_diagnostics_gate::{
        markdown_failure_summary, summarize_failures, WorkflowJobFact,
    },
    failure::{ci_failure_marker, CiFailureFinding, MarkerContext},
    dispatch_payload_gate::{
        assert_task_execution_allowed, task_concurrency_group, validate_dispatch,
        validate_repository_capability,
    },
    downstream_compat_gate::{
        collect_private_consumers, compatibility_regressions, decode_manifest_content,
        is_manifest_path, private_compatibility_failures, profiles_from_manifest,
        url_encode_component, url_encode_path, Consumer,
    },
    runner_policy_gate::parse_runner_policy,
    security_gate::collect_security_violations,
    ci_context::{detect_context, resolve_central_ci_plan},
    ci_contract_compatibility::{scan, ReadJson},
    ci_event_normalizer::{normalize_ci_event, output_lines},
    deploy_manifest::{resolve_deploy_manifest, resolve_deploy_manifests, DeploySelection},
    dependency_gate::{
        compare_dependency_trees, dependency_gate_failure_message, parse_dependency_policy,
        Blob, DependencyPolicy, GateErrorKind, Tree,
    },
    is_active_branch, is_full_sha, is_repository_name, is_safe_relative_path, parse_change_set,
    parse_queue_head,
    pr_plan::{
        load_policies, parse_ai_agent_config_or_default, read_context_argument, resolve_plan,
        PlanOptions,
    },
    ai::{
        completion_has_text, parse_ai_agent_config, request_with_transient_retry,
        required_pr_ai_models, resolve_completions_endpoint, resolve_models_endpoint,
        visible_model_ids, CurlProbeClient,
    },
    enrollment::{resolve_native_ci_pilot, resolve_native_ref_enrollment},
    ci_wait::wait_for_central_status,
    branch_ci::resolve_branch_ci_ref_facts,
    control_access::validate_control_access,
    deploy::assert_existing_credential_environment,
    dispatch::run_dispatch_central_ci,
    deploy_gap::run as run_check_deploy_gap,
    evidence::validate_evidence,
    execution::plan_from_trusted_control,
    central_ci::run as run_central_ci_enrollment,
    github::GithubClient,
    governance::RoutingReader,
    ocr_review::run as run_ai_review,
    onboarding::{run as run_onboarding, CONTROL_REPOSITORY as ONBOARDING_CONTROL},
    packaging::{normalize_release_sbom, packaging_name_environment, verify_release_output},
    packaging_tools::install_packaging_verification_tools,
    secret_scan::{run_scan, ScanOptions},
    signing::run as run_bootstrap_signing,
    status::{StatusAuthority, Subject},
    task_ops::{approved_task_ops_account_id, VARIABLE_NAME as TASK_OPS_VARIABLE},
    variables::validate_snapshot,
    triage::{apply_triage, as_string, js_string, run as run_ai_triage},
    merge_group::{parse_merge_group_ci_request, verify_live_merge_group},
    lockfile::check_changed_npm_locks,
    ocr::{install_ocr, resolve_ocr_distribution, CurlFetcher},
    pr_preflight::{classify_pr_mergeability, classify_unknown_with_comparison, resolve_ci_control_decision, MergePreflightResult, MERGEABILITY_RETRY_DELAYS_MS},
    pr_review::publish_review,
    pr_scope::is_current_central_ci_pr_scope,
    review::{active_run_owner, backoff_millis, queue_policy, MAX_QUEUE_ATTEMPTS, MAX_POLL_MILLIS},
    review_models::run as run_apply_review_models,
    review_target::evaluate_review_target,
    task_admission::validate_private_isolation_admission,
    task_source::{validate_task_source, TaskSourceCheck},
    task_keys::resolve_project_transfer_key_plan,
    policy::{
        effective_repository_grants,
        intake_read_repository_names, pr_title_fingerprint,
        repositories_for_capability, required_ci_jobs_passed, resolve_branch_policy_output,
        resolve_github_api_scope, resolve_repository_owner, scoped_release_repositories,
        should_run_intake_capability,
        validate_pr_payload, validate_repository_capability as validate_policy_repository_capability,
        PolicyError, PolicyResult,
        REPOSITORY_CAPABILITIES,
    },
    pre_push_security::{check_push_ref_updates, parse_push_ref_updates},
    runtime_version_resolver::resolve_runtime_versions,
};
use serde_json::{json, Value};

const USAGE: &str = "Usage: aw-engine <ci-contract-compatibility | resolve-runtime-versions <policy> [--github-output] [root] | resolve-branch-policy [--repository <owner/name>] [--branch <branch>] | repository-policy <list CAPABILITY | validate REPOSITORY CAPABILITY> | resolve-github-api-scope <managed|CAPABILITY> | resolve-deploy-manifest <repository> <source-sha> <product> <environment> | resolve-deploy-manifests <repository> <source-sha> <product> | resolve-ocr-distribution <policy> | install-ocr <repository> <version> <asset> <sha256> <cache-dir> | private-task-key-plan [policy] | wait-review-turn <repository> <workflow-file> <run-id> <policy-file> | pr-merge-preflight <repository> <number> <head-sha> <base-sha> | private-ci-plan <control-root> | verify-private-docs [--ref|--central] <target-root> <control-root> <worker-root> | central-ci-pr-scope <head-sha> <target-branch> <managed-branches-json> | resolve-ci-control-ref <repository> <pr-number> <expected-head-sha> | merge-group-ci | run-ai-triage <base-sha> <head-sha> <repo-root> <context-json> <plan-json> <policy-file> | run-ai-review <repository-path> <base-sha> <head-sha> <rule-path> | check-status-owner <repository> <sha> <run-url> [context] | check-deploy-gap <control-repo> <target-repo> <pr-number> <token> | check-review-target <repository> <pr-number> <head-sha> | validate-control-access <repository> <pr-number> |  isolated-private-task | validate-task-source <repository> <bootstrap-ref> [target-branch] | main-write-guard | business-preflight [directory] [quick|full] [runner-policy] | validate-release-build-request [runner-policy] | verify-release-attestations <manifest> <artifact-dir> <version> [verification-dir] | package-release-build <manifest> <source-repository> <source-sha> <version> <artifact-dir> [verification-dir] | resolve-release-build-ingress | validate-release-route <policy> <repository> <branch> <version> | resolve-release-target | resolve-branch-ci-ref <repository> <requested-sha> <requested-branch> | dispatch-central-ci <repository> <pr-number> <request-id> <head-sha> <run-url> <policy-file> [managed-branch] | validate-repository-variables | publish-pr-review <repository> <pr-number> <status> <run-url> <plan-file> <result-file> [queued] [deploy-gap-hint] | wait-ci-evidence <repository> <head-sha> <policy-file> <pr-number> [branch] [--snapshot] | apply-review-models <repository> | bootstrap-status-signing | task-ops-variable-handoff <export|import> | export-packaging-names <target-json> [contract] | resolve-release-packaging <manifest> <build-id> <version> <contract> | verify-packaging-asset <target-json> <names-json> <asset> <native|structural> | extract-packaging-asset <target-json> <names-json> <asset> <destination> | create-packaging-archive zip <output> <cwd> <members...> | verify-release-output | install-packaging-tools <target-json> <output-directory> | normalize-release-sbom <path> | artifact-privacy-scan <directory> <policy> [--strict-opaque] [--diagnostics] [--local-report <path>] [--candidate-report <path>] | resolve-release-repositories | apply-ai-triage <base-plan-file> <triage-result-file> <triage-policy-file> <review-policy-file> | validate-ci-evidence <evidence-json> | enroll-organization-repositories | central-ci-enrollment <plan|apply> | central-secret-scan <target-root> <base-sha> <head-sha> [config] [baseline-policy] | verify-deploy-credential-environment | validate-ai-endpoint-access | native-ci-enrollment <repository> <private> <event-action> <pr-number> [branch] | native-ref-enrollment <repository> <private> <event-action> <pr-number> | dependency-lock-integrity <target-root> <base-sha> <head-sha> | pr-title-fingerprint <title> | ci-required-jobs <linux> <security> <windows> <has-windows> <full-ci-required> | validate-pr-payload <payload-json> [--central-ci|--pr-governance] | parse-queue-head <ref> | private-windows-ci <config> | prepare-change-set <base> <head> <root> <output> | normalize-ci-event <event-path> <contract-path> | resolve-ci-range <root> | central-ci-plan <base> <head> <root> <policy-dir> <has-windows> <force-full> | validate-change-record <title> <base> <head> <root> <policy-dir> [--authorized-transfer] | validate-security <base> <head> <root> <policy> | privacy-push-preflight <root> <policy> <remote> | validate-downstream-compatibility <base> | validate-private-downstream-compatibility <runner-policy> | diagnose-ci-failure | validate-dispatch-payload [client-payload-json] | validate-dependency-drift <local|pull> <repository> <branch> <base> <head> [root] | artifact-manifest <binary> <cargo-toml> <target> <output> | resolve-pr-plan <context-json|@pr-context-file> <review-mode> <review-effort> <review-model> <review-agent> <policy-dir>>";

fn json_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '"' => escaped.push_str("\\\""),
            '\\' => escaped.push_str("\\\\"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn prepare_change_set(base: &str, head: &str, root: &str, output_path: &str) -> Result<(), String> {
    if !is_full_sha(base) || !is_full_sha(head) {
        return Err("Change set requires full commit SHAs.".to_string());
    }
    let diff = Command::new("git")
        .args([
            "diff",
            "--no-ext-diff",
            "--no-renames",
            "--name-status",
            "-z",
            base,
            head,
            "--",
        ])
        .current_dir(root)
        .output()
        .map_err(|error| format!("Unable to run git diff: {error}"))?;
    if !diff.status.success() {
        return Err("git diff failed.".to_string());
    }
    let raw = String::from_utf8(diff.stdout).map_err(|_| "git output is not UTF-8.".to_string())?;
    let entries = parse_change_set(&raw);
    let inline = |items: Vec<&str>| {
        format!(
            "[{}]",
            items
                .iter()
                .map(|item| format!("\"{}\"", json_escape(item)))
                .collect::<Vec<String>>()
                .join(", ")
        )
    };
    let paths = |statuses: &str| {
        inline(
            entries
                .iter()
                .filter(|entry| statuses.contains(entry.status))
                .map(|entry| entry.path.as_str())
                .collect(),
        )
    };
    let all = paths("ACDMRT");
    let text = format!(
        "{{\n  \"changed_files\": {all},\n  \"acmr_paths\": {},\n  \"acmrt_paths\": {},\n  \"acr_paths\": {},\n  \"acmrd_paths\": {}\n}}\n",
        paths("ACMR"),
        paths("ACMRT"),
        paths("ACR"),
        paths("ACMRD")
    );
    write(output_path, text).map_err(|error| format!("Unable to write change set: {error}"))
}

fn normalize_event(event_path: &str, contract_path: &str) -> Result<(), String> {
    let raw =
        read_to_string(event_path).map_err(|error| format!("Unable to read event: {error}"))?;
    let payload: Value =
        serde_json::from_str(&raw).map_err(|error| format!("Event is not valid JSON: {error}"))?;
    let raw = read_to_string(contract_path)
        .map_err(|error| format!("Unable to read gate contract: {error}"))?;
    let contract: Value =
        serde_json::from_str(&raw).map_err(|error| format!("Gate contract is invalid: {error}"))?;
    let env = |key: &str| std::env::var(key).unwrap_or_default();
    let event = normalize_ci_event(
        &env("GITHUB_EVENT_NAME"),
        &payload,
        &env("GITHUB_REPOSITORY"),
        &env("GITHUB_REF"),
        &env("GITHUB_SHA"),
        &env("AW_POLICY_REVISION"),
        &contract,
    )?;
    let output_path = env("GITHUB_OUTPUT");
    if !output_path.is_empty() {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(output_path)
            .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
        writeln!(file, "{}", output_lines(&event).join("\n"))
            .map_err(|error| format!("Unable to write GitHub output: {error}"))?;
    }
    println!(
        "{}",
        serde_json::to_string(&event)
            .map_err(|error| format!("Unable to encode event: {error}"))?
    );
    Ok(())
}

fn git_text(root: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|error| format!("Unable to run git: {error}"))?;
    if !output.status.success() {
        return Err(format!("git command failed: {}", args.join(" ")));
    }
    Ok(String::from_utf8(output.stdout)
        .map_err(|_| "git output is not UTF-8.".to_string())?
        .trim()
        .to_string())
}

fn root_commit(sha: &str, root: &str) -> Result<String, String> {
    Ok(git_text(root, &["rev-list", "--max-parents=0", sha])?
        .lines()
        .last()
        .unwrap_or("")
        .to_string())
}

fn resolve_ci_range(root: &str) -> Result<(String, String), String> {
    let env = |key: &str| std::env::var(key).unwrap_or_default();
    let event = env("AW_CI_EVENT_NAME");
    let event = if event.is_empty() {
        env("GITHUB_EVENT_NAME")
    } else {
        event
    };
    let sha = env("GITHUB_SHA");
    if event == "merge_group" {
        let base = env("MERGE_GROUP_BASE_SHA");
        if !is_full_sha(&base) || !is_full_sha(&sha) || env("MERGE_GROUP_HEAD_SHA") != sha {
            return Err(
                "Merge group range requires the queue base and the exact combined head."
                    .to_string(),
            );
        }
        return Ok((base, sha));
    }
    if event == "pull_request" {
        let pr_head = env("PR_HEAD_SHA");
        let ref_name = env("PR_BASE_REF");
        if ref_name.is_empty() {
            return Ok((env("PR_BASE_SHA"), pr_head));
        }
        let remote = format!("refs/remotes/origin/{ref_name}");
        git_text(root, &["check-ref-format", &remote])?;
        let tip = git_text(
            root,
            &["rev-parse", "--verify", &format!("{remote}^{{commit}}")],
        )?;
        return Ok((git_text(root, &["merge-base", &tip, &pr_head])?, pr_head));
    }
    if event == "push" {
        let before = env("PUSH_BEFORE_SHA");
        // A missing base (a new branch, or a commit the checkout no longer has)
        // leaves nothing to diff against, so validate the whole tree from the
        // root commit.
        let known = is_full_sha(&before)
            && before != "0".repeat(40)
            && git_text(
                root,
                &["rev-parse", "--verify", "--quiet", &format!("{before}^{{commit}}")],
            )
            .is_ok();
        if !known {
            return Ok((root_commit(&sha, root)?, sha));
        }
        if git_text(root, &["merge-base", "--is-ancestor", &before, &sha]).is_ok() {
            return Ok((before, sha));
        }
        // A rewritten branch cannot be diffed against its old tip: that would
        // fail the change set or report unrelated reversions. The common
        // ancestor is the last commit both histories share, so it is the
        // correct base for the change set.
        if let Ok(base) = git_text(root, &["merge-base", &before, &sha]) {
            if is_full_sha(&base) {
                return Ok((base, sha));
            }
        }
        // Unrelated histories share no ancestor; fall back to the root commit.
        return Ok((root_commit(&sha, root)?, sha));
    }
    let base = match git_text(root, &["rev-parse", &format!("{sha}^")]) {
        Ok(value) => value,
        Err(_) => root_commit(&sha, root)?,
    };
    Ok((base, sha))
}

fn resolve_ci_range_command(root: &str) -> Result<(), String> {
    let (base, head) = resolve_ci_range(root)?;
    let path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
    if path.is_empty() {
        return Err("GITHUB_OUTPUT is required for CI range resolution.".to_string());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
    writeln!(file, "base={base}\nhead={head}")
        .map_err(|error| format!("Unable to write GitHub output: {error}"))
}

fn build_artifact_manifest(
    binary: &str,
    cargo: &str,
    target: &str,
    output: &str,
) -> Result<(), String> {
    let bytes = std::fs::read(binary).map_err(|error| format!("Unable to read binary: {error}"))?;
    if bytes.len() > 512 * 1024 * 1024 {
        return Err("Rust engine binary is too large.".to_string());
    }
    let cargo =
        read_to_string(cargo).map_err(|error| format!("Unable to read manifest: {error}"))?;
    let binary_name = binary.rsplit(['/', '\\']).next().unwrap_or(binary);
    let manifest = artifact_manifest(&cargo, binary_name, target, &bytes)?;
    let text = serde_json::to_string_pretty(&manifest)
        .map_err(|error| format!("Unable to encode manifest: {error}"))?;
    write(output, format!("{text}\n")).map_err(|error| format!("Unable to write manifest: {error}"))
}

struct GithubReader;

impl ReadJson for GithubReader {
    fn get(&self, path: &str, is_optional: bool) -> Result<Option<Value>, String> {
        let token = std::env::var("AW_CI_COMPAT_READ_TOKEN").unwrap_or_default();
        if token.is_empty() {
            return Err("CI compatibility read token is missing.".to_string());
        }
        let url = format!("https://api.github.com/{path}");
        let mut args = vec![
            "-fsS".to_string(),
            "-H".to_string(),
            "Accept: application/vnd.github+json".to_string(),
            "-H".to_string(),
            format!("Authorization: Bearer {token}"),
            "-H".to_string(),
            "X-GitHub-Api-Version: 2022-11-28".to_string(),
            "-H".to_string(),
            "User-Agent: fongap-labs-ci-compatibility".to_string(),
            url,
        ];
        if is_optional {
            args.insert(0, "-sS".to_string());
            args[0] = "-sS".to_string();
        }
        let output = Command::new("curl")
            .args(&args)
            .output()
            .map_err(|error| format!("Unable to call GitHub API: {error}"))?;
        if is_optional && !output.status.success() {
            return Ok(None);
        }
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "CI compatibility inventory read failed: {}",
                detail.trim()
            ));
        }
        let value: Value = serde_json::from_slice(&output.stdout)
            .map_err(|_| "CI compatibility inventory read failed.".to_string())?;
        Ok(Some(value))
    }
}

fn ci_contract_compatibility() -> Result<(), String> {
    if std::env::var("AW_CI_COMPAT_READ_TOKEN")
        .unwrap_or_default()
        .is_empty()
    {
        return Err("CI compatibility read token is missing.".to_string());
    }
    let result = scan(&GithubReader)?;
    println!(
        "CI compatibility inventory: {} authorized, {} active, {} archived, {} manifests, {} incompatible; identities withheld.",
        result.repositories, result.active, result.archived, result.manifests, result.incompatible
    );
    if result.incompatible > 0 {
        return Err("Downstream CI manifests require migration; merge refused.".to_string());
    }
    Ok(())
}

fn should_use_trusted_change_set(base: &str) -> bool {
    let Ok(raw) = read_to_string("policies/source-import-baselines.json") else {
        return true;
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return true;
    };
    let is_baseline = value
        .get("baselines")
        .and_then(Value::as_array)
        .map(|items| {
            items.iter().any(|item| {
                item.get("bootstrap_sha").and_then(Value::as_str) == Some(base)
            })
        })
        .unwrap_or(false);
    !is_baseline
}

fn change_record_command(args: &[String]) -> Result<(), String> {
    let is_authorized_transfer = args.len() == 6 && args[5] == "--authorized-transfer";
    if args.len() != 5 && !is_authorized_transfer {
        return Err(
            "Usage: aw-engine validate-change-record <title> <base> <head> <root> <policy-dir> [--authorized-transfer]"
                .to_string(),
        );
    }
    let title = &args[0];
    let base = &args[1];
    let head = &args[2];
    let root = std::path::Path::new(&args[3]);
    let policy_dir = std::path::Path::new(&args[4]);

    let shared_paths = match std::env::var("AW_SHARED_CHANGE_SET") {
        Ok(path) if !path.is_empty() && should_use_trusted_change_set(base) => {
            let raw = read_to_string(&path)
                .map_err(|_| "Unable to read shared change set.".to_string())?;
            let value: Value =
                serde_json::from_str(&raw).map_err(|_| "Shared change set is invalid.".to_string())?;
            value
                .get("acmrd_paths")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|path| is_safe_relative_path(path))
                        .map(str::to_string)
                        .collect::<Vec<String>>()
                })
                .ok_or("Shared change set requires acmrd_paths.".to_string())?
        }
        _ => Vec::new(),
    };
    let shared = if shared_paths.is_empty() {
        None
    } else {
        Some(shared_paths.as_slice())
    };

    let record = validate_change(
        title,
        base,
        head,
        root,
        policy_dir,
        is_authorized_transfer,
        shared,
    )?;

    let output = change_record_json(&record);
    if std::env::var_os("GITHUB_OUTPUT").is_some() {
        let path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
        if !path.is_empty() {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|_| "Unable to open GitHub output.".to_string())?;
            let mut delimiter = format!(
                "AW_CHANGE_RECORD_{}_{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            );
            while output.lines().any(|line| line == delimiter) {
                delimiter.push('_');
            }
            writeln!(file, "json<<{delimiter}\n{output}\n{delimiter}")
                .map_err(|_| "Unable to write GitHub output.".to_string())?;
        }
    }
    println!("{output}");
    Ok(())
}

fn pr_writing_command(args: &[String]) -> Result<(), String> {
    let (author_login, author_type) = match args.len() {
        6 => ("", ""),
        9 if args[6] == "--author" => (args[7].as_str(), args[8].as_str()),
        _ => {
            return Err(
                "Usage: aw-engine validate-pr-writing <title> <body-file> <base> <head> <root> <policy-dir> [--author <login> <type>]"
                    .to_string(),
            );
        }
    };
    let body = read_to_string(&args[1]).map_err(|_| "PR body snapshot is unavailable.".to_string())?;
    validate_pr_writing(
        &args[0],
        &body,
        &args[2],
        &args[3],
        std::path::Path::new(&args[4]),
        std::path::Path::new(&args[5]),
        author_login,
        author_type,
    )
}

fn github_json(path: &str) -> Result<Value, String> {
    let token = std::env::var("GH_TOKEN")
        .or_else(|_| std::env::var("AW_CI_COMPAT_READ_TOKEN"))
        .unwrap_or_default();
    github_json_with_token(path, &token)
}

fn github_json_with_token(path: &str, token: &str) -> Result<Value, String> {
    if token.is_empty() {
        return Err("Downstream compatibility read token is missing.".to_string());
    }
    if !token
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        return Err("Downstream compatibility read token is invalid.".to_string());
    }
    let url = format!("https://api.github.com/{path}");
    let mut child = Command::new("curl")
        .args([
            "-fsS",
            "--write-out",
            "\\n%{http_code}",
            "--config",
            "-",
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "X-GitHub-Api-Version: 2022-11-28",
            "-H",
            "User-Agent: fongap-labs-downstream-compatibility",
            &url,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_remove("GH_TOKEN")
        .env_remove("AW_CI_COMPAT_READ_TOKEN")
        .spawn()
        .map_err(|_| "Downstream compatibility read failed.".to_string())?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Downstream compatibility read failed.".to_string())?;
    writeln!(stdin, "header = \"Authorization: Bearer {token}\"")
        .map_err(|_| "Downstream compatibility read failed.".to_string())?;
    drop(stdin);
    let output = child
        .wait_with_output()
        .map_err(|_| "Downstream compatibility read failed.".to_string())?;
    let response = String::from_utf8(output.stdout)
        .map_err(|_| "GitHub API returned an invalid response.".to_string())?;
    let (body, status) = response
        .rsplit_once('\n')
        .ok_or("GitHub API response status is unavailable.".to_string())?;
    let status = status
        .trim()
        .parse::<u16>()
        .map_err(|_| "GitHub API response status is invalid.".to_string())?;
    if status == 0 {
        return Err("GitHub API transport failed.".to_string());
    }
    if !(200..300).contains(&status) {
        let category = match status {
            401 => "GitHub API authentication failed (HTTP 401).",
            403 => "GitHub API denied access (HTTP 403; permission or rate limit).",
            404 => "GitHub API resource is unavailable or inaccessible (HTTP 404).",
            429 => "GitHub API rate limit reached (HTTP 429).",
            500..=599 => "GitHub API service error.",
            _ => "GitHub API rejected the request.",
        };
        return Err(category.to_string());
    }
    if !output.status.success() {
        return Err("GitHub API transport failed after a successful response.".to_string());
    }
    serde_json::from_str(body).map_err(|_| "GitHub API returned invalid JSON.".to_string())
}

fn collect_public_consumers(owner: &str) -> Result<Vec<Consumer>, String> {
    if owner.is_empty()
        || !owner
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        return Err("Organization name is invalid.".to_string());
    }
    let mut consumers = Vec::new();
    for page in 1..=5 {
        let repos = github_json(&format!(
            "orgs/{owner}/repos?type=public&per_page=100&page={page}"
        ))?;
        let repos = repos
            .as_array()
            .ok_or("Repository listing is invalid.".to_string())?;
        for repo in repos {
            let full_name = json_string(Some(repo), "full_name");
            let branch = json_string(Some(repo), "default_branch");
            if !full_name.starts_with(&format!("{owner}/"))
                || branch.is_empty()
                || !branch
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b'/'))
            {
                return Err("Repository listing contains invalid repository identity.".to_string());
            }
            let encoded_branch = url_encode_component(&branch);
            let tree = github_json(&format!(
                "repos/{full_name}/git/trees/{encoded_branch}?recursive=1"
            ))?;
            if tree.get("truncated").and_then(Value::as_bool) != Some(false)
                || !tree.get("tree").is_some_and(Value::is_array)
            {
                return Err(format!("Cannot inspect complete repository tree: {full_name}"));
            }
            for entry in tree.get("tree").and_then(Value::as_array).unwrap_or(&Vec::new()) {
                let path = json_string(Some(entry), "path");
                if json_string(Some(entry), "type") != "blob" || !is_manifest_path(&path) {
                    continue;
                }
                let content = github_json(&format!(
                    "repos/{full_name}/contents/{}?ref={encoded_branch}",
                    url_encode_path(&path)
                ))?;
                let bytes = decode_manifest_content(&content)?;
                let manifest: Value = serde_json::from_slice(&bytes)
                    .map_err(|_| "Downstream manifest is invalid.".to_string())?;
                consumers.extend(profiles_from_manifest(&full_name, &path, &manifest)?);
            }
        }
        if repos.len() < 100 {
            break;
        }
        if page == 5 {
            return Err("Repository enumeration exceeded 500.".to_string());
        }
    }
    Ok(consumers)
}

fn private_downstream_compatibility_command(args: &[String]) -> Result<(), String> {
    if args.len() != 1 {
        return Err(
            "Usage: aw-engine validate-private-downstream-compatibility <runner-policy>".to_string(),
        );
    }
    let raw = read_to_string(&args[0])
        .map_err(|_| "Private runner policy is unavailable.".to_string())?;
    let policy_value: Value =
        serde_json::from_str(&raw).map_err(|_| "Private runner policy is invalid.".to_string())?;
    let policy = parse_runner_policy(&policy_value)?;
    let (repositories, consumers) = collect_private_consumers(github_json)
        .map_err(|cause| {
            format!("Private compatibility inventory failed; repository details withheld. {cause}")
        })?;
    println!(
        "Private compatibility checked: {repositories} repositories, {} declarations; no paths disclosed.",
        consumers.len()
    );
    let failures = private_compatibility_failures(&consumers, &policy);
    if !failures.is_empty() {
        for fingerprint in &failures {
            eprintln!("::error::Private manifest runner contract fingerprint: {fingerprint}");
        }
        return Err(format!(
            "One or more private manifest Runner contracts are invalid ({} anonymous fingerprints).",
            failures.len()
        ));
    }
    Ok(())
}

fn validate_dispatch_payload_command(args: &[String]) -> Result<(), String> {
    if args.len() > 1 {
        return Err("Usage: aw-engine validate-dispatch-payload [client-payload-json]".to_string());
    }
    let value = if args.len() == 1 {
        serde_json::from_str(&args[0])
            .map_err(|_| "::error::client_payload is not valid JSON.".to_string())?
    } else {
        let event_path = std::env::var("GITHUB_EVENT_PATH")
            .map_err(|_| "::error::A GitHub event file or one client_payload JSON is required.".to_string())?;
        let event_text = read_to_string(&event_path)
            .map_err(|_| "::error::GitHub event is not valid JSON.".to_string())?;
        let event: Value = serde_json::from_str(&event_text)
            .map_err(|_| "::error::GitHub event is not valid JSON.".to_string())?;
        if !event.is_object() {
            return Err("::error::GitHub event must be a JSON object.".to_string());
        }
        event
            .get("client_payload")
            .cloned()
            .ok_or_else(|| "::error::client_payload must be a JSON object.".to_string())?
    };
    let fields = validate_dispatch(&value).map_err(|error| error.message)?;
    let repository = value
        .get("repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    let project = value.get("project").and_then(Value::as_str).unwrap_or("");

    let policy_text = std::env::var("AW_REPOSITORY_POLICY").unwrap_or_default();
    if policy_text.trim().is_empty() {
        return Err("::error::AW_REPOSITORY_POLICY is required in GitHub Actions.".to_string());
    }
    let policy: Value = serde_json::from_str(&policy_text)
        .map_err(|_| "::error::AW_REPOSITORY_POLICY must be valid JSON.".to_string())?;
    validate_repository_capability(repository, &policy, "task")
        .map_err(|error| error.message)?;

    let modes_text = read_to_string("policies/task-execution-modes.json")
        .map_err(|_| "::error::Task execution modes policy must be valid JSON.".to_string())?;
    let modes: Value = serde_json::from_str(&modes_text)
        .map_err(|_| "::error::Task execution modes policy must be valid JSON.".to_string())?;
    assert_task_execution_allowed(&modes, repository, project).map_err(|error| error.message)?;

    let task_group = task_concurrency_group(repository, project, &fields.target_branch)
        .map_err(|error| error.message)?;
    let target_record = aw_engine::governed_branch(repository, &fields.target_branch)
        .ok_or_else(|| "::error::Task target branch is not governed.".to_string())?;
    let schema_version = value
        .get("schema_version")
        .and_then(Value::as_str)
        .unwrap_or("");
    let request_id = value.get("request_id").and_then(Value::as_str).unwrap_or("");
    let bootstrap_ref = value.get("bootstrap_ref").and_then(Value::as_str).unwrap_or("");
    let output_path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
    if output_path.is_empty() {
        return Err("GITHUB_OUTPUT is required.".to_string());
    }
    let mut output = OpenOptions::new()
        .create(true)
        .append(true)
        .open(output_path)
        .map_err(|_| "Unable to open GitHub output file.".to_string())?;
    for line in [
        format!("schema_version={schema_version}"),
        format!("task_group={task_group}"),
        format!("request_id={request_id}"),
        format!("project={project}"),
        format!("bootstrap_ref={bootstrap_ref}"),
        format!("repository={repository}"),
        format!("agent_domain={}", fields.agent_domain),
        format!("operation={}", fields.operation),
        format!("target_branch={}", fields.target_branch),
        format!("target_channels={}", target_record.channels.join(",")),
        format!("target_line_id={}", target_record.line_id),
        format!("target_release_id={}", target_record.release_id),
        format!("target_is_default={}", target_record.is_default()),
    ] {
        writeln!(output, "{line}").map_err(|_| "Unable to write GitHub output.".to_string())?;
    }
    Ok(())
}

fn diagnose_ci_failure_command() -> Result<(), String> {
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    let repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let run_id = std::env::var("GITHUB_RUN_ID").unwrap_or_default();
    let summary_path = std::env::var("GITHUB_STEP_SUMMARY").unwrap_or_default();
    if token.is_empty()
        || repository.len() < 3
        || !run_id.bytes().all(|byte| byte.is_ascii_digit())
        || summary_path.is_empty()
    {
        return Err("GitHub Actions read token and run metadata are required.".to_string());
    }

    let mut jobs = Vec::new();
    for page in 1..=10 {
        let path = format!("repos/{repository}/actions/runs/{run_id}/jobs?per_page=100&page={page}");
        let payload = github_json(&path)?;
        let items = payload
            .get("jobs")
            .and_then(Value::as_array)
            .ok_or("Invalid GitHub job response.".to_string())?;
        for item in items {
            let steps = item
                .get("steps")
                .and_then(Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .map(|value| {
                            (
                                value.get("name").and_then(Value::as_str).map(str::to_string),
                                value.get("conclusion").and_then(Value::as_str).map(str::to_string),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            jobs.push(WorkflowJobFact {
                id: item.get("id").and_then(Value::as_u64),
                name: item.get("name").and_then(Value::as_str).map(str::to_string),
                html_url: item.get("html_url").and_then(Value::as_str).map(str::to_string),
                conclusion: item
                    .get("conclusion")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                steps,
            });
        }
        if items.len() < 100 {
            break;
        }
        if page == 10 {
            return Err("Job list exceeded pagination limit.".to_string());
        }
    }

    let failed: Vec<(u64, String)> = jobs
        .iter()
        .filter(|job| {
            job.id.is_some()
                && job.name.as_deref().is_some_and(|name| name != "validate-merge")
                && job.conclusion.as_deref() == Some("failure")
        })
        .take(20)
        .filter_map(|job| {
            let id = job.id?;
            let log = read_job_log(&repository, id, &token)?;
            Some((id, log))
        })
        .collect();

    let findings = summarize_failures(&jobs, &failed);
    let markdown = markdown_failure_summary(&findings, &repository, &run_id);
    let mut summary = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&summary_path)
        .map_err(|_| "Unable to open step summary.".to_string())?;
    writeln!(summary, "{markdown}").map_err(|_| "Unable to write step summary.".to_string())?;

    if let (Ok(target), Ok(source_sha), Ok(workflow), Ok(operation), Ok(env_path)) = (
        std::env::var("CI_FAILURE_TARGET_REPOSITORY"),
        std::env::var("CI_FAILURE_SOURCE_SHA"),
        std::env::var("CI_FAILURE_WORKFLOW_PATH"),
        std::env::var("CI_FAILURE_REPAIR_OPERATION"),
        std::env::var("GITHUB_ENV"),
    ) {
        if !target.is_empty()
            && source_sha.len() == 40
            && workflow.starts_with(".github/workflows/")
            && !operation.is_empty()
            && !env_path.is_empty()
        {
            let marker_findings: Vec<CiFailureFinding> = findings
                .iter()
                .map(|finding| CiFailureFinding {
                    job: finding.job.clone(),
                    step: finding.step.clone(),
                    kind: finding.retry_identity_kind.clone(),
                    recoverability: finding.recoverability.as_str().to_string(),
                    evidence: finding.evidence.as_str().to_string(),
                })
                .collect();
            let error_text = failed.iter().map(|(_, log)| log.as_str()).collect::<Vec<_>>().join("\n");
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| "System clock precedes Unix epoch.".to_string())?
                .as_millis() as i64;
            let marker = ci_failure_marker(
                &marker_findings,
                &MarkerContext {
                    target_repository: target,
                    workflow,
                    source_sha,
                    repair_operation: operation,
                },
                &error_text,
                now_ms,
            );
            let mut env = OpenOptions::new()
                .create(true)
                .append(true)
                .open(env_path)
                .map_err(|_| "Unable to open GitHub environment file.".to_string())?;
            writeln!(env, "AW_CI_FAILURE_FINGERPRINT={marker}")
                .map_err(|_| "Unable to write fingerprint.".to_string())?;
        }
    }

    println!(
        "CI triage completed: {} failed step(s); merge gate remains unchanged.",
        findings.len()
    );
    Ok(())
}

fn read_job_log(repository: &str, job_id: u64, token: &str) -> Option<String> {
    let url = format!("https://api.github.com/repos/{repository}/actions/jobs/{job_id}/logs");
    let output = Command::new("curl")
        .args([
            "-sSL",
            "-H",
            &format!("Authorization: Bearer {token}"),
            "-H",
            "Accept: application/vnd.github+json",
            &url,
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    if text.contains("<Error>") || text.contains("BlobNotFound") {
        return None;
    }
    Some(text)
}

fn downstream_compatibility_command(args: &[String]) -> Result<(), String> {
    if args.len() != 1 || !is_full_sha(&args[0]) {
        return Err("Usage: aw-engine validate-downstream-compatibility <baseline-main-sha>".to_string());
    }
    let base = &args[0];
    let baseline_text = git_text(
        ".",
        &["show", &format!("{base}:policies/runner.json")],
    )?;
    let baseline_value: Value =
        serde_json::from_str(&baseline_text).map_err(|_| "Baseline runner policy is invalid.".to_string())?;
    let baseline = parse_runner_policy(&baseline_value)?;
    let candidate_text = read_to_string("policies/runner.json")
        .map_err(|_| "Candidate runner policy is unavailable.".to_string())?;
    let candidate_value: Value =
        serde_json::from_str(&candidate_text).map_err(|_| "Candidate runner policy is invalid.".to_string())?;
    let candidate = parse_runner_policy(&candidate_value)?;
    let consumers = collect_public_consumers("fongap-labs")?;
    println!(
        "Checked {} release/deploy declarations from public downstream repositories",
        consumers.len()
    );
    let findings = compatibility_regressions(&consumers, &baseline, &candidate);
    for finding in &findings {
        eprintln!("::error::{finding}");
    }
    if !findings.is_empty() {
        return Err(format!(
            "Downstream runner compatibility regressed in {} locations.",
            findings.len()
        ));
    }
    Ok(())
}

fn security_command(args: &[String]) -> Result<(), String> {
    if args.len() != 4 {
        return Err(
            "Usage: aw-engine validate-security <base> <head> <root> <policy>".to_string(),
        );
    }
    let base = &args[0];
    let head = &args[1];
    let root = std::path::Path::new(&args[2]);
    let policy = std::path::Path::new(&args[3]);
    let shared = match std::env::var("AW_CONTEXT_CHANGE_SET") {
        Ok(path) if !path.is_empty() => {
            let raw = read_to_string(&path)
                .map_err(|_| "Unable to read shared change set.".to_string())?;
            let value: Value =
                serde_json::from_str(&raw).map_err(|_| "Shared change set is invalid.".to_string())?;
            value
                .get("acmr_paths")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|path| is_safe_relative_path(path))
                        .map(str::to_string)
                        .collect::<Vec<String>>()
                })
                .ok_or("Shared change set requires acmr_paths.".to_string())?
        }
        _ => Vec::new(),
    };
    let paths = if shared.is_empty() { None } else { Some(shared.as_slice()) };
    let violations = collect_security_violations(root, base, head, policy, paths)?;
    if violations.is_empty() {
        println!("Security gate passed.");
        return Ok(());
    }
    let mut kinds = BTreeSet::new();
    for violation in &violations {
        kinds.insert(violation.rule.as_str());
    }
    let mut sorted: Vec<&str> = kinds.into_iter().collect();
    sorted.sort_unstable();
    let findings = sorted.join(", ");
    eprintln!("::error::Security gate violation [{findings}]: {} finding(s); details suppressed.", violations.len());
    eprintln!("::error::Security gate failed with {} violation(s).", violations.len());
    Err("Security gate failed.".to_string())
}

fn utc_today() -> Result<String, String> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("System clock is unavailable: {error}"))?
        .as_secs() as i64;
    let days = seconds.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    if month <= 2 {
        year += 1;
    }
    Ok(format!("{year:04}-{month:02}-{day:02}"))
}

fn load_dependency_policy(root: Option<&str>) -> Result<DependencyPolicy, String> {
    let path = std::env::var("AW_DEPENDENCY_POLICY").unwrap_or_else(|_| "policies/dependency-versions.json".to_string());
    let path = match root {
        Some(root) if std::path::Path::new(&path).is_relative() => std::path::Path::new(root).join(&path),
        _ => std::path::PathBuf::from(path),
    };
    let raw = read_to_string(&path).map_err(|_| "Dependency policy is unavailable.".to_string())?;
    let value: Value = serde_json::from_str(&raw).map_err(|_| "Dependency policy is invalid.".to_string())?;
    parse_dependency_policy(&value, "fongap-labs")
}

fn is_full_sha_lower(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn git_raw(root: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|_| "Unable to run git.".to_string())?;
    if !output.status.success() {
        return Err("git command failed.".to_string());
    }
    Ok(output.stdout)
}

fn local_tree(root: &str, sha: &str) -> Result<Tree, String> {
    let raw = git_raw(root, &["ls-tree", "-r", "-z", sha])?;
    let text = String::from_utf8(raw).map_err(|_| "Git output is not UTF-8.".to_string())?;
    let mut tree = Tree::new();
    for record in text.split('\0') {
        if record.is_empty() {
            continue;
        }
        let (meta, path) = record
            .split_once('\t')
            .ok_or("Invalid Git dependency tree entry.".to_string())?;
        if path.is_empty() {
            return Err("Invalid Git dependency tree entry.".to_string());
        }
        let mut fields = meta.split_whitespace();
        let mode = fields.next().unwrap_or("");
        let kind = fields.next().unwrap_or("");
        let blob_sha = fields.next().unwrap_or("");
        if fields.next().is_some() || !aw_engine::dependency_gate::is_manifest(path) {
            continue;
        }
        if kind != "blob" || !matches!(mode, "100644" | "100755") || !is_full_sha_lower(blob_sha) {
            return Err("Dependency manifest is not a regular Git blob.".to_string());
        }
        tree.insert(
            path.to_string(),
            Blob {
                sha: blob_sha.to_string(),
                size: None,
            },
        );
    }
    Ok(tree)
}

fn local_blob(root: &str, blob: &Blob) -> Result<String, String> {
    if let Some(size) = blob.size {
        if size > 262_144 {
            return Err("Dependency manifest exceeds the scan bound.".to_string());
        }
    }
    let raw = git_raw(root, &["cat-file", "blob", &blob.sha])?;
    if raw.len() > 262_144 {
        return Err("Dependency manifest exceeds the scan bound.".to_string());
    }
    String::from_utf8(raw).map_err(|_| "Dependency manifest is not UTF-8.".to_string())
}

#[derive(Debug)]
struct ApiFailure {
    status: u16,
    kind: &'static str,
}

struct DependencyReader {
    token: String,
    api_url: String,
}

impl DependencyReader {
    fn new() -> Result<Self, GateErrorKind> {
        let token = std::env::var("AW_DEPENDENCY_GATE_READ_TOKEN").unwrap_or_default();
        if token.is_empty() {
            return Err(GateErrorKind::Authorization);
        }
        Ok(Self {
            token,
            api_url: std::env::var("GITHUB_API_URL").unwrap_or_else(|_| "https://api.github.com".to_string()),
        })
    }

    fn get(&self, path: &str, is_optional: bool) -> Result<Option<Value>, ApiFailure> {
        let url = format!("{}/{path}", self.api_url.trim_end_matches('/'));
        let output = Command::new("curl")
            .args([
                "-sS",
                "-w",
                "\n%{http_code}",
                "-H",
                "Accept: application/vnd.github+json",
                "-H",
                &format!("Authorization: Bearer {}", self.token),
                "-H",
                "X-GitHub-Api-Version: 2022-11-28",
                "-H",
                "User-Agent: fongap-labs-dependency-gate",
                &url,
            ])
            .output()
            .map_err(|_| ApiFailure { status: 0, kind: "http" })?;
        let text = String::from_utf8_lossy(&output.stdout);
        let (body, status) = text
            .rsplit_once('\n')
            .ok_or(ApiFailure { status: 0, kind: "http" })?;
        let status: u16 = status.trim().parse().map_err(|_| ApiFailure { status: 0, kind: "http" })?;
        if status == 404 && is_optional {
            return Ok(None);
        }
        if !(200..300).contains(&status) {
            let kind = if status == 429 {
                "secondary-rate-limit"
            } else if status == 403 {
                "permission"
            } else {
                "http"
            };
            return Err(ApiFailure { status, kind });
        }
        let value: Value = serde_json::from_str(body).map_err(|_| ApiFailure { status, kind: "http" })?;
        Ok(Some(value))
    }
}

fn json_string(value: Option<&Value>, key: &str) -> String {
    value
        .and_then(Value::as_object)
        .and_then(|fields| fields.get(key))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn is_reserved_source_ref(reference: &str) -> bool {
    is_active_branch(reference)
        || matches!(reference, "aw-transfer" | "gh-readonly-queue")
        || reference.starts_with("aw-transfer/")
        || reference.starts_with("gh-readonly-queue/")
}

fn governed_direction(pull: &Value, branch: &str) -> bool {
    let base = pull.as_object().and_then(|fields| fields.get("base"));
    let head = pull.as_object().and_then(|fields| fields.get("head"));
    let base_ref = json_string(base, "ref");
    let head_ref = json_string(head, "ref");
    !base_ref.is_empty()
        && base_ref == branch
        && !head_ref.is_empty()
        && !is_reserved_source_ref(&head_ref)
}

fn read_pr_scope(
    reader: &DependencyReader,
    repository: &str,
    pr_number: u64,
    head_sha: &str,
    branch: &str,
) -> Result<Option<(String, String)>, GateErrorKind> {
    let path = format!("repos/{repository}/pulls/{pr_number}");
    let pull = reader
        .get(&path, false)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?
        .ok_or(GateErrorKind::Incomplete)?;
    let state = pull.as_object().and_then(|fields| fields.get("state")).and_then(Value::as_str).unwrap_or("");
    let head = pull.as_object().and_then(|fields| fields.get("head"));
    let base = pull.as_object().and_then(|fields| fields.get("base"));
    let base_repo = base
        .and_then(|value| value.get("repo"))
        .map(|repo| json_string(Some(repo), "full_name"))
        .unwrap_or_default();
    let head_repo = head
        .and_then(|value| value.get("repo"))
        .map(|repo| json_string(Some(repo), "full_name"))
        .unwrap_or_default();
    if state != "open"
        || !governed_direction(&pull, branch)
        || json_string(head, "sha") != head_sha
        || base_repo != repository
        || (aw_engine::default_branch(repository) != Some(branch) && head_repo != repository)
    {
        return Err(GateErrorKind::Incomplete);
    }
    let branch_path = format!("repos/{repository}/branches/{branch}");
    let branch_value = reader
        .get(&branch_path, false)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?
        .ok_or(GateErrorKind::Incomplete)?;
    let base_sha = branch_value
        .as_object()
        .and_then(|fields| fields.get("commit"))
        .map(|commit| json_string(Some(commit), "sha"))
        .unwrap_or_default();
    if !is_full_sha_lower(&base_sha) {
        return Ok(None);
    }
    let merge_ref_path = format!("repos/{repository}/git/ref/pull/{pr_number}/merge");
    let merge_ref = reader
        .get(&merge_ref_path, true)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?;
    let merge_sha = merge_ref
        .as_ref()
        .and_then(|value| value.as_object())
        .and_then(|fields| fields.get("object"))
        .map(|object| json_string(Some(object), "sha"))
        .unwrap_or_default();
    if !is_full_sha_lower(&merge_sha) {
        return Ok(None);
    }
    let commit_path = format!("repos/{repository}/git/commits/{merge_sha}");
    let merge = reader
        .get(&commit_path, true)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?;
    let Some(merge) = merge else { return Ok(None) };
    let parents = merge
        .as_object()
        .and_then(|fields| fields.get("parents"))
        .and_then(Value::as_array);
    let valid = json_string(Some(&merge), "sha") == merge_sha
        && parents.map(Vec::len) == Some(2)
        && parents
            .and_then(|items| items.first())
            .map(|parent| json_string(Some(parent), "sha"))
            == Some(base_sha.clone())
        && parents
            .and_then(|items| items.get(1))
            .map(|parent| json_string(Some(parent), "sha"))
            == Some(head_sha.to_string());
    if !valid {
        return Ok(None);
    }
    Ok(Some((base_sha, merge_sha)))
}

fn api_tree(reader: &DependencyReader, repository: &str, sha: &str) -> Result<Tree, GateErrorKind> {
    let commit = reader
        .get(&format!("repos/{repository}/git/commits/{sha}"), false)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?
        .ok_or(GateErrorKind::Incomplete)?;
    let tree_sha = commit
        .as_object()
        .and_then(|fields| fields.get("tree"))
        .map(|tree| json_string(Some(tree), "sha"))
        .unwrap_or_default();
    if !is_full_sha_lower(&tree_sha) {
        return Err(GateErrorKind::Incomplete);
    }
    let tree = reader
        .get(&format!("repos/{repository}/git/trees/{tree_sha}?recursive=1"), false)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?
        .ok_or(GateErrorKind::Incomplete)?;
    if tree.as_object().and_then(|fields| fields.get("truncated")).and_then(Value::as_bool) != Some(false) {
        return Err(GateErrorKind::Incomplete);
    }
    let mut result = Tree::new();
    for entry in tree
        .as_object()
        .and_then(|fields| fields.get("tree"))
        .and_then(Value::as_array)
        .ok_or(GateErrorKind::Incomplete)?
    {
        let path = json_string(Some(entry), "path");
        if path.is_empty() || !aw_engine::dependency_gate::is_manifest(&path) {
            continue;
        }
        let mode = json_string(Some(entry), "mode");
        let sha = json_string(Some(entry), "sha");
        let size = entry
            .as_object()
            .and_then(|fields| fields.get("size"))
            .and_then(Value::as_u64)
            .ok_or(GateErrorKind::Invalid)?;
        if result.contains_key(&path)
            || json_string(Some(entry), "type") != "blob"
            || !matches!(mode.as_str(), "100644" | "100755")
            || !is_full_sha_lower(&sha)
        {
            return Err(GateErrorKind::Invalid);
        }
        result.insert(path, Blob { sha, size: Some(size) });
    }
    Ok(result)
}

fn api_blob(reader: &DependencyReader, repository: &str, blob: &Blob) -> Result<String, GateErrorKind> {
    let size = blob.size.ok_or(GateErrorKind::Invalid)?;
    if size > 262_144 {
        return Err(GateErrorKind::Invalid);
    }
    let value = reader
        .get(&format!("repos/{repository}/git/blobs/{}", blob.sha), false)
        .map_err(|failure| GateErrorKind::Api { status: failure.status, kind: failure.kind })?
        .ok_or(GateErrorKind::Incomplete)?;
    let encoded = value
        .as_object()
        .and_then(|fields| fields.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .collect::<String>();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| GateErrorKind::Invalid)?;
    if bytes.len() as u64 != size {
        return Err(GateErrorKind::Invalid);
    }
    String::from_utf8(bytes).map_err(|_| GateErrorKind::Invalid)
}

fn dependency_drift_command(args: &[String]) -> Result<(), GateErrorKind> {
    let mode = &args[0];
    let repository = &args[1];
    let branch = &args[2];
    let base = &args[3];
    let head = &args[4];
    let root = args.get(5).map(String::as_str).unwrap_or(".");
    let (owner, name) = repository.split_once('/').unwrap_or(("", ""));
    if owner != "fongap-labs"
        || name.is_empty()
        || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        || !is_active_branch(branch)
        || !is_full_sha_lower(head)
        || !matches!(mode.as_str(), "local" | "pull")
    {
        return Err(GateErrorKind::Invalid);
    }
    let policy = load_dependency_policy(if mode == "local" { Some(root) } else { None })
        .map_err(|_| GateErrorKind::Invalid)?;
    let today = utc_today().map_err(|_| GateErrorKind::Other)?;

    let (changed, introduced) = if mode == "local" {
        if !is_full_sha_lower(base) || root.is_empty() {
            return Err(GateErrorKind::Invalid);
        }
        compare_dependency_trees(
            &policy,
            repository,
            branch,
            &local_tree(root, base).map_err(|_| GateErrorKind::Invalid)?,
            &local_tree(root, head).map_err(|_| GateErrorKind::Invalid)?,
            |blob| local_blob(root, blob),
            &today,
        )
        .map_err(|_| GateErrorKind::Invalid)?
    } else {
        let reader = DependencyReader::new()?;
        let pr_number: u64 = base.parse().map_err(|_| GateErrorKind::Authorization)?;
        if pr_number == 0 {
            return Err(GateErrorKind::Authorization);
        }
        let scope = read_pr_scope(&reader, repository, pr_number, head, branch)?
            .ok_or(GateErrorKind::Incomplete)?;
        let result = {
            let before = api_tree(&reader, repository, &scope.0)?;
            let after = api_tree(&reader, repository, &scope.1)?;
            compare_dependency_trees(
                &policy,
                repository,
                branch,
                &before,
                &after,
                |blob| api_blob(&reader, repository, blob).map_err(|_| "blob read failed".to_string()),
                &today,
            )
            .map_err(|_| GateErrorKind::Invalid)?
        };
        let current = read_pr_scope(&reader, repository, pr_number, head, branch)?
            .ok_or(GateErrorKind::Incomplete)?;
        if current != scope {
            return Err(GateErrorKind::Incomplete);
        }
        result
    };

    println!("{{\"mode\":\"{}\",\"changed\":{changed},\"introduced\":{introduced}}}", json_escape(&policy.mode));
    if policy.mode == "ratchet" && introduced > 0 {
        eprintln!("{}", dependency_gate_failure_message(GateErrorKind::Drift));
        return Err(GateErrorKind::Drift);
    }
    Ok(())
}

fn runtime_versions(
    policy_path: &str,
    should_write_output: bool,
    root: Option<&str>,
) -> Result<(), String> {
    let raw = read_to_string(policy_path)
        .map_err(|error| format!("Unable to read runtime policy: {error}"))?;
    let policy: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("Runtime policy is invalid: {error}"))?;
    let package_manager = match root {
        None => None,
        Some(root) => {
            let manifest = std::path::Path::new(root).join("package.json");
            match std::fs::metadata(&manifest) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
                Err(_) => {
                    return Err("Invalid project runtime declaration.".to_string());
                }
                Ok(metadata) if !metadata.is_file() || metadata.len() > 262_144 => {
                    return Err("Invalid project runtime declaration.".to_string());
                }
                Ok(_) => {
                    let text = std::fs::read_to_string(&manifest)
                        .map_err(|_| "Invalid project runtime declaration.".to_string())?;
                    let value: Value = serde_json::from_str(&text)
                        .map_err(|_| "Invalid project package declaration.".to_string())?;
                    if !value.is_object() {
                        return Err("Invalid project package declaration.".to_string());
                    }
                    value
                        .get("packageManager")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                }
            }
        }
    };
    let mut plan =
        resolve_runtime_versions(&policy, package_manager.as_deref(), std::env::consts::OS)?;
    let policy_sha256 = format!("{:x}", Sha256::digest(raw.as_bytes()));
    let central_sha = std::env::var("GITHUB_SHA").unwrap_or_default();
    let repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    if (!central_sha.is_empty() && !is_full_sha(&central_sha))
        || (!repository.is_empty() && !is_repository_name(&repository))
        || (std::env::var("GITHUB_ACTIONS").is_ok_and(|value| value == "true")
            && !is_full_sha(&central_sha))
    {
        return Err("Central toolchain snapshot identity is invalid.".to_string());
    }
    let snapshot = json!({
        "schema_version": 1,
        "repository": if repository.is_empty() { Value::Null } else { json!(repository.clone()) },
        "central_sha": if central_sha.is_empty() { Value::Null } else { json!(central_sha.clone()) },
        "policy_path": "policies/dependency-versions.json",
        "policy_sha256": policy_sha256.clone(),
        "toolchain": {
            "node": plan.get("node").and_then(Value::as_str).unwrap_or(""),
            "pnpm": plan.get("pnpm").and_then(Value::as_str).unwrap_or(""),
            "python": plan.get("python").and_then(Value::as_str).unwrap_or(""),
            "rust": plan.get("rust").and_then(Value::as_str).unwrap_or(""),
            "actionlint": plan.get("actionlint").and_then(Value::as_str).unwrap_or(""),
            "wrangler": plan.get("wrangler").and_then(Value::as_str).unwrap_or(""),
        }
    });
    let snapshot_json = serde_json::to_string(&snapshot).map_err(|error| error.to_string())?;
    let snapshot_sha256 = format!("{:x}", Sha256::digest(snapshot_json.as_bytes()));
    plan["policy_sha256"] = json!(policy_sha256.clone());
    plan["central_sha"] = json!(central_sha.clone());
    plan["repository"] = json!(repository.clone());
    plan["snapshot_json"] = json!(snapshot_json.clone());
    plan["snapshot_sha256"] = json!(snapshot_sha256.clone());
    if should_write_output {
        let path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
        if path.is_empty() {
            return Err("GitHub output file is required.".to_string());
        }
        let lines = [
            format!(
                "node={}",
                plan.get("node").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "python={}",
                plan.get("python").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "pnpm={}",
                plan.get("pnpm").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "rust={}",
                plan.get("rust").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "actionlint={}",
                plan.get("actionlint").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "wrangler={}",
                plan.get("wrangler").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "requires_pnpm={}",
                plan.get("requires_pnpm")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
            format!("central_sha={central_sha}"),
            format!("policy_sha256={policy_sha256}"),
            format!("repository={repository}"),
            format!("snapshot_json={snapshot_json}"),
            format!("snapshot_sha256={snapshot_sha256}"),
        ];
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
        writeln!(file, "{}", lines.join("\n"))
            .map_err(|error| format!("Unable to write GitHub output: {error}"))?;
        let environment_path = std::env::var("GITHUB_ENV").unwrap_or_default();
        if !environment_path.is_empty() {
            let environment_lines = [
                format!("AW_NODE_VERSION={}", plan["node"].as_str().unwrap_or("")),
                format!("AW_PNPM_VERSION={}", plan["pnpm"].as_str().unwrap_or("")),
                format!(
                    "AW_PYTHON_VERSION={}",
                    plan["python"].as_str().unwrap_or("")
                ),
                format!("AW_RUST_VERSION={}", plan["rust"].as_str().unwrap_or("")),
                format!(
                    "AW_ACTIONLINT_VERSION={}",
                    plan["actionlint"].as_str().unwrap_or("")
                ),
                format!(
                    "AW_WRANGLER_VERSION={}",
                    plan["wrangler"].as_str().unwrap_or("")
                ),
                format!("AW_TOOLCHAIN_POLICY_SHA256={policy_sha256}"),
                format!("AW_TOOLCHAIN_CENTRAL_SHA={central_sha}"),
            ];
            let mut environment = OpenOptions::new()
                .create(true)
                .append(true)
                .open(environment_path)
                .map_err(|error| format!("Unable to open GitHub environment file: {error}"))?;
            writeln!(environment, "{}", environment_lines.join("\n"))
                .map_err(|error| format!("Unable to write GitHub environment file: {error}"))?;
        }
        let summary_path = std::env::var("GITHUB_STEP_SUMMARY").unwrap_or_default();
        if !summary_path.is_empty() {
            let summary = format!(
                "## Central toolchain snapshot\n\n- Control revision: `{}`\n- Policy SHA-256: `{policy_sha256}`\n- Snapshot SHA-256: `{snapshot_sha256}`\n- Node.js {}; pnpm {}; Python {}; Rust {}; actionlint {}; Wrangler {}\n\n",
                if central_sha.is_empty() { "local" } else { &central_sha },
                plan["node"].as_str().unwrap_or(""),
                plan["pnpm"].as_str().unwrap_or(""),
                plan["python"].as_str().unwrap_or(""),
                plan["rust"].as_str().unwrap_or(""),
                plan["actionlint"].as_str().unwrap_or(""),
                plan["wrangler"].as_str().unwrap_or(""),
            );
            let mut summary_file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(summary_path)
                .map_err(|error| format!("Unable to open GitHub summary file: {error}"))?;
            summary_file
                .write_all(summary.as_bytes())
                .map_err(|error| format!("Unable to write GitHub summary file: {error}"))?;
        }
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&plan).map_err(|error| error.to_string())?
    );
    Ok(())
}

fn central_ci_plan(
    base: &str,
    head: &str,
    root: &str,
    policy_dir: &str,
    windows: &str,
    force: &str,
) -> Result<(), String> {
    if !matches!(windows, "true" | "false") || !matches!(force, "true" | "false") {
        return Err("Central CI capability flags must be true or false.".to_string());
    }
    let root = std::path::Path::new(root);
    let context = detect_context(base, head, root, std::path::Path::new(policy_dir))?;
    let shared_output = std::env::var("AW_SHARED_CHANGE_SET_OUTPUT").unwrap_or_default();
    if !shared_output.is_empty() {
        let fields = [
            "changed_files",
            "acmr_paths",
            "acmrt_paths",
            "acr_paths",
            "acmrd_paths",
        ];
        let lines: Vec<String> = fields
            .iter()
            .map(|field| {
                let values = context
                    .get(*field)
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .map(|item| serde_json::to_string(item.as_str().unwrap_or("")))
                            .collect::<Result<Vec<String>, _>>()
                            .unwrap_or_default()
                            .join(", ")
                    })
                    .unwrap_or_default();
                format!("  \"{field}\": [{values}]")
            })
            .collect();
        write(&shared_output, format!("{{\n{}\n}}\n", lines.join(",\n")))
            .map_err(|error| format!("Unable to write shared change set: {error}"))?;
    }
    let plan = resolve_central_ci_plan(&context, windows == "true", force == "true")?;
    if let Ok(change_record) = std::env::var("CHANGE_RECORD_JSON") {
        if !change_record.is_empty() {
            let record: Value = serde_json::from_str(&change_record)
                .map_err(|_| "Change record context is invalid.".to_string())?;
            let mut pr_context = context.clone();
            pr_context
                .as_object_mut()
                .ok_or("Central CI change context is malformed.")?
                .insert("change_record".to_string(), record);
            let context_path = std::env::temp_dir().join("pr-context.json");
            write(
                &context_path,
                format!(
                    "{}\n",
                    serde_json::to_string(&pr_context)
                        .map_err(|error| error.to_string())?
                ),
            )
            .map_err(|error| format!("Unable to write PR context: {error}"))?;
        }
    }
    let output_path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
    if !output_path.is_empty() {
        let areas = plan
            .get("change_areas")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| item.as_str().unwrap_or(""))
                    .collect::<Vec<&str>>()
                    .join(",")
            })
            .unwrap_or_default();
        let lines = [
            format!(
                "tier={}",
                plan.get("tier").and_then(Value::as_str).unwrap_or("")
            ),
            format!(
                "full_ci_required={}",
                plan.get("full_ci_required")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
            format!(
                "run_linux={}",
                plan.get("run_linux")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
            format!(
                "run_windows={}",
                plan.get("run_windows")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
            format!(
                "change_areas={}",
                if areas.is_empty() { "none" } else { &areas }
            ),
            format!(
                "reason={}",
                plan.get("reason").and_then(Value::as_str).unwrap_or("")
            ),
        ];
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(output_path)
            .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
        writeln!(file, "{}", lines.join("\n"))
            .map_err(|error| format!("Unable to write GitHub output: {error}"))?;
    }
    let mut result = plan;
    let object = result
        .as_object_mut()
        .ok_or("Central CI plan is malformed.")?;
    object.insert(
        "changed_file_count".to_string(),
        json!(context
            .get("changed_files")
            .and_then(Value::as_array)
            .map_or(0, Vec::len)),
    );
    object.insert(
        "risk".to_string(),
        context.get("risk").cloned().unwrap_or(Value::Null),
    );
    println!(
        "{}",
        serde_json::to_string(&result).map_err(|error| error.to_string())?
    );
    Ok(())
}

fn privacy_push_preflight(root: &str, policy: &str, remote: &str) -> Result<(), String> {
    let mut input = String::new();
    std::io::stdin()
        .take(65_537)
        .read_to_string(&mut input)
        .map_err(|_| "Git push reference input could not be read.".to_string())?;
    let updates = parse_push_ref_updates(&input)?;
    let summary = check_push_ref_updates(
        std::path::Path::new(root),
        std::path::Path::new(policy),
        remote,
        &updates,
    )?;
    if !summary.violations.is_empty() {
        for (rule, count) in &summary.violations {
            eprintln!("Privacy pre-push blocked: {rule} ({count})");
        }
        return Err("Privacy pre-push blocked unsafe commit history.".to_string());
    }
    println!(
        "Privacy pre-push passed ({} new commits checked).",
        summary.checked_commits
    );
    Ok(())
}

fn resolve_pr_plan_command(
    context_argument: &str,
    review_mode: &str,
    effort: &str,
    model: &str,
    agent: &str,
    policy_dir: &str,
) -> Result<(), String> {
    let (ai_agents, warning) = parse_ai_agent_config_or_default(
        &std::env::var("AW_AI_AGENT_CONFIG").unwrap_or_default(),
    );
    if let Some(warning) = warning {
        eprintln!("{warning}");
    }
    let policies = load_policies(policy_dir, ai_agents)?;
    let context_text = read_context_argument(context_argument, |path| {
        read_to_string(path).map_err(|error| format!("Unable to read PR context: {error}"))
    })?;
    let context: Value = serde_json::from_str(&context_text)
        .map_err(|_| "::error::Invalid PR context format.".to_string())?;
    let plan = resolve_plan(
        &context,
        &policies,
        &PlanOptions {
            review_mode: review_mode.to_string(),
            effort_override: effort.to_string(),
            model_override: model.to_string(),
            agent_override: agent.to_string(),
        },
    )?;
    let output = serde_json::to_string(&plan)
        .map_err(|error| format!("Unable to serialize PR plan: {error}"))?;

    let output_path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
    if !output_path.is_empty() {
        let base_path = std::env::temp_dir().join("pr-plan.base.json");
        write(&base_path, format!("{output}\n"))
            .map_err(|error| format!("Unable to write base plan: {error}"))?;
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&output_path)
            .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
        let flag = |key: &str| plan.get(key).and_then(Value::as_bool).unwrap_or(false);
        let text = |key: &str| plan.get(key).and_then(Value::as_str).unwrap_or("");
        let number = |key: &str| plan.get(key).and_then(Value::as_i64).unwrap_or(0);
        writeln!(
            file,
            "ci_required={}\nreview_required={}\ntriage_required={}\ntriage_model={}\ntriage_timeout={}",
            flag("ci_required"),
            flag("review_required"),
            flag("triage_required"),
            text("triage_model"),
            number("triage_timeout")
        )
        .map_err(|error| format!("Unable to write GitHub output: {error}"))?;
    }

    println!("{output}");
    Ok(())
}

fn append_github_output(lines: &[String]) -> Result<(), String> {
    let path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
    if path.is_empty() {
        return Ok(());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
    writeln!(file, "{}", lines.join("\n"))
        .map_err(|error| format!("Unable to write GitHub output: {error}"))
}

fn policy_exit(result: PolicyResult<()>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{}", error.message);
            ExitCode::from(error.code)
        }
    }
}

fn read_policy_file(path: &str, message: &str) -> PolicyResult<Value> {
    let raw = read_to_string(path).map_err(|_| PolicyError::new(message, 65))?;
    serde_json::from_str(&raw).map_err(|_| PolicyError::new(message, 65))
}

fn repository_grants() -> PolicyResult<(String, Value)> {
    let repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let configured_owner = std::env::var("GITHUB_REPOSITORY_OWNER").ok();
    let owner = resolve_repository_owner(&repository, configured_owner.as_deref())?;
    let raw = std::env::var("AW_REPOSITORY_POLICY").unwrap_or_default();
    let versioned = read_policy_file(
        "policies/repository-access.json",
        "::error::Repository access policy is invalid JSON.",
    )?;
    let is_actions = std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true");
    let (grants, _) = effective_repository_grants(&raw, &versioned, &owner, is_actions)?;
    let value = serde_json::to_value(&grants)
        .map_err(|_| PolicyError::new("::error::Repository access policy is invalid.", 65))?;
    Ok((repository, value))
}

/// Default branch of one governed repository, read from the central policy.
fn default_branch_of(repository: &str) -> PolicyResult<String> {
    let value = read_policy_file(
        "policies/rulesets.json",
        "Managed branch policy is unavailable.",
    )?;
    aw_engine::policy::parse_branch_policy(&value)?
        .default_branch(repository)
        .map(str::to_string)
        .ok_or_else(|| PolicyError::new("Repository branch policy is unavailable.", 65))
}

fn resolve_branch_policy_command(args: &[String]) -> PolicyResult<()> {
    let usage = "Usage: aw-engine resolve-branch-policy [--repository <owner/name>] [--branch <branch>] [policy-dir]";
    let mut branch = None;
    let mut repository = None;
    let mut policy_dir = "policies";
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--branch" | "--repository" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| PolicyError::new(usage, 64))?;
                let slot = if args[index] == "--branch" {
                    &mut branch
                } else {
                    &mut repository
                };
                if slot.replace(value.as_str()).is_some() {
                    return Err(PolicyError::new(usage, 64));
                }
                index += 2;
            }
            _ => {
                if index + 1 != args.len() {
                    return Err(PolicyError::new(usage, 64));
                }
                policy_dir = &args[index];
                index += 1;
            }
        }
    }
    let policy = read_policy_file(
        &format!("{policy_dir}/rulesets.json"),
        "Managed branch policy is unavailable.",
    )?;
    let contract = read_policy_file(
        &format!("{policy_dir}/gate-contract.json"),
        "Gate contract is unavailable or malformed.",
    )?;
    // Full resolution describes the running repository unless one is named.
    let environment_repository = std::env::var("GITHUB_REPOSITORY").ok();
    let repository = repository.or_else(|| {
        if branch.is_none() {
            environment_repository
                .as_deref()
                .filter(|value| aw_engine::is_repository_name(value))
        } else {
            None
        }
    });
    let lines = resolve_branch_policy_output(&policy, &contract, branch, repository)?;
    append_github_output(&lines).map_err(|error| PolicyError::new(error, 65))
}

fn validate_release_route_command(args: &[String]) -> PolicyResult<()> {
    let [policy_path, repository, branch, version] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine validate-release-route <policy> <repository> <branch> <version>",
            64,
        ));
    };
    let policy = read_policy_file(policy_path, "Release route policy is unavailable.")?;
    aw_engine::policy::assert_release_route_version(&policy, repository, branch, version)
}

fn repository_policy_command(args: &[String]) -> PolicyResult<()> {
    let (control, policy) = repository_grants()?;
    match args {
        [command, capability] if command == "list" => {
            if !REPOSITORY_CAPABILITIES.contains(&capability.as_str()) {
                return Err(PolicyError::new(
                    "Usage: aw-engine repository-policy <list CAPABILITY | validate REPOSITORY CAPABILITY>",
                    64,
                ));
            }
            let repositories = repositories_for_capability(&policy, capability)?;
            if repositories.is_empty() {
                return Err(PolicyError::new(
                    format!("::error::AW_REPOSITORY_POLICY has no repositories with capability: {capability}."),
                    65,
                ));
            }
            let control_owner = control.split('/').next().unwrap_or("");
            let mut names = Vec::new();
            for repository in &repositories {
                let (owner, name) = repository.split_once('/').unwrap_or(("", ""));
                if control_owner.is_empty()
                    || !owner.eq_ignore_ascii_case(control_owner)
                    || name.is_empty()
                {
                    return Err(PolicyError::new(
                        format!(
                            "::error::GitHub App repository scope must stay within {}.",
                            if control_owner.is_empty() {
                                "the control owner"
                            } else {
                                control_owner
                            }
                        ),
                        77,
                    ));
                }
                names.push(name.to_string());
            }
            let intake_target =
                std::env::var("AW_INTAKE_TARGET_REPOSITORY").unwrap_or_default();
            let scan = should_run_intake_capability(&policy, capability, &intake_target)?;
            let lines = vec![
                format!(
                    "repositories={}",
                    serde_json::to_string(&repositories)
                        .map_err(|_| PolicyError::new("Repository policy is invalid.", 65))?
                ),
                format!("repositories_csv={}", names.join(",")),
                format!(
                    "read_repositories_csv={}",
                    intake_read_repository_names(&control, &names)?
                ),
                format!("scan={scan}"),
            ];
            append_github_output(&lines).map_err(|error| PolicyError::new(error, 65))?;
            println!(
                "Repository policy resolved: {capability} -> {} repositories.",
                repositories.len()
            );
            Ok(())
        }
        [command, repository, capability] if command == "validate" => {
            if !REPOSITORY_CAPABILITIES.contains(&capability.as_str()) {
                return Err(PolicyError::new(
                    "Usage: aw-engine repository-policy <list CAPABILITY | validate REPOSITORY CAPABILITY>",
                    64,
                ));
            }
            validate_policy_repository_capability(repository, &policy, capability)?;
            println!("Repository policy validated: {repository} -> {capability}.");
            Ok(())
        }
        _ => Err(PolicyError::new(
            "Usage: aw-engine repository-policy <list CAPABILITY | validate REPOSITORY CAPABILITY>",
            64,
        )),
    }
}

fn resolved_deploy_manifest_json(
    resolved: &aw_engine::deploy_manifest::ResolvedDeployManifest,
) -> Value {
    json!({
        "schema_version": resolved.schema_version,
        "repository": resolved.repository,
        "source_sha": resolved.source_sha,
        "product": resolved.product,
        "product_directory": resolved.product_directory,
        "environment": resolved.environment,
        "adapter": resolved.adapter,
        "automatic": resolved.automatic,
        "push_paths": resolved.push_paths,
        "schedule": resolved.schedule,
        "declares_triggers": resolved.declares_triggers,
        "root": resolved.root,
        "entrypoint": resolved.entrypoint,
        "ignore_docs_only": resolved.ignore_docs_only,
        "runner_profile": resolved.runner_profile,
        "runner_backend": resolved.runner_backend,
        "trust_domain": resolved.trust_domain,
        "runner_labels_json": resolved.runner_labels_json,
    })
}

fn resolve_deploy_manifest_command(args: &[String]) -> PolicyResult<()> {
    let [repository, source_sha, product, environment] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine resolve-deploy-manifest <repository> <source-sha> <product> <environment>",
            64,
        ));
    };
    let token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    let raw_repository_policy = std::env::var("AW_REPOSITORY_POLICY").unwrap_or_default();
    if token.is_empty() || raw_repository_policy.is_empty() {
        return Err(PolicyError::new(
            "AW_CONTROL_TOKEN and AW_REPOSITORY_POLICY are required.",
            77,
        ));
    }
    let repository_policy: Value = serde_json::from_str(&raw_repository_policy)
        .map_err(|_| PolicyError::new("AW_REPOSITORY_POLICY must be valid JSON.", 65))?;
    let mut runner_policy_text = String::new();
    std::io::stdin()
        .read_to_string(&mut runner_policy_text)
        .map_err(|_| PolicyError::new("Deploy runner policy is unavailable.", 65))?;
    let runner_policy: Value = serde_json::from_str(&runner_policy_text)
        .map_err(|_| PolicyError::new("Deploy runner policy is invalid JSON.", 65))?;
    let selection = DeploySelection {
        product: (!product.is_empty()).then(|| product.clone()),
        environment: (!environment.is_empty()).then(|| environment.clone()),
    };
    let client = GithubClient::from_env(&token);
    let resolved = resolve_deploy_manifest(
        repository,
        source_sha,
        &repository_policy,
        &runner_policy,
        &client,
        &selection,
    )?;
    let result = resolved_deploy_manifest_json(&resolved);
    println!("{result}");
    Ok(())
}

fn resolve_deploy_manifests_command(args: &[String]) -> PolicyResult<()> {
    let [repository, source_sha, product] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine resolve-deploy-manifests <repository> <source-sha> <product>",
            64,
        ));
    };
    let token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    let raw_repository_policy = std::env::var("AW_REPOSITORY_POLICY").unwrap_or_default();
    if token.is_empty() || raw_repository_policy.is_empty() {
        return Err(PolicyError::new(
            "AW_CONTROL_TOKEN and AW_REPOSITORY_POLICY are required.",
            77,
        ));
    }
    let repository_policy: Value = serde_json::from_str(&raw_repository_policy)
        .map_err(|_| PolicyError::new("AW_REPOSITORY_POLICY must be valid JSON.", 65))?;
    let mut runner_policy_text = String::new();
    std::io::stdin()
        .read_to_string(&mut runner_policy_text)
        .map_err(|_| PolicyError::new("Deploy runner policy is unavailable.", 65))?;
    let runner_policy: Value = serde_json::from_str(&runner_policy_text)
        .map_err(|_| PolicyError::new("Deploy runner policy is invalid JSON.", 65))?;
    let client = GithubClient::from_env(&token);
    let resolved = resolve_deploy_manifests(
        repository,
        source_sha,
        &repository_policy,
        &runner_policy,
        &client,
        (!product.is_empty()).then_some(product.as_str()),
    )?;
    let result = resolved
        .iter()
        .map(resolved_deploy_manifest_json)
        .collect::<Vec<_>>();
    println!("{}", Value::Array(result));
    Ok(())
}

fn resolve_github_api_scope_command(args: &[String]) -> PolicyResult<()> {
    let capability = match args {
        [capability] => capability,
        _ => {
            return Err(PolicyError::new(
                "Usage: aw-engine resolve-github-api-scope <managed|CAPABILITY>",
                64,
            ))
        }
    };
    if capability != "managed" && !REPOSITORY_CAPABILITIES.contains(&capability.as_str()) {
        return Err(PolicyError::new(
            "Usage: aw-engine resolve-github-api-scope <managed|CAPABILITY>",
            64,
        ));
    }
    let (control, policy) = repository_grants()?;
    let target = std::env::var("TARGET_REPOSITORY").unwrap_or_default();
    let scope = resolve_github_api_scope(&target, &control, &policy, capability)?;
    append_github_output(&[
        format!("owner={}", scope.owner),
        format!("repository_name={}", scope.repository_name),
        format!("is_control_repository={}", scope.is_control_repository),
    ])
    .map_err(|error| PolicyError::new(error, 65))?;
    println!(
        "GitHub App API scope validated: {}/{}.",
        scope.owner, scope.repository_name
    );
    Ok(())
}

fn native_ci_enrollment_command(args: &[String]) -> PolicyResult<()> {
    let [repository, private_flag, event_action, pr_number, rest @ ..] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine native-ci-enrollment <repository> <private> <event-action> <pr-number> [branch]",
            64,
        ));
    };
    if rest.len() > 1 {
        return Err(PolicyError::new(
            "Usage: aw-engine native-ci-enrollment <repository> <private> <event-action> <pr-number> [branch]",
            64,
        ));
    }
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch policy is unavailable.",
    )?;
    let branch = match rest.first() {
        Some(branch) => branch.clone(),
        None => default_branch_of(repository)?,
    };
    let policy = read_policy_file(
        "policies/private-ci-pilots.json",
        "Native private CI pilot policy is unavailable.",
    )?;
    let enabled = resolve_native_ci_pilot(
        &policy,
        repository,
        private_flag,
        event_action,
        pr_number,
        &branch,
        &branch_policy,
    )?;
    append_github_output(&[format!("enabled={enabled}")])
        .map_err(|error| PolicyError::new(error, 65))?;
    println!("Private native evidence pilot enabled: {enabled}");
    Ok(())
}

fn native_ref_enrollment_command(args: &[String]) -> PolicyResult<()> {
    let [repository, private_flag, event_action, pr_number] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine native-ref-enrollment <repository> <private> <event-action> <pr-number>",
            64,
        ));
    };
    let policy = read_policy_file(
        "policies/private-ref-callers.json",
        "Private main CI enrollment policy is unavailable.",
    )?;
    let enabled =
        resolve_native_ref_enrollment(&policy, repository, private_flag, event_action, pr_number)?;
    append_github_output(&[format!("enabled={enabled}")])
        .map_err(|error| PolicyError::new(error, 65))?;
    println!("Private source-owned main evidence enrolled: {enabled}");
    Ok(())
}

fn dependency_lock_integrity_command(args: &[String]) -> PolicyResult<()> {
    let [root, base, head] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine dependency-lock-integrity <target-root> <base-sha> <head-sha>",
            64,
        ));
    };
    let findings = check_changed_npm_locks(root, base, head)?;
    for code in &findings {
        eprintln!("::error::Dependency integrity violation [{code}]; source details suppressed.");
    }
    if !findings.is_empty() {
        return Err(PolicyError::new(
            format!(
                "Dependency integrity gate failed ({} categories).",
                findings.len()
            ),
            1,
        ));
    }
    println!("Dependency integrity gate passed (offline npm lockfile preflight).");
    Ok(())
}

fn github_json_optional(path: &str) -> Result<Option<Value>, String> {
    match github_json(path) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.contains("HTTP 404") => Ok(None),
        Err(error) => Err(error),
    }
}

fn resolve_release_repositories_command() -> PolicyResult<()> {
    let (control, grants) = repository_grants()?;
    let names = scoped_release_repositories(&grants, &control)?;
    append_github_output(&[format!("repositories_csv={}", names.join(","))])
        .map_err(|error| PolicyError::new(error, 65))?;
    println!(
        "Release scope includes {} managed repositories.",
        names.len()
    );
    Ok(())
}

fn install_packaging_tools_command(args: &[String]) -> PolicyResult<()> {
    let [target_text, directory] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine install-packaging-tools <target-json> <output-directory>",
            64,
        ));
    };
    let github_env = std::env::var("GITHUB_ENV").unwrap_or_default();
    if github_env.is_empty() {
        return Err(PolicyError::new(
            "Usage: aw-engine install-packaging-tools <target-json> <output-directory>",
            64,
        ));
    }
    let target: Value = serde_json::from_str(target_text)
        .map_err(|_| PolicyError::new("Packaging target must be valid JSON.", 65))?;
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    install_packaging_verification_tools(&target, directory, &github_env, &contract)
}

fn verify_packaging_asset_command(args: &[String]) -> PolicyResult<()> {
    let [target, names, asset, mode] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine verify-packaging-asset <target-json> <names-json> <asset> <native|structural>",
            64,
        ));
    };
    let target: Value = serde_json::from_str(target)
        .map_err(|_| PolicyError::new("Packaging verification input is invalid.", 65))?;
    let names: Value = serde_json::from_str(names)
        .map_err(|_| PolicyError::new("Packaging verification input is invalid.", 65))?;
    if !target.is_object() || !names.is_object() {
        return Err(PolicyError::new(
            "Packaging verification input is invalid.",
            65,
        ));
    }
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    let result = aw_engine::asset_verify::verify_asset(
        &target,
        &names,
        std::path::Path::new(asset),
        mode,
        &contract,
    )
    .map_err(|error| PolicyError::new(format!("::error::{error}"), 66))?;
    println!("{result}");
    Ok(())
}

fn extract_packaging_asset_command(args: &[String]) -> PolicyResult<()> {
    let [target, names, asset, destination] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine extract-packaging-asset <target-json> <names-json> <asset> <destination>",
            64,
        ));
    };
    let target: Value = serde_json::from_str(target)
        .map_err(|_| PolicyError::new("Packaging extraction input is invalid.", 65))?;
    let names: Value = serde_json::from_str(names)
        .map_err(|_| PolicyError::new("Packaging extraction input is invalid.", 65))?;
    if !target.is_object() || !names.is_object() {
        return Err(PolicyError::new(
            "Packaging extraction input is invalid.",
            65,
        ));
    }
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    let packaging = aw_engine::packaging::parse_packaging_target(&target, &contract)?;
    if !matches!(packaging.format.as_str(), "zip" | "tar.gz") {
        return Err(PolicyError::new(
            "Only ZIP and TAR.GZ packaging assets can be extracted.",
            65,
        ));
    }
    let result = aw_engine::asset_verify::extract_packaging_asset(
        &target,
        &names,
        std::path::Path::new(asset),
        std::path::Path::new(destination),
        &contract,
    )
    .map_err(|error| PolicyError::new(format!("::error::{error}"), 66))?;
    println!("{result}");
    Ok(())
}

fn create_packaging_archive_command(args: &[String]) -> PolicyResult<()> {
    let [format, output, cwd, members @ ..] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine create-packaging-archive zip <output> <cwd> <members...>",
            64,
        ));
    };
    if format != "zip" {
        return Err(PolicyError::new(
            "Only ZIP packaging archives are created by the engine.",
            65,
        ));
    }
    if members.is_empty() {
        return Err(PolicyError::new(
            "Usage: aw-engine create-packaging-archive zip <output> <cwd> <members...>",
            64,
        ));
    }
    let entries = aw_engine::asset_verify::create_zip_archive(
        std::path::Path::new(output),
        std::path::Path::new(cwd),
        members,
    )
    .map_err(|error| PolicyError::new(format!("::error::{error}"), 66))?;
    println!(
        "{}",
        json!({"format": "zip", "entries": entries})
    );
    Ok(())
}

fn verify_release_output_command() -> PolicyResult<()> {
    let directory = std::env::var("RELEASE_OUTPUT_DIR").unwrap_or_default();
    let build_id = std::env::var("RELEASE_BUILD_ID").unwrap_or_default();
    let report = std::env::var("RELEASE_VERIFICATION_REPORT").unwrap_or_default();
    if directory.is_empty() || build_id.is_empty() || report.is_empty() {
        return Err(PolicyError::new(
            "Release packaging verification inputs are incomplete.",
            64,
        ));
    }
    let target: Value = serde_json::from_str(
        &std::env::var("PACKAGING_TARGET_JSON").unwrap_or_default(),
    )
    .map_err(|_| PolicyError::new("Packaging target must be valid JSON.", 65))?;
    let assets: Value = serde_json::from_str(
        &std::env::var("PACKAGING_ASSETS_JSON").unwrap_or_default(),
    )
    .map_err(|_| PolicyError::new("Packaging asset list must be valid JSON.", 65))?;
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    verify_release_output(&directory, &target, &assets, &build_id, &report, &contract)
}

// Read the source manifest at its exact checked-out path and use the same
// version binding as release-build, attestation and publication. No JSON
// is sent through a PowerShell native command-line argument.
fn resolve_release_packaging_command(args: &[String]) -> PolicyResult<()> {
    let [manifest_path, build_id, version, contract_path] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine resolve-release-packaging <manifest> <build-id> <version> <contract>",
            64,
        ));
    };
    let contract = read_policy_file(contract_path, "Release build contract is unavailable.")?;
    let source = read_policy_file(manifest_path, "Release build manifest is unavailable.")?;
    let mut manifest = aw_engine::release::parse_release_build_manifest(&source, &contract)?;
    aw_engine::release::bind_release_archive_names(&mut manifest, version, &contract)?;
    let packaging = manifest
        .builds
        .iter()
        .find(|build| build.id == *build_id)
        .and_then(|build| build.packaging.as_ref())
        .ok_or_else(|| PolicyError::new("Release build packaging is unavailable.", 65))?;
    let names = packaging_name_environment(packaging, &contract)?;
    println!("{}", json!({
        "packaging": packaging,
        "environment": names.lines().collect::<Vec<_>>(),
    }));
    Ok(())
}

fn export_packaging_names_command(args: &[String]) -> PolicyResult<()> {
    let [target, rest @ ..] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine export-packaging-names <target-json> [contract]",
            64,
        ));
    };
    if rest.len() > 1 {
        return Err(PolicyError::new(
            "Usage: aw-engine export-packaging-names <target-json> [contract]",
            64,
        ));
    }
    let contract_path = rest
        .first()
        .map(String::as_str)
        .unwrap_or("contracts/release-build.json");
    let contract_text = read_to_string(contract_path).map_err(|_| {
        PolicyError::new("Release build contract is unavailable.", 65)
    })?;
    let contract: Value = serde_json::from_str(&contract_text)
        .map_err(|_| PolicyError::new("Release build contract is invalid.", 65))?;
    let target: Value = serde_json::from_str(target)
        .map_err(|_| PolicyError::new("The packaging target is invalid.", 65))?;
    let environment = packaging_name_environment(&target, &contract)?;
    println!("{environment}");
    Ok(())
}

fn task_ops_variable_handoff_command(args: &[String]) -> PolicyResult<()> {
    let stable = default_branch_of("fongap-labs/action-worker")?;
    let stable_ref = format!("refs/heads/{stable}");
    if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true")
        || std::env::var("GITHUB_REPOSITORY").as_deref() != Ok("fongap-labs/action-worker")
        || std::env::var("GITHUB_REF").as_deref() != Ok(stable_ref.as_str())
    {
        return Err(PolicyError::new(
            "Task ops Variable handoff requires approved default-branch Actions.",
            77,
        ));
    }
    let mode = args.first().map(String::as_str).unwrap_or("");
    if mode != "export" && mode != "import" {
        return Err(PolicyError::new(
            "Task ops Variable handoff mode is invalid.",
            64,
        ));
    }
    let repository = std::env::var("TASK_SOURCE_REPOSITORY").unwrap_or_default();
    let project = std::env::var("PROJECT").unwrap_or_default();
    let from_ops = if mode == "export" {
        std::env::var("CLOUDFLARE_ACCOUNT_ID_PRIMARY").ok()
    } else {
        std::env::var("AW_TASK_ACCOUNT_ID_FROM_OPS").ok()
    };
    let from_job = if mode == "import" {
        std::env::var("CLOUDFLARE_ACCOUNT_ID_PRIMARY").ok()
    } else {
        None
    };
    let value = approved_task_ops_account_id(
        &repository,
        &project,
        from_ops.as_deref(),
        from_job.as_deref(),
    )?;
    if mode == "export" {
        let Some(value) = value else {
            return Err(PolicyError::new(
                "Approved task ops Account ID is unavailable.",
                77,
            ));
        };
        if std::env::var("GITHUB_OUTPUT").unwrap_or_default().is_empty() {
            return Err(PolicyError::new(
                "Missing trusted Actions output.",
                77,
            ));
        }
        append_text_file("GITHUB_OUTPUT", &[format!("account_id={value}")])
            .map_err(|error| PolicyError::new(error, 65))?;
    } else if let Some(value) = value {
        if std::env::var("GITHUB_ENV").unwrap_or_default().is_empty() {
            return Err(PolicyError::new(
                "Missing trusted Actions environment.",
                77,
            ));
        }
        append_text_file("GITHUB_ENV", &[format!("{TASK_OPS_VARIABLE}={value}")])
            .map_err(|error| PolicyError::new(error, 65))?;
    }
    println!("Approved task ops account metadata validated; no Secret or account value logged.");
    Ok(())
}

fn validate_repository_variables_command() -> PolicyResult<()> {
    let runner_temp = std::env::var("RUNNER_TEMP").unwrap_or_default();
    if runner_temp.is_empty() {
        return Err(PolicyError::new("::error::RUNNER_TEMP is not set.", 1));
    }
    let path = std::path::Path::new(&runner_temp).join("action-worker-repository-vars.json");
    let raw = read_to_string(path).map_err(|_| {
        PolicyError::new("::error::Repository Variables snapshot is missing.", 1)
    })?;
    let snapshot: Value = serde_json::from_str(&raw).map_err(|_| {
        PolicyError::new("::error::Repository Variables snapshot is missing.", 1)
    })?;
    let environment: std::collections::BTreeMap<String, String> = std::env::vars().collect();
    validate_snapshot(&snapshot, &environment)?;
    println!("Repository Variables runtime check passed.");
    Ok(())
}

fn wait_ci_evidence_command(args: &[String]) -> PolicyResult<()> {
    let mut args = args.to_vec();
    let is_snapshot = args.last().map(String::as_str) == Some("--snapshot");
    if is_snapshot {
        args.pop();
    }
    if args.len() != 4 && args.len() != 5 {
        return Err(PolicyError::new(
            "Usage: aw-engine wait-ci-evidence <repository> <head-sha> <policy-file> <pr-number> [branch] [--snapshot]",
            64,
        ));
    }
    let repository = &args[0];
    let head_sha = &args[1];
    let policy_path = &args[2];
    let pr_number_text = &args[3];
    let valid_pr = !pr_number_text.starts_with('0')
        && pr_number_text.bytes().all(|byte| byte.is_ascii_digit())
        && pr_number_text.parse::<u64>().unwrap_or(0) > 0;
    if !valid_pr {
        return Err(PolicyError::new("::error::Invalid CI pull request number.", 65));
    }
    if !aw_engine::is_repository_name(repository) {
        return Err(PolicyError::new("::error::Invalid CI repository.", 65));
    }
    if !aw_engine::is_full_sha(head_sha) {
        return Err(PolicyError::new("::error::Invalid CI head SHA.", 65));
    }
    let policy_raw = read_to_string(policy_path)
        .map_err(|_| PolicyError::new("CI policy file is unavailable.", 65))?;
    let policy: Value = serde_json::from_str(&policy_raw)
        .map_err(|_| PolicyError::new("CI policy file is invalid.", 65))?;
    let ci = policy.get("ci").filter(|value| value.is_object()).cloned().unwrap_or_else(|| json!({}));
    let number = |key: &str, fallback: f64| -> f64 {
        ci.get(key).and_then(Value::as_f64).unwrap_or(fallback)
    };
    let poll_seconds = number("poll_seconds", 15.0);
    let timeout_minutes = number("timeout_minutes", 20.0);
    if poll_seconds.fract() != 0.0 || !(5.0..=120.0).contains(&poll_seconds) {
        return Err(PolicyError::new("::error::CI poll_seconds must be 5-120 seconds.", 65));
    }
    if timeout_minutes.fract() != 0.0 || !(1.0..=120.0).contains(&timeout_minutes) {
        return Err(PolicyError::new("::error::CI timeout_minutes must be 1-120 minutes.", 65));
    }
    let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    if status_token.is_empty() {
        return Err(PolicyError::new(
            "::error::Missing required AW_STATUS_API_TOKEN. Grant a scoped GitHub App token with Commit statuses read or write in the calling workflow. No token fallback is permitted.",
            77,
        ));
    }
    let control_token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    if control_token.is_empty() || !aw_engine::is_repository_name(&control_repository) {
        return Err(PolicyError::new(
            "::error::Central CI evidence authority is unavailable.",
            65,
        ));
    }
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch policy is unavailable.",
    )?;
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)?;
    let target_branch = match args.get(4) {
        Some(branch) => branch.clone(),
        None => parsed_branches
            .default_branch(repository)
            .ok_or_else(|| {
                PolicyError::new("::error::CI target repository is not governed.", 65)
            })?
            .to_string(),
    };
    if parsed_branches.get(repository, &target_branch).is_none() {
        return Err(PolicyError::new(
            "::error::CI target branch is not governed.",
            65,
        ));
    }
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let control = GithubClient::from_env(&control_token);
    let status = GithubClient::from_env(&status_token);
    let routing = RoutingReader {
        control: &control,
        status: &status,
    };
    wait_for_central_status(
        &routing,
        &authority,
        &contract,
        &branch_policy,
        repository,
        head_sha,
        &control_repository,
        poll_seconds as u64,
        timeout_minutes as u64,
        Some(pr_number_text.parse().unwrap_or(0)),
        &target_branch,
        is_snapshot,
        &mut |milliseconds| std::thread::sleep(Duration::from_millis(milliseconds)),
    )
}

#[allow(clippy::too_many_lines)]
fn publish_pr_review_command(args: &[String]) -> PolicyResult<()> {
    if args.len() < 6 || args.len() > 8 {
        return Err(PolicyError::new(
            "Usage: aw-engine publish-pr-review <repository> <pr-number> <status> <run-url> <plan-file> <result-file> [queued] [deploy-gap-hint]",
            64,
        ));
    }
    let repository = &args[0];
    let pr_number = &args[1];
    let raw_status = &args[2];
    let run_url = &args[3];
    let plan_path = &args[4];
    let result_path = &args[5];
    let review_state = args.get(6).map(String::as_str).unwrap_or("");
    let deploy_gap_hint = args.get(7).map(String::as_str).unwrap_or("");
    if !["", "queued", "finished"].contains(&review_state) {
        return Err(PolicyError::new(
            format!("::error::Invalid AI Review state: {review_state}."),
            64,
        ));
    }
    if !aw_engine::is_repository_name(repository) {
        return Err(PolicyError::new(
            format!("::error::Invalid repository: {repository}."),
            64,
        ));
    }
    if pr_number.starts_with('0') || !pr_number.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PolicyError::new(
            format!("::error::Invalid PR number: {pr_number}."),
            64,
        ));
    }
    let issue_token = std::env::var("AW_ISSUE_API_TOKEN").unwrap_or_default();
    let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    if issue_token.is_empty() || status_token.is_empty() {
        return Err(PolicyError::new(
            "::error::Missing required scoped GitHub App token. Grant Issues write and Commit statuses read in the calling workflow. No token fallback is permitted.",
            77,
        ));
    }
    let control_token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    if control_token.is_empty() || !aw_engine::is_repository_name(&control_repository) {
        return Err(PolicyError::new(
            "::error::PR review publication requires issue and control credentials.",
            77,
        ));
    }
    let expected_head_sha = std::env::var("HEAD_SHA").unwrap_or_default();
    if !aw_engine::is_full_sha(&expected_head_sha) {
        return Err(PolicyError::new(
            "::error::PR review publication requires the exact head SHA.",
            64,
        ));
    }
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let merge_blocked_label = contract_value
        .get("advisory")
        .and_then(|advisory| advisory.get("merge_blocked_label"))
        .and_then(Value::as_str)
        .filter(|label| !label.is_empty())
        .ok_or_else(|| {
            PolicyError::new("Invalid gate contract: merge-blocked label is malformed.", 65)
        })?
        .to_string();
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let issue = GithubClient::from_env(&issue_token);
    let status = GithubClient::from_env(&status_token);
    let control = GithubClient::from_env(&control_token);
    publish_review(
        repository,
        pr_number,
        raw_status,
        run_url,
        plan_path,
        result_path,
        review_state,
        deploy_gap_hint,
        &expected_head_sha,
        &control_repository,
        &issue,
        &status,
        &control,
        &contract,
        &authority,
        &merge_blocked_label,
    )
}

fn dispatch_central_ci_command(args: &[String]) -> PolicyResult<()> {
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let inputs = aw_engine::dispatch::parse_dispatch_args(args, &branch_policy)?;
    let (_, grants) = repository_grants()?;
    let policy_text = read_to_string(&inputs.policy_path)
        .map_err(|_| PolicyError::new("Central CI execution policy is unavailable.", 65))?;
    // The execution policy still validates here; branch-specific gate names come
    // from the gate contract, never from a default-branch override.
    serde_json::from_str::<Value>(&policy_text)
        .map_err(|_| PolicyError::new("Central CI execution policy is invalid.", 65))?;
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    let control_token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    let dispatch_token = std::env::var("AW_DISPATCH_API_TOKEN").unwrap_or_default();
    if status_token.is_empty() || control_token.is_empty() || dispatch_token.is_empty() {
        return Err(PolicyError::new(
            "::error::Missing required scoped GitHub App token. Grant Commit statuses write, control reads and Contents write dispatch in the calling workflow. No token fallback is permitted.",
            77,
        ));
    }
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let control_sha = std::env::var("GITHUB_SHA").unwrap_or_default();
    let attempt = std::env::var("GITHUB_RUN_ATTEMPT").unwrap_or_else(|_| "1".to_string());
    let status_client = GithubClient::from_env(&status_token);
    let control_client = GithubClient::from_env(&control_token);
    let dispatch_client = GithubClient::from_env(&dispatch_token);
    let routing = RoutingReader {
        control: &control_client,
        status: &status_client,
    };
    let outcome = run_dispatch_central_ci(
        &inputs,
        &routing,
        &status_client,
        &dispatch_client,
        &contract,
        &branch_policy,
        &grants,
        &authority,
        &control_repository,
        &control_sha,
        aw_engine::branch_ci::current_time_ms(),
        &attempt,
    )?;
    println!("{}", outcome.message);
    if outcome.deferred {
        append_github_output(&["deferred=true".to_string()])
            .map_err(|error| PolicyError::new(error, 65))?;
    }
    Ok(())
}

fn resolve_branch_ci_ref_command(args: &[String]) -> PolicyResult<()> {
    let [repository, requested_sha, requested_branch] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine resolve-branch-ci-ref <repository> <requested-sha> <requested-branch>",
            64,
        ));
    };
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    let request_id = std::env::var("REQUEST_ID").unwrap_or_default();
    let valid_request = !request_id.is_empty()
        && request_id.len() <= 128
        && request_id.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-')
        });
    if token.is_empty()
        || status_token.is_empty()
        || std::env::var("SCHEMA_VERSION").as_deref() != Ok("1")
        || !valid_request
    {
        return Err(PolicyError::new(
            "Branch CI request identity or credentials are invalid.",
            64,
        ));
    }
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let control = GithubClient::from_env(&token);
    let status = GithubClient::from_env(&status_token);
    let routing = RoutingReader {
        control: &control,
        status: &status,
    };
    let revalidation = std::env::var("REVALIDATION").as_deref() == Ok("true");
    let facts = resolve_branch_ci_ref_facts(
        &routing,
        repository,
        requested_sha,
        requested_branch,
        &branch_policy,
        &contract,
        &authority,
        revalidation,
        &control_repository,
        &mut |milliseconds| std::thread::sleep(Duration::from_millis(milliseconds)),
    )?;
    append_github_output(&facts.output_lines())
        .map_err(|error| PolicyError::new(error, 65))?;
    if facts.should_run {
        println!("Central CI admitted for {} branch request.", facts.role);
    } else {
        println!("Central CI skipped for {} branch request.", facts.role);
    }
    Ok(())
}

fn validate_control_access_command(args: &[String]) -> PolicyResult<()> {
    let [repository, pr_number] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine validate-control-access <repository> <pr-number>",
            64,
        ));
    };
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(PolicyError::new(
            "::error::A repository-scoped GitHub read credential is required.",
            77,
        ));
    }
    let client = GithubClient::from_env(&token);
    let head = validate_control_access(&client, repository, pr_number)?;
    println!("repository={repository}");
    println!("pr_number={pr_number}");
    println!("head_sha={head}");
    Ok(())
}

fn check_review_target_command(args: &[String]) -> PolicyResult<()> {
    let [repository, pr_number, head_sha] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine check-review-target <repository> <pr-number> <head-sha>",
            64,
        ));
    };
    if !aw_engine::is_repository_name(repository) {
        return Err(PolicyError::new(
            format!("::error::Invalid repository: {repository}."),
            64,
        ));
    }
    if pr_number.starts_with('0') || !pr_number.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PolicyError::new(
            format!("::error::Invalid PR number: {pr_number}."),
            64,
        ));
    }
    if !aw_engine::is_full_sha(head_sha) {
        return Err(PolicyError::new("::error::Invalid review head SHA.", 64));
    }
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    if status_token.is_empty() {
        return Err(PolicyError::new(
            "::error::Missing required AW_STATUS_API_TOKEN. Grant a scoped GitHub App token with Commit statuses read or write in the calling workflow. No token fallback is permitted.",
            77,
        ));
    }
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    if token.is_empty() || !aw_engine::is_repository_name(&control_repository) {
        return Err(PolicyError::new(
            "::error::Review target authority is unavailable.",
            65,
        ));
    }
    let pull_client = GithubClient::from_env(&token);
    let pull = pull_client
        .get(&format!("repos/{repository}/pulls/{pr_number}"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let status_client = GithubClient::from_env(&status_token);
    let status = status_client
        .get(&format!(
            "repos/{repository}/commits/{head_sha}/status"
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let authority = StatusAuthority::from_env()?;
    let target = evaluate_review_target(
        &pull,
        &status,
        head_sha,
        &control_repository,
        repository,
        &authority,
    );
    append_github_output(&[format!("current={}", target.current)])
        .map_err(|error| PolicyError::new(error, 65))?;
    if target.current {
        println!("Review target confirmed: {repository}#{pr_number}@{head_sha}");
    } else {
        println!(
            "::notice::AI Review skipped for {repository}#{pr_number}@{head_sha}: {}.",
            target.reason
        );
    }
    Ok(())
}

fn check_status_owner_command(args: &[String]) -> PolicyResult<()> {
    let [repository, sha, run_url, rest @ ..] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine check-status-owner <repository> <sha> <run-url> [context]",
            64,
        ));
    };
    if rest.len() > 1 {
        return Err(PolicyError::new(
            "Usage: aw-engine check-status-owner <repository> <sha> <run-url> [context]",
            64,
        ));
    }
    let context = rest.first().cloned().unwrap_or_else(|| "PR Governance".to_string());
    if !aw_engine::is_repository_name(repository) {
        return Err(PolicyError::new(
            format!("ERROR: invalid repository: {repository}"),
            64,
        ));
    }
    if !aw_engine::is_full_sha(sha) {
        return Err(PolicyError::new("ERROR: invalid commit SHA.", 64));
    }
    if run_url.is_empty() {
        return Err(PolicyError::new("ERROR: run URL is required.", 64));
    }
    let token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(PolicyError::new(
            "::error::Missing required AW_STATUS_API_TOKEN. Grant a scoped GitHub App token with Commit statuses read or write in the calling workflow. No token fallback is permitted.",
            77,
        ));
    }
    let client = GithubClient::from_env(&token);
    let response = client
        .get(&format!("repos/{repository}/commits/{sha}/status"))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let statuses = response
        .get("statuses")
        .and_then(Value::as_array)
        .ok_or_else(|| PolicyError::new("GitHub API returned an invalid response.", 65))?;
    let mut matching: Vec<&Value> = statuses
        .iter()
        .filter(|item| item.get("context").and_then(Value::as_str) == Some(context.as_str()))
        .collect();
    matching.sort_by(|left, right| {
        let date = |value: &Value| value.get("created_at").and_then(Value::as_str).unwrap_or("").to_string();
        date(right).cmp(&date(left))
    });
    let latest = matching.first().copied();
    let target = latest
        .and_then(|value| value.get("target_url"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let authority = StatusAuthority::from_env()?;
    let subject = Subject {
        repository: repository.clone(),
        sha: sha.clone(),
        context: context.clone(),
    };
    if target == run_url
        && latest.is_some_and(|value| authority.validate(value, &subject, None))
    {
        append_github_output(&["current=true".to_string()])
            .map_err(|error| PolicyError::new(error, 65))?;
        println!("Current run still owns {context} for {repository}@{sha}.");
        return Ok(());
    }
    let message = format!(
        "Current run no longer owns {context} for {repository}@{sha}; latest target is {}.",
        if target.is_empty() { "<none>" } else { target }
    );
    if std::env::var_os("GITHUB_OUTPUT").is_some() {
        append_github_output(&["current=false".to_string()])
            .map_err(|error| PolicyError::new(error, 65))?;
        eprintln!("{message}");
        return Ok(());
    }
    Err(PolicyError::new(message, 3))
}

fn append_text_file(variable: &str, lines: &[String]) -> Result<(), String> {
    let path = std::env::var(variable).unwrap_or_default();
    if path.is_empty() {
        return Ok(());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Unable to open {variable}: {error}"))?;
    writeln!(file, "{}", lines.join("\n"))
        .map_err(|error| format!("Unable to write {variable}: {error}"))
}

fn apply_ai_triage_command(args: &[String]) -> PolicyResult<()> {
    let [plan_path, result_path, triage_path, review_path] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine apply-ai-triage <base-plan-file> <triage-result-file> <triage-policy-file> <review-policy-file>",
            64,
        ));
    };
    let result_text = match read_to_string(result_path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            "{\"status\":\"skipped\",\"reason\":\"not_run\"}".to_string()
        }
        Err(error) => return Err(PolicyError::new(error.to_string(), 1)),
    };
    let read_json = |path: &str, message: &str| -> PolicyResult<Value> {
        let raw = read_to_string(path).map_err(|_| {
            PolicyError::new(format!("ERROR: required file not found: {path}"), 65)
        })?;
        serde_json::from_str(&raw).map_err(|_| PolicyError::new(message, 65))
    };
    let plan = read_json(plan_path, "ERROR: invalid base plan.")?;
    let triage_value: Value = serde_json::from_str(&result_text)
        .map_err(|_| PolicyError::new("ERROR: invalid triage result.", 65))?;
    let triage_policy = read_json(triage_path, "ERROR: invalid triage policy.")?;
    let review_policy = read_json(review_path, "ERROR: invalid review policy.")?;
    let ai_agents = parse_ai_agent_config(&std::env::var("AW_AI_AGENT_CONFIG").unwrap_or_default())?;
    let output = apply_triage(
        &plan,
        &triage_value,
        &triage_policy,
        &review_policy,
        &ai_agents,
    )?;
    let json = serde_json::to_string(&output)
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    if std::env::var_os("GITHUB_OUTPUT").is_some() {
        write("/tmp/pr-plan.json", format!("{json}\n"))
            .map_err(|error| PolicyError::new(error.to_string(), 1))?;
        let field = |key: &str| as_string(output.get(key));
        append_github_output(&[
            format!("ci_required={}", js_string(output.get("ci_required"))),
            format!("review_required={}", js_string(output.get("review_required"))),
            format!("review_agent={}", field("review_agent")),
            format!("review_model={}", field("review_model")),
            format!("review_rule={}", field("review_rule")),
            format!(
                "review_llm_timeout={}",
                js_string(output.get("review_llm_timeout"))
            ),
            format!(
                "review_task_timeout={}",
                js_string(output.get("review_task_timeout"))
            ),
            format!(
                "review_concurrency={}",
                js_string(output.get("review_concurrency"))
            ),
            format!(
                "review_resume_attempts={}",
                js_string(output.get("review_resume_attempts"))
            ),
            format!(
                "review_resume_backoff_seconds={}",
                js_string(output.get("review_resume_backoff_seconds"))
            ),
            format!("review_effort={}", field("review_effort")),
        ])
        .map_err(|error| PolicyError::new(error, 1))?;
        let triage = output
            .get("triage")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        append_text_file(
            "GITHUB_STEP_SUMMARY",
            &[
                "### Review Route".to_string(),
                String::new(),
                format!("- triage: {}", as_string(triage.get("status"))),
                format!("- action: {}", as_string(triage.get("action"))),
                format!("- agent: {}", as_string(output.get("review_agent"))),
                format!(
                    "- model: {}",
                    {
                        let model = as_string(output.get("review_model"));
                        if model.is_empty() {
                            "none".to_string()
                        } else {
                            model
                        }
                    }
                ),
            ],
        )
        .map_err(|error| PolicyError::new(error, 1))?;
    }
    println!("{json}");
    Ok(())
}

fn validate_ci_evidence_command(args: &[String]) -> PolicyResult<()> {
    let path = match args {
        [path] => path,
        _ => {
            return Err(PolicyError::new(
                "Usage: aw-engine validate-ci-evidence <evidence-json>",
                64,
            ))
        }
    };
    let raw = match read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(PolicyError::new(
                format!("::error::Missing CI Evidence: {path}"),
                65,
            ))
        }
        Err(error) => return Err(PolicyError::new(error.to_string(), 1)),
    };
    let value: Value = serde_json::from_str(&raw).map_err(|error| PolicyError::new(error.to_string(), 1))?;
    validate_evidence(&value)?;
    println!(
        "CI evidence passed: run={} gate={} workflow={}",
        value.get("run_id").map(ToString::to_string).unwrap_or_default(),
        value.get("gate_job").and_then(Value::as_str).unwrap_or(""),
        value
            .get("conclusion")
            .and_then(Value::as_str)
            .unwrap_or("missing")
    );
    Ok(())
}

fn central_ci_enrollment_command(args: &[String]) -> ExitCode {
    let result = (|| -> Result<(), String> {
        let mode = args.first().map(String::as_str).unwrap_or("");
        let token = std::env::var("AW_INVENTORY_TOKEN").unwrap_or_default();
        let stable = default_branch_of("fongap-labs/action-worker")
            .map_err(|error| error.message)?;
        let stable_ref = format!("refs/heads/{stable}");
        if std::env::var("GITHUB_REPOSITORY").as_deref() != Ok("fongap-labs/action-worker")
            || std::env::var("GITHUB_REF").as_deref() != Ok(stable_ref.as_str())
            || token.is_empty()
            || !matches!(mode, "plan" | "apply")
        {
            return Err(
                "Central CI enrollment requires the trusted default-branch workflow and a read token."
                    .to_string(),
            );
        }
        let reader = GithubClient::from_env(&token);
        let writer_token = std::env::var("AW_CI_WRITE_TOKEN").unwrap_or_default();
        let targets_json = std::env::var("AW_CI_TARGETS_JSON").unwrap_or_default();
        let branch_policy = read_policy_file(
            "policies/rulesets.json",
            "Managed branch role policy is unavailable.",
        )
        .map_err(|error| error.message)?;
        let outcome = run_central_ci_enrollment(
            &reader,
            &writer_token,
            mode,
            &targets_json,
            &branch_policy,
        )?;
        for mask in &outcome.masks {
            println!("{mask}");
        }
        append_github_output(&outcome.outputs)
            .map_err(|_| "GitHub output file could not be written.".to_string())?;
        println!("{}", outcome.message);
        Ok(())
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("::error::Central CI enrollment failed: {error}; repository details withheld.");
            ExitCode::from(1)
        }
    }
}

fn enroll_organization_repositories_command() -> ExitCode {
    let result = (|| -> Result<(), String> {
        let inventory_token = std::env::var("AW_INVENTORY_TOKEN").unwrap_or_default();
        let write_token = std::env::var("AW_REPOSITORY_WRITE_TOKEN").unwrap_or_default();
        let read_token = std::env::var("GITHUB_TOKEN").unwrap_or_default();
        let stable = default_branch_of(ONBOARDING_CONTROL).map_err(|error| error.message)?;
        let stable_ref = format!("refs/heads/{stable}");
        if std::env::var("GITHUB_REPOSITORY").as_deref() != Ok(ONBOARDING_CONTROL)
            || std::env::var("GITHUB_REF").as_deref() != Ok(stable_ref.as_str())
            || inventory_token.is_empty()
            || write_token.is_empty()
            || read_token.is_empty()
        {
            return Err(
                "Only the trusted Action Worker default-branch workflow may reconcile the organization."
                    .to_string(),
            );
        }
        let raw = std::fs::read_to_string("policies/repository-access.json")
            .map_err(|_| "Repository access policy is unavailable.".to_string())?;
        let base: Value = serde_json::from_str(&raw)
            .map_err(|_| "Repository access policy is invalid JSON.".to_string())?;
        let inventory = GithubClient::from_env(&inventory_token);
        let read = GithubClient::from_env(&read_token);
        let write = GithubClient::from_env(&write_token);
        run_onboarding(&inventory, &read, &write, &base, &stable)
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("::error::Organization enrollment failed: {error}");
            ExitCode::from(1)
        }
    }
}

fn central_secret_scan_command(args: &[String]) -> ExitCode {
    let usage = || {
        eprintln!(
            "Usage: aw-engine central-secret-scan <target-root> <base-sha> <head-sha> [config] [baseline-policy]"
        );
        ExitCode::from(64)
    };
    let [target, base, head, rest @ ..] = args else {
        return usage();
    };
    if rest.len() > 2 {
        return usage();
    }
    let mode = std::env::var("AW_GITLEAKS_MODE").unwrap_or_else(|_| "enforce".to_string());
    if !matches!(mode.as_str(), "warn" | "enforce") {
        eprintln!("AW_GITLEAKS_MODE must be warn or enforce.");
        return ExitCode::from(64);
    }
    let options = ScanOptions {
        target,
        base,
        head,
        config: rest.first().map(String::as_str).unwrap_or(""),
        baseline_policy: rest
            .get(1)
            .map(String::as_str)
            .unwrap_or("policies/source-import-baselines.json"),
    };
    match run_scan(&options, &mode) {
        Ok(0) => ExitCode::SUCCESS,
        Ok(_) => ExitCode::from(1),
        Err(error) if error.cannot_run => {
            if mode == "warn" {
                println!(
                    "::warning::central secret scan could not run and was skipped: {}",
                    error.message
                );
                ExitCode::SUCCESS
            } else {
                eprintln!("::error::central secret scan could not run: {}", error.message);
                ExitCode::from(1)
            }
        }
        Err(error) => {
            eprintln!("{}", error.message);
            ExitCode::from(if error.message.starts_with("Usage")
                || error.message.starts_with("AW_GITLEAKS_MODE")
                || error.message.contains("full commit SHAs")
            {
                64
            } else {
                65
            })
        }
    }
}

fn verify_deploy_credential_environment_command() -> PolicyResult<()> {
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    let stable = default_branch_of("fongap-labs/action-worker")?;
    let stable_ref = format!("refs/heads/{stable}");
    if std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true")
        || std::env::var("GITHUB_REPOSITORY").as_deref() != Ok("fongap-labs/action-worker")
        || std::env::var("GITHUB_REF").as_deref() != Ok(stable_ref.as_str())
        || token.is_empty()
    {
        return Err(PolicyError::new(
            "Credential Environment preflight requires approved central Actions.",
            77,
        ));
    }
    let repository = std::env::var("AW_CONTROL_REPOSITORY").unwrap_or_default();
    let environment = std::env::var("DEPLOY_CREDENTIAL_ENVIRONMENT").unwrap_or_default();
    let mut get = |path: &str| github_json_optional(path);
    assert_existing_credential_environment(&mut get, &repository, &environment)?;
    println!("Credential Environment exists; no Secret metadata was accessed.");
    Ok(())
}

fn merge_group_ci_command() -> Result<(), (u8, String)> {
    let payload_text = std::env::var("PAYLOAD").unwrap_or_default();
    let payload: Value = serde_json::from_str(&payload_text)
        .map_err(|_| (64, "Merge group CI payload is not JSON.".to_string()))?;
    let request =
        parse_merge_group_ci_request(&payload).map_err(|error| (error.code, error.message))?;
    if std::env::var("GH_TOKEN").unwrap_or_default().is_empty() {
        return Err((
            77,
            "GH_TOKEN is required to re-read the merge group.".to_string(),
        ));
    }
    let mut get = |path: &str| github_json_optional(path);
    let live = verify_live_merge_group(&mut get, &request).map_err(|error| (65, error))?;
    if !live {
        println!("::notice::Merge group was rebuilt or removed; the stale queue commit is not tested.");
    }
    append_github_output(&[
        format!("repository={}", request.repository),
        "pr_number=0".to_string(),
        format!("target_branch={}", request.target_branch),
        format!("base_sha={}", request.base_sha),
        format!("head_sha={}", request.head_sha),
        format!("control_ref={}", request.head_sha),
        format!("merge_group_ref={}", request.head_ref),
        format!("should_run={live}"),
    ])
    .map_err(|error| (65, error))?;
    println!(
        "Merge group CI request resolved: {}, live={live}",
        request.target_branch
    );
    Ok(())
}

fn resolve_ci_control_ref_command(args: &[String]) -> Result<(), (u8, String)> {
    let usage = || {
        (
            64,
            "Usage: aw-engine resolve-ci-control-ref <repository> <pr-number> <expected-head-sha>"
                .to_string(),
        )
    };
    let [repository, pr_number, expected_head_sha] = args else {
        return Err(usage());
    };
    let token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(usage());
    }
    let pull = github_json_with_token(&format!("repos/{repository}/pulls/{pr_number}"), &token)
        .map_err(|error| (65, error))?;
    let mut files = Vec::new();
    let mut reached_end = false;
    for page in 1..=100 {
        let response = github_json_with_token(
            &format!("repos/{repository}/pulls/{pr_number}/files?per_page=100&page={page}"),
            &token,
        )
        .map_err(|error| (65, error))?;
        let rows = response.as_array().ok_or_else(|| {
            (
                65,
                "GitHub API returned an invalid response.".to_string(),
            )
        })?;
        for row in rows {
            let filename = row.get("filename").and_then(Value::as_str).unwrap_or("");
            if filename.is_empty() {
                return Err((
                    65,
                    "GitHub API returned a PR file without a filename.".to_string(),
                ));
            }
            files.push(filename.to_string());
        }
        if rows.len() < 100 {
            reached_end = true;
            break;
        }
    }
    if !reached_end {
        return Err((
            65,
            "PR file list exceeds the supported pagination limit.".to_string(),
        ));
    }
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch policy is unavailable.",
    )
    .map_err(|error| (error.code, error.message))?;
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)
        .map_err(|error| (error.code, error.message))?;
    let target_branch = match std::env::var("AW_CI_TARGET_BRANCH") {
        Ok(branch) => branch,
        Err(_) => parsed_branches
            .default_branch(repository)
            .map(str::to_string)
            .ok_or_else(|| (65, "CI target repository is not governed.".to_string()))?,
    };
    let decision = resolve_ci_control_decision(
        repository,
        expected_head_sha,
        &pull,
        &files,
        &target_branch,
        false,
        &branch_policy,
    )
    .map_err(|error| (error.code, error.message))?;
    append_github_output(&[
        format!("candidate_control={}", decision.candidate_control),
        format!("control_changed={}", decision.control_changed),
        format!("control_ref={}", decision.control_ref),
    ])
    .map_err(|error| (65, error))?;
    println!(
        "{}",
        json!({
            "candidate_control": decision.candidate_control,
            "control_changed": decision.control_changed,
            "control_ref": decision.control_ref
        })
    );
    Ok(())
}

fn validate_ai_endpoint_access_command(args: &[String]) -> PolicyResult<()> {
    if !args.is_empty() {
        return Err(PolicyError::new(
            "Usage: aw-engine validate-ai-endpoint-access",
            64,
        ));
    }
    let gateway = std::env::var("AI_ENDPOINT_URL").unwrap_or_default();
    let token = std::env::var("AI_ENDPOINT_TOKEN").unwrap_or_default();
    if gateway.is_empty() || token.is_empty() {
        return Err(PolicyError::new(
            "ERROR: AI_ENDPOINT_URL and AI_ENDPOINT_TOKEN are required.",
            65,
        ));
    }
    let config =
        parse_ai_agent_config(&std::env::var("AW_AI_AGENT_CONFIG").unwrap_or_default())?;
    let explicit_model = std::env::var("AI_ENDPOINT_REQUIRED_MODEL").unwrap_or_default();
    let required = required_pr_ai_models(&config, &explicit_model)?;
    let client = CurlProbeClient;
    let authorization = vec![("Authorization".to_string(), format!("Bearer {token}"))];
    let mut wait = |milliseconds: u64| std::thread::sleep(Duration::from_millis(milliseconds));
    let mut notice = |reason: &str, attempt: u32, wait_ms: u64| {
        eprintln!(
            "::warning::AI endpoint probe transient {reason}; retry {attempt}/2 after {wait_ms}ms."
        );
    };
    let models = request_with_transient_retry(
        &client,
        "GET",
        &resolve_models_endpoint(&gateway),
        &authorization,
        None,
        15_000,
        3,
        &mut wait,
        &mut notice,
    )?;
    if !(200..300).contains(&models.status) {
        return Err(PolicyError::new(
            format!(
                "ERROR: AI endpoint model access check returned HTTP {}.",
                models.status
            ),
            65,
        ));
    }
    let payload: Value = serde_json::from_slice(&models.body)
        .map_err(|_| PolicyError::new("ERROR: AI endpoint /v1/models returned non-JSON content.", 65))?;
    let visible = visible_model_ids(&payload)?;
    let missing: Vec<&str> = required
        .iter()
        .map(String::as_str)
        .filter(|model| !visible.iter().any(|item| item == model))
        .collect();
    if !missing.is_empty() {
        return Err(PolicyError::new(
            format!(
                "ERROR: Configured AI endpoint credential cannot call required PR AI model(s): {}. Visible models: {}.",
                missing.join(", "),
                if visible.is_empty() {
                    "none".to_string()
                } else {
                    visible.join(", ")
                }
            ),
            65,
        ));
    }
    let probe_model = if explicit_model.trim().is_empty() {
        required.first().cloned().unwrap_or_default()
    } else {
        explicit_model.trim().to_string()
    };
    let body = serde_json::to_vec(&json!({
        "model": probe_model,
        "messages": [{"role": "user", "content": "Reply with OK."}],
        "max_tokens": 96,
        "stream": false
    }))
    .map_err(|_| PolicyError::new("ERROR: AI endpoint probe request is invalid.", 65))?;
    let mut completion_headers = authorization.clone();
    completion_headers.push(("Content-Type".to_string(), "application/json".to_string()));
    let completion = request_with_transient_retry(
        &client,
        "POST",
        &resolve_completions_endpoint(&gateway),
        &completion_headers,
        Some(&body),
        60_000,
        3,
        &mut wait,
        &mut notice,
    )?;
    if !(200..300).contains(&completion.status) {
        return Err(PolicyError::new(
            format!(
                "ERROR: AI endpoint inference probe for {probe_model} returned HTTP {}.",
                completion.status
            ),
            65,
        ));
    }
    let completion_body: Value = serde_json::from_slice(&completion.body).map_err(|_| {
        PolicyError::new(
            "ERROR: AI endpoint inference probe returned invalid JSON.",
            65,
        )
    })?;
    if !completion_has_text(&completion_body) {
        return Err(PolicyError::new(
            "ERROR: AI endpoint inference probe returned no usable response text.",
            65,
        ));
    }
    println!(
        "AI endpoint inference verified for {probe_model}. Visible models: {}.",
        visible.join(", ")
    );
    Ok(())
}

fn central_ci_pr_scope_command(args: &[String]) -> ExitCode {
    let usage = || {
        eprintln!(
            "Usage: aw-engine central-ci-pr-scope <head-sha> <target-branch> <managed-branches-json>"
        );
        ExitCode::from(64)
    };
    let [expected, target, managed_json] = args else {
        return usage();
    };
    if expected.is_empty() || target.is_empty() || managed_json.is_empty() {
        return usage();
    }
    let managed: Value = match serde_json::from_str(managed_json) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("Invalid managed-branches JSON.");
            return ExitCode::from(64);
        }
    };
    let Value::Array(items) = managed else {
        eprintln!("Invalid managed-branches JSON.");
        return ExitCode::from(64);
    };
    let mut managed = Vec::new();
    for item in items {
        let Some(item) = item.as_str() else {
            eprintln!("Invalid managed-branches JSON.");
            return ExitCode::from(64);
        };
        managed.push(item.to_string());
    }
    let input = match std::io::read_to_string(std::io::stdin()) {
        Ok(input) => input,
        Err(_) => {
            eprintln!("Invalid pull-request JSON.");
            return ExitCode::from(65);
        }
    };
    let pull: Value = match serde_json::from_str(&input) {
        Ok(value) => value,
        Err(_) => {
            eprintln!("Invalid pull-request JSON.");
            return ExitCode::from(65);
        }
    };
    if is_current_central_ci_pr_scope(&pull, expected, target, &managed) {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn verify_private_docs_command(args: &[String]) -> PolicyResult<()> {
    if args == ["--trees"] {
        let mut input = String::new();
        std::io::stdin().take(2 * 1024 * 1024 + 1).read_to_string(&mut input)
            .map_err(|_| PolicyError::new("Private docs tree request is unavailable.", 65))?;
        if input.len() > 2 * 1024 * 1024 {
            return Err(PolicyError::new("Private docs tree request is too large.", 65));
        }
        return aw_engine::docs_bootstrap::verify_private_docs_trees_json(&input);
    }
    let mut args = args.to_vec();
    let is_central = args.first().map(String::as_str) == Some("--central");
    if is_central {
        args.remove(0);
    }
    let is_ref = args.first().map(String::as_str) == Some("--ref");
    if is_central && is_ref {
        return Err(PolicyError::new("Private docs verifier modes cannot be combined.", 64));
    }
    if is_ref {
        args.remove(0);
    }
    let [target, control, worker] = args.as_slice() else {
        return Err(PolicyError::new(
            "Usage: aw-engine verify-private-docs [--ref|--central] <target-root> <control-root> <worker-root> | --trees",
            64,
        ));
    };
    let base = std::env::var("CENTRAL_CI_BASE_SHA").unwrap_or_default();
    let head = std::env::var("CENTRAL_CI_HEAD_SHA").unwrap_or_default();
    let shard = std::env::var("CENTRAL_CI_SHARD").unwrap_or_default();
    let pr_number = std::env::var("CENTRAL_CI_PR_NUMBER").unwrap_or_default();
    let target_repository = std::env::var("TARGET_REPOSITORY").unwrap_or_default();
    let target_private = std::env::var("TARGET_PRIVATE").unwrap_or_default();
    aw_engine::docs_bootstrap::verify_private_docs_bootstrap(
        &aw_engine::docs_bootstrap::PrivateDocsInputs {
            target_root: target,
            control_root: control,
            base: &base,
            head: &head,
            shard: &shard,
            is_native_ci: !is_ref && !is_central,
            pr_number: &pr_number,
            target_repository: &target_repository,
            target_private: &target_private,
            worker_root: worker,
        },
    )
}

fn private_ci_plan_command(args: &[String]) -> PolicyResult<()> {
    let root = match args {
        [root] if !root.starts_with("--") => root,
        _ => {
            return Err(PolicyError::new(
                "Usage: aw-engine private-ci-plan <control-root>",
                64,
            ))
        }
    };
    let plan = plan_from_trusted_control(root)?;
    let shards = serde_json::to_string(&plan.linux_shards)
        .map_err(|_| PolicyError::new("Private CI plan is invalid.", 65))?;
    append_github_output(&[
        format!("linux_shards={shards}"),
        format!("has_windows={}", plan.has_windows),
        format!("is_docs_only={}", plan.is_docs_only),
    ])
    .map_err(|error| PolicyError::new(error, 65))?;
    println!(
        "Private CI plan accepted: {} Linux shard(s), Windows={}",
        plan.linux_shards.len(),
        plan.has_windows
    );
    Ok(())
}

fn pr_merge_preflight_command(args: &[String]) -> PolicyResult<()> {
    let [repository, number, head_sha, base_sha] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine pr-merge-preflight <repository> <number> <head-sha> <base-sha>",
            64,
        ));
    };
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    let pr_number: u64 = number
        .parse()
        .map_err(|_| PolicyError::new("PR number is invalid.", 64))?;
    let valid_number = !number.starts_with('0')
        && number.bytes().all(|byte| byte.is_ascii_digit())
        && pr_number > 0;
    if !valid_number || token.is_empty() {
        return Err(PolicyError::new(
            "Usage: aw-engine pr-merge-preflight <repository> <number> <head-sha> <base-sha>",
            64,
        ));
    }
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch policy is unavailable.",
    )?;
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)?;
    let target_branch = match std::env::var("AW_PR_TARGET_BRANCH") {
        Ok(branch) => branch,
        Err(_) => parsed_branches
            .default_branch(repository)
            .ok_or_else(|| {
                PolicyError::new("PR target repository is not governed.", 65)
            })?
            .to_string(),
    };
    let mut compared = false;
    for attempt in 1..=MERGEABILITY_RETRY_DELAYS_MS.len() + 1 {
        let pull = github_json(&format!("repos/{repository}/pulls/{pr_number}"))
            .map_err(|error| PolicyError::new(error, 65))?;
        let mut decision = classify_pr_mergeability(
            &pull,
            repository,
            pr_number,
            head_sha,
            base_sha,
            &target_branch,
            &branch_policy,
        )?;
        if decision == MergePreflightResult::Retry && !compared && parsed_branches.is_default(repository, &target_branch) {
            compared = true;
            let comparison = github_json(&format!("repos/{repository}/compare/{base_sha}...{head_sha}"))
                .map_err(|error| PolicyError::new(error, 65))?;
            decision = classify_unknown_with_comparison(
                &pull, &comparison, repository, pr_number, head_sha, base_sha,
                &target_branch, &branch_policy,
            )?;
        }
        match decision {
            MergePreflightResult::Ready => {
                println!("PR mergeability preflight passed for the current head and base.");
                return Ok(());
            }
            MergePreflightResult::Refresh => {
                append_github_output(&["needs_refresh=true".to_string()])
                    .map_err(|error| PolicyError::new(error, 65))?;
                println!("PR branch is behind main; refresh before starting expensive CI.");
                return Ok(());
            }
            MergePreflightResult::Retry => {
                if let Some(delay) = MERGEABILITY_RETRY_DELAYS_MS.get(attempt - 1)
                {
                    std::thread::sleep(Duration::from_millis(*delay));
                }
            }
        }
    }
    Err(PolicyError::new(
        "::error::GitHub mergeability remains unknown after bounded waiting; re-dispatch once GitHub finishes computing it.",
        75,
    ))
}

fn wait_review_turn_command(args: &[String]) -> Result<(), String> {
    let [repository, workflow, run_id, policy_path] = args else {
        return Err(
            "Usage: aw-engine wait-review-turn <repository> <workflow-file> <run-id> <policy-file>"
                .to_string(),
        );
    };
    if !aw_engine::is_repository_name(repository) {
        return Err(format!("ERROR: invalid repository: {repository}"));
    }
    if run_id.is_empty() || !run_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("ERROR: invalid run id.".to_string());
    }
    let token = std::env::var("GH_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err("ERROR: GH_TOKEN is required.".to_string());
    }
    let raw = read_to_string(policy_path)
        .map_err(|_| "ERROR: review policy is unavailable.".to_string())?;
    let policy: Value =
        serde_json::from_str(&raw).map_err(|_| "ERROR: review policy is invalid.".to_string())?;
    let (poll_seconds, wait_minutes) = queue_policy(&policy)?;
    let deadline = Instant::now() + Duration::from_secs(wait_minutes * 60);
    let initial = poll_seconds * 1000;
    let mut last_owner = String::new();
    let mut attempt = 0u64;
    while Instant::now() < deadline && attempt < MAX_QUEUE_ATTEMPTS {
        attempt += 1;
        let response = github_json(&format!(
            "repos/{repository}/actions/workflows/{workflow}/runs?per_page=100"
        ))?;
        let owner = active_run_owner(&response, run_id)?;
        if owner.is_empty() || &owner == run_id {
            println!("AI Review queue turn acquired: run={run_id}");
            return Ok(());
        }
        if owner != last_owner {
            eprintln!(
                "AI Review queue waiting: run={run_id} owner={owner} (attempt {attempt}/{MAX_QUEUE_ATTEMPTS})"
            );
            last_owner = owner;
        }
        if attempt < MAX_QUEUE_ATTEMPTS && Instant::now() < deadline {
            let fraction = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .subsec_nanos() as f64
                / 1_000_000_000.0;
            std::thread::sleep(Duration::from_millis(backoff_millis(
                attempt,
                initial,
                MAX_POLL_MILLIS,
                fraction,
            )));
        }
    }
    Err(format!(
        "ERROR: AI Review queue wait exceeded {wait_minutes} minute(s) attempts={attempt}."
    ))
}

fn publish_main_write_status(
    authority: &StatusAuthority,
    client: &GithubClient,
    request: &aw_engine::main_write::MainWriteRequest,
    _branch_policy: &Value,
    state: &str,
    description: &str,
) -> PolicyResult<()> {
    let run_url = std::env::var("MAIN_WRITE_RUN_URL").unwrap_or_default();
    let context = "Main Write Guard".to_string();
    let attempt = std::env::var("GITHUB_RUN_ATTEMPT").unwrap_or_else(|_| "1".to_string());
    let signed = authority.sign(
        &aw_engine::status::CommitStatus {
            repository: request.repository.clone(),
            sha: request.head_sha.clone(),
            state: state.to_string(),
            context: context.clone(),
            description: description.to_string(),
            target_url: run_url.clone(),
        },
        &attempt,
    )?;
    let mut body = json!({
        "state": state,
        "context": context,
        "description": signed
    });
    if !run_url.is_empty() {
        body["target_url"] = json!(run_url);
    }
    client
        .request(
            "POST",
            &format!(
                "repos/{}/statuses/{}",
                request.repository, request.head_sha
            ),
            Some(&body),
        )
        .map_err(|error| PolicyError::new(error.message, 65))?;
    Ok(())
}

fn read_json_file(path: &str) -> PolicyResult<Value> {
    let text = read_to_string(path).map_err(|error| PolicyError::new(error.to_string(), 1))?;
    serde_json::from_str(&text).map_err(|error| PolicyError::new(error.to_string(), 1))
}

fn resolve_release_target_command() -> PolicyResult<()> {
    let policy = { repository_grants()?.1 };
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let request: Value = serde_json::from_str(
        &std::env::var("RELEASE_REQUEST_JSON").unwrap_or_default(),
    )
    .map_err(|_| PolicyError::new("RELEASE_REQUEST_JSON must be valid JSON.", 64))?;
    aw_engine::release::validate_release(&request, None, &policy, &branch_policy)?;
    let source = request.get("source_repository").and_then(Value::as_str).unwrap_or("");
    let artifact_repository = request
        .get("artifact_repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let read_token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    if read_token.is_empty() {
        return Err(PolicyError::new(
            "::error::Release App read token is required.",
            77,
        ));
    }
    let run_id = request.get("artifact_run_id").and_then(Value::as_u64).unwrap_or(0);
    let artifact_name = request.get("artifact_name").and_then(Value::as_str).unwrap_or("");
    aw_engine::release_target::assert_artifact_repository(
        artifact_repository,
        &control_repository,
    )?;
    let control = GithubClient::from_env(&read_token);
    let run_path = format!("repos/{artifact_repository}/actions/runs/{run_id}");
    let producer_run = aw_engine::release_target::wait_for_successful_artifact_run(
        &|| {
            control
                .get(&run_path)
                .map_err(|error| PolicyError::new(error.message, 75))
        },
        artifact_repository,
        30,
        &mut |milliseconds| std::thread::sleep(Duration::from_millis(milliseconds)),
    )?;
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)?;
    let default_control_branch = parsed_branches.default_branch(&control_repository).unwrap_or("");
    let adfilter = aw_engine::release_target::is_adfilter_release_request(&request);
    if adfilter {
        let attempt = producer_run.get("run_attempt").and_then(Value::as_u64).unwrap_or(0);
        let jobs = control.get(&format!(
            "repos/{artifact_repository}/actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100"
        )).map_err(|error| PolicyError::new(error.message, 75))?;
        aw_engine::release_target::assert_adfilter_artifact_producer(
            &request, &producer_run, &jobs, default_control_branch,
        )?;
    } else {
        aw_engine::release_target::assert_manual_artifact_producer(
            &request, &producer_run, default_control_branch,
        )?;
    }
    let artifacts = control
        .get(&format!(
            "repos/{artifact_repository}/actions/runs/{run_id}/artifacts?per_page=100"
        ))
        .map_err(|error| PolicyError::new(error.message, 75))?;
    let matching = artifacts
        .get("artifacts")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item.get("name").and_then(Value::as_str) == Some(artifact_name)
                        && item.get("expired").and_then(Value::as_bool) == Some(false)
                })
                .count()
        })
        .unwrap_or(0);
    if matching != 1 {
        return Err(PolicyError::new(
            "::error::Release artifact must be unique and unexpired.",
            66,
        ));
    }
    let artifact_root = std::env::var("RELEASE_ARTIFACT_DIR").unwrap_or_default();
    if artifact_root.is_empty() {
        return Err(PolicyError::new("::error::RELEASE_ARTIFACT_DIR is required.", 64));
    }
    let manifest = read_json_file(&std::path::Path::new(&artifact_root).join("release-manifest.json").to_string_lossy())?;
    let provenance = read_json_file(&std::path::Path::new(&artifact_root).join("release-provenance.json").to_string_lossy())?;
    if adfilter {
        let sha = request.get("source_sha").and_then(Value::as_str).unwrap_or("");
        let public_manifest = control.get(&format!(
            "repos/{source}/contents/output/adfilter/release.json?ref={sha}"
        )).map_err(|error| PolicyError::new(error.message, 75))?;
        let bytes = decode_manifest_content(&public_manifest)
            .map_err(|error| PolicyError::new(error, 65))?;
        let expected: Value = serde_json::from_slice(&bytes)
            .map_err(|_| PolicyError::new("Invalid public AdFilter release manifest.", 65))?;
        aw_engine::release_target::assert_adfilter_manifest_binding(&request, &manifest, &expected)?;
    }
    let target = aw_engine::release_target::release_target_from_artifact(
        &request,
        &manifest,
        &provenance,
        &policy,
        &control_repository,
        &branch_policy,
    )?;
    let mut repositories = std::collections::BTreeSet::new();
    repositories.insert(source.to_string());
    repositories.insert(target.target_repository.clone());
    for repository in &repositories {
        let metadata = control
            .get(&format!("repos/{repository}"))
            .map_err(|error| PolicyError::new(error.message, 75))?;
        aw_engine::release_target::assert_stable_publication(
            &branch_policy,
            repository,
            &metadata,
        )?;
    }
    let source_branch = request
        .get("source_branch")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            PolicyError::new("::error::Release request must specify source_branch.", 65)
        })?
        .to_string();
    let source_record = parsed_branches.get(source, &source_branch).ok_or_else(|| {
        PolicyError::new("::error::Release source branch is not governed.", 65)
    })?;
    let requested_version = manifest.get("version").and_then(Value::as_str).unwrap_or("");
    let release_channel = if requested_version.contains("-beta.") {
        "beta"
    } else {
        "stable"
    };
    if !source_record.supports(release_channel) {
        return Err(PolicyError::new(
            "::error::Release source branch does not support the requested channel.",
            65,
        ));
    }
    if release_channel == "beta" {
        aw_engine::beta::assert_beta_producer(&request, &producer_run, &control_repository, &branch_policy)?;
        let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
        if status_token.is_empty() {
            return Err(PolicyError::new("Beta release status read token required.", 77));
        }
        let beta_policy = read_policy_file(
            "policies/beta-release-targets.json",
            "Beta release policy is unavailable.",
        )?;
        let protection_token = aw_engine::protection::take_protection_read_token();
        let admin_token = std::env::var("AW_PROTECTION_READ_TOKEN").unwrap_or(protection_token);
        let admin = GithubClient::from_env(&admin_token);
        let status_client = GithubClient::from_env(&status_token);
        let routing = RoutingReader {
            control: &control,
            status: &status_client,
        };
        let protection = aw_engine::protection::ProtectionReads::new(
            &routing,
            &admin,
            &admin_token,
            &[
                source.to_string(),
                target.target_repository.clone(),
            ],
            true,
        );
        aw_engine::beta::verify_beta_release_source(
            &protection,
            source,
            &request
                .get("source_sha")
                .and_then(Value::as_str)
                .unwrap_or(""),
            &source_branch,
            &control_repository,
            &beta_policy,
            &policy,
            &target.target_repository,
            &branch_policy,
            &contract,
            &authority,
        )?;
    }
    append_github_output(&[
        format!("source_branch={source_branch}"),
        format!("release_channel={release_channel}"),
        format!("line_id={}", source_record.line_id),
        format!("release_id={}", source_record.release_id),
        format!("owner={}", target.owner),
        format!("repository_name={}", target.repository_name),
        format!("target_repository={}", target.target_repository),
        format!("release_tag={}", target.release_tag),
    ])
    .map_err(|error| PolicyError::new(error, 65))?;
    println!("Verified release target scope from the approved artifact and repository policy.");
    Ok(())
}

fn resolve_release_build_ingress_command() -> PolicyResult<()> {
    let token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(PolicyError::new("AW_CONTROL_TOKEN is required.", 77));
    }
    let (_, policy) = repository_grants()?;
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    let client = GithubClient::from_env(&token);
    let result = aw_engine::release_ingress::resolve_ingress(
        &client,
        &policy,
        &branch_policy,
        &contract,
    )?;
    let encoded = serde_json::to_string(&result.request_json)
        .map_err(|error| PolicyError::new(error.to_string(), 1))?;
    let source_branch = result.request.source_branch.clone().ok_or_else(|| {
        PolicyError::new("::error::Release request must specify source_branch.", 65)
    })?;
    let release_channel = if result.request.requested_version.contains("-beta.") {
        "beta"
    } else {
        "stable"
    };
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)?;
    let source_record = parsed_branches
        .get(&result.request.source_repository, &source_branch)
        .ok_or_else(|| {
            PolicyError::new("::error::Release source branch is not governed.", 65)
        })?;
    if !source_record.supports(release_channel) {
        return Err(PolicyError::new(
            "::error::Release source branch does not support the requested channel.",
            65,
        ));
    }
    let mut outputs = vec![
        format!("request_json={encoded}"),
        format!("source_repository={}", result.request.source_repository),
        format!("source_sha={}", result.request.source_sha),
        format!("source_branch={source_branch}"),
        format!("release_channel={release_channel}"),
        format!("line_id={}", source_record.line_id),
        format!("release_id={}", source_record.release_id),
        format!("is_private={}", result.is_private),
    ];
    let notes = result.request.release_notes.clone().unwrap_or_default();
    if notes.contains('\n') {
        outputs.push("release_notes<<RELEASE_NOTES_EOF".to_string());
        outputs.extend(notes.split('\n').map(str::to_string));
        outputs.push("RELEASE_NOTES_EOF".to_string());
    } else {
        outputs.push(format!("release_notes={notes}"));
    }
    append_github_output(&outputs).map_err(|error| PolicyError::new(error, 65))?;
    println!("{encoded}");
    Ok(())
}

fn package_release_build_command(args: &[String]) -> PolicyResult<()> {
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    aw_engine::package_release::run_package_release_build(args, &branch_policy, &contract)
}

fn verify_release_attestations_command(args: &[String]) -> PolicyResult<()> {
    let [manifest, artifact_dir, version, rest @ ..] = args else {
        return Err(PolicyError::new(
            "Usage: aw-engine verify-release-attestations <manifest> <artifact-dir> <version> [verification-dir]",
            64,
        ));
    };
    if rest.len() > 1 {
        return Err(PolicyError::new(
            "Usage: aw-engine verify-release-attestations <manifest> <artifact-dir> <version> [verification-dir]",
            64,
        ));
    }
    let signer_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let control_sha = std::env::var("GITHUB_SHA").unwrap_or_default();
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    let run = |argv: &[String]| -> PolicyResult<String> {
        let output = std::process::Command::new("gh")
            .args(argv)
            .output()
            .map_err(|error| PolicyError::new(error.to_string(), 66))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(PolicyError::new(
                stderr.chars().take(500).collect::<String>(),
                66,
            ));
        }
        if output.stdout.len() > 8 * 1024 * 1024 {
            return Err(PolicyError::new(
                "Attestation CLI output exceeded the bounded buffer.",
                66,
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    };
    aw_engine::attestations::verify_release_attestations(
        manifest,
        artifact_dir,
        version,
        rest.first().map(String::as_str).unwrap_or(""),
        &signer_repository,
        &control_sha,
        &contract,
        &run,
    )
}

fn business_preflight_command(args: &[String]) -> PolicyResult<()> {
    let directory = args
        .first()
        .cloned()
        .unwrap_or_else(|| ".".to_string());
    let mode = args
        .get(1)
        .cloned()
        .unwrap_or_else(|| "quick".to_string());
    if mode != "quick" && mode != "full" {
        return Err(PolicyError::new(
            "Usage: aw-engine business-preflight [business-repo-directory] [quick|full] [runner-policy-path]",
            64,
        ));
    }
    let runner_policy_path = args
        .get(2)
        .cloned()
        .unwrap_or_else(|| "policies/runner.json".to_string());
    let runner_policy_value = read_policy_file(&runner_policy_path, "Runner policy is unavailable.")?;
    let runner_policy =
        aw_engine::runner_policy_gate::parse_runner_policy(&runner_policy_value)
            .map_err(|error| PolicyError::new(error, 65))?;
    let contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    let root = std::path::absolute(&directory).map_err(|error| PolicyError::new(error.to_string(), 1))?;
    let result = aw_engine::business::inspect_business_project(
        root.to_string_lossy().as_ref(),
        &runner_policy,
        &contract,
    )?;
    println!("[preflight] Validated {} business manifests", result.files.len());
    aw_engine::business::execute_business_checks(root.to_string_lossy().as_ref(), &result.checks, &mode)?;
    println!("[preflight] Checks passed; remote validate-merge remains authoritative.");
    Ok(())
}

fn validate_release_build_request_command(args: &[String]) -> PolicyResult<()> {
    let protection_token = aw_engine::protection::take_protection_read_token();
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let request_value: Value = serde_json::from_str(
        &std::env::var("RELEASE_BUILD_REQUEST_JSON").unwrap_or_default(),
    )
    .map_err(|_| PolicyError::new("Release build request must be valid JSON.", 64))?;
    let request = aw_engine::release::parse_release_build_request(&request_value, &branch_policy)?;
    let (_, repository_policy) = repository_grants()?;
    let token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(PolicyError::new("AW_CONTROL_TOKEN is required.", 77));
    }
    aw_engine::policy::validate_repository_capability(
        &request.source_repository,
        &repository_policy,
        "release-source",
    )?;
    let client = GithubClient::from_env(&token);
    let metadata = client
        .get(&format!("repos/{}", request.source_repository))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    // Beta requests must prove the trusted manual control entry from the raw
    // environment and the control repository's policy default branch. The
    // source repository's default branch validates only the source policy.
    let control_repository = std::env::var("GITHUB_REPOSITORY").unwrap_or_default();
    let control_event_name = std::env::var("GITHUB_EVENT_NAME").unwrap_or_default();
    let control_ref = std::env::var("GITHUB_REF").unwrap_or_default();
    aw_engine::release::validate_release_build_request_source(
        &branch_policy,
        &request,
        &metadata,
        &control_repository,
        &control_event_name,
        &control_ref,
    )?;
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)?;
    let branch = request.branch.clone();
    let is_beta = request.requested_version.contains("-beta.");
    let release_channel = if is_beta { "beta" } else { "stable" };
    let source_record = parsed_branches
        .get(&request.source_repository, &branch)
        .ok_or_else(|| {
            PolicyError::new("::error::Release source branch is not governed.", 65)
        })?;
    let private = metadata.get("private").and_then(Value::as_bool);
    let commit = client
        .get(&format!(
            "repos/{}/commits/{branch}",
            request.source_repository
        ))
        .map_err(|error| PolicyError::new(error.message, 65))?;
    let default_sha = commit.get("sha").and_then(Value::as_str).unwrap_or("");
    if request.source_sha != default_sha {
        return Err(PolicyError::new(
            format!(
                "Release build source must be the current selected branch HEAD: expected={default_sha} actual={}.",
                request.source_sha
            ),
            65,
        ));
    }
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let release_contract = read_policy_file(
        "contracts/release-build.json",
        "Release build contract is unavailable.",
    )?;
    let mut product = aw_engine::release::resolve_release_build_product(
        &client,
        &request,
        &release_contract,
    )?;
    aw_engine::policy::validate_repository_capability(
        &product.manifest.target_repository,
        &repository_policy,
        "release-target",
    )?;
    // A public maintenance-only tree may have a valid manifest and trusted
    // static CI evidence but no product scripts. Reject this before the build
    // matrix is allocated. Private release paths are unchanged.
    if private == Some(false) {
        aw_engine::release::verify_release_script_entries(&client, &request, &product)?;
    }
    let runner_path = args
        .first()
        .map(String::as_str)
        .unwrap_or("policies/runner.json");
    let runner_value = read_policy_file(runner_path, "Runner policy is unavailable.")?;
    let runner_policy = aw_engine::runner_policy_gate::parse_runner_policy(&runner_value)
        .map_err(|error| PolicyError::new(error, 65))?;
    aw_engine::release::bind_release_archive_names(
        &mut product.manifest,
        &request.requested_version,
        &release_contract,
    )?;
    let matrix = aw_engine::release::resolve_release_build_matrix(
        &product.manifest,
        &runner_policy,
        &release_contract,
    )?;
    let authority = StatusAuthority::from_env()?;
    // Beta requests were just validated against the trusted control repository.
    // Keep the existing stable-channel fallback when GITHUB_REPOSITORY is absent.
    let control = if control_repository.is_empty() {
        aw_engine::ci_evidence::DEFAULT_CONTROL_REPOSITORY.to_string()
    } else {
        control_repository
    };
    if is_beta {
        if product
            .manifest
            .builds
            .iter()
            .any(|build| build.attest_asset.is_empty())
        {
            return Err(PolicyError::new(
                "Beta builds require attestation for every build.",
                66,
            ));
        }
        aw_engine::beta::verify_current_beta_source(
            &client,
            &request.source_repository,
            &request.source_sha,
            &control,
            None,
            true,
            &branch,
            &contract,
            &branch_policy,
            &authority,
        )?;
    } else {
        let workflow_paths = contract
            .trusted_workflows
            .get("ci_evidence")
            .cloned()
            .unwrap_or_default();
        let options = aw_engine::ci_evidence::VerifiedCiEvidenceOptions {
            control_repository: &control,
            target_repository: &request.source_repository,
            target_sha: &request.source_sha,
            expected_branch: Some(branch.as_str()),
            workflow_paths: &workflow_paths,
            // Read-only previews do not dispatch CI. Only inspect existing evidence.
            status_attempts: if std::env::var("AW_VALIDATION_ONLY").as_deref() == Ok("true") {
                1
            } else {
                120
            },
            retry_delay_ms: 10_000,
            ..Default::default()
        };
        aw_engine::ci_evidence::require_verified_ci_evidence(
            &client,
            &request.source_repository,
            &request.source_sha,
            &options,
            &contract,
            &branch_policy,
            &authority,
            &mut |milliseconds| std::thread::sleep(Duration::from_millis(milliseconds)),
        )?;
    }
    if let Some(follows) = &product.follows_text {
        aw_engine::release::verify_follow_pins(
            &client,
            &request.source_repository,
            &request.source_sha,
            follows,
            &repository_policy,
        )?;
    }
    let version = aw_engine::release::normalize_release_version(&request.requested_version)?;
    let artifact_name = aw_engine::policy::release_artifact_name(
        &branch_policy,
        &request.source_repository,
        &branch,
        if is_beta { "beta" } else { "stable" },
        &product.manifest.artifact_name,
    )?;
    let beta_policy = read_policy_file(
        "policies/beta-release-targets.json",
        "Beta release policy is unavailable.",
    )?;
    let beta_authorized = is_beta
        && aw_engine::beta::beta_release_enabled(
            &beta_policy,
            &request.source_repository,
            &repository_policy,
            &control,
            &product.manifest.target_repository,
        )?;
    if beta_authorized {
        let target = &product.manifest.target_repository;
        let admin = GithubClient::from_env(&protection_token);
        let protection = aw_engine::protection::ProtectionReads::new(
            &client,
            &admin,
            &protection_token,
            std::slice::from_ref(target),
            false,
        );
        aw_engine::beta::assert_formal_tag_protection(&protection, target, &parsed_branches)?;
    }
    if is_beta && private == Some(true) && !beta_authorized {
        return Err(PolicyError::new(
            "Private Beta build requires an authorized release target.",
            77,
        ));
    }
    append_github_output(&[
        format!("source_repository={}", request.source_repository),
        format!("source_sha={}", request.source_sha),
        format!("source_branch={branch}"),
        format!("release_channel={release_channel}"),
        format!("line_id={}", source_record.line_id),
        format!("release_id={}", source_record.release_id),
        format!("beta_release_enabled={beta_authorized}"),
        format!("product={}", product.product),
        format!("manifest_path={}", product.manifest_path),
        format!("product_root={}", product.product_root),
        format!("version={version}"),
        format!("artifact_name={artifact_name}"),
        format!("target_repository={}", product.manifest.target_repository),
        format!("node_version_file={}", product.manifest.node_version_file),
        format!("python_version_file={}", product.manifest.python_version_file),
        format!("sbom_asset={}", product.manifest.sbom_asset),
        format!("matrix={}", json!({"include": matrix})),
    ])
    .map_err(|error| PolicyError::new(error, 65))?;
    let notes = request.release_notes.clone().unwrap_or_default();
    if notes.contains('\n') {
        let mut lines = vec!["release_notes<<RELEASE_NOTES_EOF".to_string()];
        lines.extend(notes.split('\n').map(str::to_string));
        lines.push("RELEASE_NOTES_EOF".to_string());
        append_github_output(&lines).map_err(|error| PolicyError::new(error, 65))?;
    } else {
        append_github_output(&[format!("release_notes={notes}")])
            .map_err(|error| PolicyError::new(error, 65))?;
    }
    println!(
        "{}",
        json!({
            "source_repository": request.source_repository,
            "source_sha": request.source_sha,
            "product": product.product,
            "manifest_path": product.manifest_path,
            "product_root": product.product_root,
            "version": version,
            "artifact_name": artifact_name,
            "source_branch": branch,
            "target_repository": product.manifest.target_repository,
            "node_version_file": product.manifest.node_version_file,
            "python_version_file": product.manifest.python_version_file,
            "sbom_asset": product.manifest.sbom_asset,
            "builds": matrix.iter().map(|item| item.get("id").cloned().unwrap_or(Value::Null)).collect::<Vec<Value>>()
        })
    );
    Ok(())
}

fn main_write_guard_command() -> PolicyResult<()> {
    let request = aw_engine::main_write::parse_main_write_request(&json!({
        "schema_version": "1",
        "request_id": std::env::var("MAIN_WRITE_REQUEST_ID").unwrap_or_default(),
        "repository": std::env::var("MAIN_WRITE_REPOSITORY").unwrap_or_default(),
        "before_sha": std::env::var("MAIN_WRITE_BEFORE_SHA").unwrap_or_default(),
        "head_sha": std::env::var("MAIN_WRITE_HEAD_SHA").unwrap_or_default(),
        "event": std::env::var("MAIN_WRITE_EVENT").unwrap_or_default()
    }))?;
    let token = std::env::var("MAIN_WRITE_TOKEN").unwrap_or_default();
    let status_token = std::env::var("AW_STATUS_API_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(PolicyError::new(
            "::error::MAIN_WRITE_TOKEN is required.",
            77,
        ));
    }
    if status_token.is_empty() {
        return Err(PolicyError::new(
            "::error::Missing required AW_STATUS_API_TOKEN. Grant a scoped GitHub App token with Commit statuses read or write in the calling workflow. No token fallback is permitted.",
            77,
        ));
    }
    if std::env::var("MAIN_WRITE_REQUIRE_POLICY").as_deref() != Ok("false") {
        let (_, grants) = repository_grants()?;
        validate_policy_repository_capability(&request.repository, &grants, "pr")?;
    }
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let control = GithubClient::from_env(&token);
    let status_client = GithubClient::from_env(&status_token);
    let routing = RoutingReader {
        control: &control,
        status: &status_client,
    };
    let is_central =
        std::env::var("MAIN_WRITE_REQUIRE_CENTRAL_STATUSES").as_deref() != Ok("false");
    let result = aw_engine::main_write::validate_main_write_provenance(
        &routing,
        &request.repository,
        &request.head_sha,
        is_central,
        &contract,
        &branch_policy,
        &authority,
    )
    .and_then(|provenance| {
        let description = if provenance.source.as_deref() == Some("delta-clean-root") {
            "Verified Delta initialization baseline (no PR; two-file root)".to_string()
        } else {
            format!("Trusted main write via PR #{}", provenance.pr_number)
        };
        publish_main_write_status(
            &authority,
            &status_client,
            &request,
            &branch_policy,
            "success",
            &description,
        )?;
        append_github_output(&[
            format!("repository={}", provenance.repository),
            format!("main_sha={}", provenance.main_sha),
            format!("pr_number={}", provenance.pr_number),
            format!("pr_head_sha={}", provenance.pr_head_sha),
        ])
        .map_err(|error| PolicyError::new(error, 65))?;
        append_text_file(
            "GITHUB_STEP_SUMMARY",
            &[
                "## Main Write Guard".to_string(),
                String::new(),
                format!("- Repository: {}", provenance.repository),
                format!("- Main SHA: {}", provenance.main_sha),
                format!(
                    "- Original pull request: {}",
                    if provenance.pr_number == 0 {
                        "not applicable (reviewed root)".to_string()
                    } else {
                        format!("#{}", provenance.pr_number)
                    }
                ),
                format!(
                    "- Provenance: {}",
                    provenance.source.as_deref().unwrap_or("squash PR")
                ),
                format!("- PR head SHA: {}", provenance.pr_head_sha),
                format!(
                    "- merge authority: {}",
                    if is_central {
                        "Action Worker validate-merge status"
                    } else {
                        "local validate-merge check"
                    }
                ),
                "- Main Write Guard: success".to_string(),
            ],
        )
        .map_err(|error| PolicyError::new(error, 65))?;
        Ok(())
    });
    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            let state = if error.code == 75 { "pending" } else { "failure" };
            let description = if error.code == 75 {
                "Main write verification is still running"
            } else {
                "Untrusted main write"
            };
            let _ = publish_main_write_status(
                &authority,
                &status_client,
                &request,
                &branch_policy,
                state,
                description,
            );
            Err(error)
        }
    }
}

fn validate_task_source_command(args: &[String]) -> PolicyResult<()> {
    if args.len() < 2 || args.len() > 3 {
        return Err(PolicyError::new(
            "Usage: aw-engine validate-task-source <repository> <bootstrap-ref> [target-branch]",
            64,
        ));
    }
    let repository = &args[0];
    let bootstrap_ref = &args[1];
    let token = std::env::var("AW_CONTROL_TOKEN")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var("GH_TOKEN").ok())
        .unwrap_or_default();
    if token.is_empty() {
        return Err(PolicyError::new(
            "::error::AW_CONTROL_TOKEN or GH_TOKEN is required.",
            77,
        ));
    }
    let _ = repository_grants()?;
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch policy is unavailable.",
    )?;
    let target_branch = match args.get(2) {
        Some(branch) => branch.clone(),
        None => default_branch_of(repository)?,
    };
    let contract_value = read_policy_file(
        "policies/gate-contract.json",
        "Gate contract is unavailable or malformed.",
    )?;
    let contract = aw_engine::ci_evidence::parse_gate_contract(&contract_value)?;
    let authority = StatusAuthority::from_env()?;
    let client = GithubClient::from_env(&token);
    let check = validate_task_source(
        &client,
        None,
        repository,
        bootstrap_ref,
        &target_branch,
        &contract,
        &branch_policy,
        &authority,
        &mut |milliseconds| std::thread::sleep(Duration::from_millis(milliseconds)),
    )?;
    let target_branch = match &check {
        TaskSourceCheck::Stable { target_branch, .. } => target_branch,
    };
    let mut lines = vec![
        "## Task source gate".to_string(),
        String::new(),
        format!("- Source: current locked {target_branch} HEAD"),
    ];
    match check {
        TaskSourceCheck::Stable { .. } => {
            lines.push("- CI Evidence: verified Action Worker success".to_string());
            lines.push("- Main Write Guard: success".to_string());
        }
    }
    append_text_file("GITHUB_STEP_SUMMARY", &lines).map_err(|error| PolicyError::new(error, 65))
}

fn isolated_private_task_command() -> PolicyResult<()> {
    let rejected = || {
        PolicyError::new(
            "Private isolated task pilot is not eligible; no legacy fallback.",
            77,
        )
    };
    let token = std::env::var("AW_CONTROL_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err(rejected());
    }
    let client = GithubClient::from_env(&token);
    let policy_text = std::fs::read_to_string("policies/task-secrets.json").map_err(|_| rejected())?;
    let policy: Value = serde_json::from_str(&policy_text).map_err(|_| rejected())?;
    validate_private_isolation_admission(
        &client,
        &std::env::var("TASK_SOURCE_REPOSITORY").unwrap_or_default(),
        &std::env::var("PROJECT").unwrap_or_default(),
        &std::env::var("BOOTSTRAP_REF")
            .unwrap_or_default()
            .to_lowercase(),
        &std::env::var("OPERATION").unwrap_or_default(),
        &policy,
    )
    .map_err(|_| rejected())?;
    println!("Private isolated task eligibility verified; no production fallback.");
    Ok(())
}

fn private_task_key_plan_command(args: &[String]) -> PolicyResult<()> {
    if args.len() > 1 {
        return Err(PolicyError::new(
            "Usage: aw-engine private-task-key-plan [policy]",
            64,
        ));
    }
    let policy_path = args
        .first()
        .map(String::as_str)
        .unwrap_or("policies/private-task-keys.json");
    let repository = std::env::var("TASK_SOURCE_REPOSITORY").unwrap_or_default();
    let project = std::env::var("PROJECT").unwrap_or_default();
    let contents = read_to_string(policy_path).map_err(|_| {
        PolicyError::new(
            "Private transfer key enrollment is missing or invalid.",
            77,
        )
    })?;
    let plan = resolve_project_transfer_key_plan(&repository, &project, &contents)?;
    let lines: Vec<String> = plan
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect();
    append_github_output(&lines).map_err(|error| PolicyError::new(error, 65))?;
    println!("Private transfer key identity verified against central project policy.");
    Ok(())
}

fn install_ocr_command(args: &[String]) -> Result<(), (u8, String)> {
    let [repository, version, asset, sha256, cache_dir] = args else {
        return Err((
            64,
            "Usage: aw-engine install-ocr <repository> <version> <asset> <sha256> <cache-dir>"
                .to_string(),
        ));
    };
    let home = std::env::var("HOME").unwrap_or_default();
    install_ocr(
        repository,
        version,
        asset,
        sha256,
        std::path::Path::new(cache_dir),
        &home,
        &CurlFetcher,
        &mut |milliseconds| std::thread::sleep(Duration::from_millis(milliseconds)),
    )
    .map_err(|error| {
        let code = if matches!(
            error.as_str(),
            "ERROR: invalid OCR installer arguments."
                | "ERROR: HOME is required."
                | "ERROR: invalid OCR download timeout."
        ) {
            65
        } else {
            1
        };
        (code, error)
    })
}

fn resolve_ocr_distribution_command(args: &[String]) -> PolicyResult<()> {
    let policy_path = match args {
        [policy] => policy,
        _ => {
            return Err(PolicyError::new(
                "Usage: aw-engine resolve-ocr-distribution <policy>",
                64,
            ))
        }
    };
    let policy = read_policy_file(policy_path, "OCR distribution policy is invalid.")?;
    let home = std::env::var("HOME").unwrap_or_default();
    let lines = resolve_ocr_distribution(&policy, &home)?;
    append_github_output(&lines).map_err(|error| PolicyError::new(error, 65))
}

fn pr_title_fingerprint_command(args: &[String]) -> PolicyResult<()> {
    let title = args.join(" ");
    if args.is_empty() || title.is_empty() {
        return Err(PolicyError::new(
            "Usage: aw-engine pr-title-fingerprint <title>",
            64,
        ));
    }
    let fingerprint = pr_title_fingerprint(&title);
    append_github_output(&[format!("fingerprint={fingerprint}")])
        .map_err(|error| PolicyError::new(error, 65))?;
    println!("{fingerprint}");
    Ok(())
}

fn ci_required_jobs_command(args: &[String]) -> PolicyResult<()> {
    if args.len() != 5 {
        return Err(PolicyError::new(
            "Usage: aw-engine ci-required-jobs <linux> <security> <windows> <has-windows> <full-ci-required>",
            64,
        ));
    }
    if !required_ci_jobs_passed(&args[0], &args[1], &args[2], &args[3], &args[4]) {
        return Err(PolicyError::new(
            "::error::Required central CI jobs are missing or not successful.",
            75,
        ));
    }
    Ok(())
}

fn number_text(value: &Value) -> String {
    let number = value.as_f64().unwrap_or(0.0);
    if number.fract() == 0.0 {
        format!("{}", number as i64)
    } else {
        number.to_string()
    }
}

fn validate_pr_payload_command(args: &[String]) -> PolicyResult<()> {
    let allow_target_branch = args.len() == 2
        && matches!(args.get(1).map(String::as_str), Some("--central-ci" | "--pr-governance"));
    if args.len() != 1 && !allow_target_branch {
        return Err(PolicyError::new(
            "Usage: aw-engine validate-pr-payload <payload-json> [--central-ci|--pr-governance]",
            64,
        ));
    }
    let value: Value = serde_json::from_str(args.first().map(String::as_str).unwrap_or(""))
        .map_err(|_| {
            PolicyError::new(
                "::error::PR dispatch payload does not match contracts/pr-task.json.",
                64,
            )
        })?;
    let branch_policy = read_policy_file(
        "policies/rulesets.json",
        "Managed branch role policy is unavailable.",
    )?;
    validate_pr_payload(&value, &branch_policy, allow_target_branch, allow_target_branch)?;
    let (_, grants) = repository_grants()?;
    let repository = value
        .get("repository")
        .and_then(Value::as_str)
        .unwrap_or("");
    validate_policy_repository_capability(repository, &grants, "pr")?;
    let parsed_branches = aw_engine::policy::parse_branch_policy(&branch_policy)?;
    let target_branch = value
        .get("target_branch")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let target = parsed_branches.get(repository, &target_branch);
    let mut lines = vec![
        format!("repository={repository}"),
        format!(
            "pr_number={}",
            number_text(value.get("pr_number").unwrap_or(&Value::Null))
        ),
        format!(
            "request_id={}",
            value.get("request_id").and_then(Value::as_str).unwrap_or("")
        ),
    ];
    if allow_target_branch {
        lines.push(format!("target_branch={target_branch}"));
        lines.push(format!(
            "target_channels={}",
            target.map(|record| record.channels.join(",")).unwrap_or_default()
        ));
        lines.push(format!(
            "target_line_id={}",
            target.map(|record| record.line_id.as_str()).unwrap_or("")
        ));
        lines.push(format!(
            "target_release_id={}",
            target.map(|record| record.release_id.as_str()).unwrap_or("")
        ));
        lines.push(format!(
            "target_is_default={}",
            target.is_some_and(aw_engine::policy::GovernedBranch::is_default)
        ));
        lines.push(format!(
            "target_ci_only={}",
            target.is_some_and(|record| record.ci_only)
        ));
    }
    append_github_output(&lines).map_err(|error| PolicyError::new(error, 65))?;
    println!("PR dispatch payload validated.");
    Ok(())
}

fn run() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [command] if command == "ci-contract-compatibility" => match ci_contract_compatibility() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::from(75)
            }
        },
        #[cfg(windows)]
        [command, config_path] if command == "private-windows-ci" => {
            match aw_engine::private_windows_ci::run_config_file(std::path::Path::new(config_path)) {
                Ok(code) => ExitCode::from(code.clamp(0, 255) as u8),
                Err(error) => {
                    eprintln!("Private Windows CI sandbox failed: {error}");
                    ExitCode::from(77)
                }
            }
        }
        [command, policy] if command == "resolve-runtime-versions" => {
            match runtime_versions(policy, false, None) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, policy, output]
            if command == "resolve-runtime-versions" && output == "--github-output" =>
        {
            match runtime_versions(policy, true, None) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, policy, output, root]
            if command == "resolve-runtime-versions" && output == "--github-output" =>
        {
            match runtime_versions(policy, true, Some(root)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, head_ref] if command == "parse-queue-head" => {
            match parse_queue_head(head_ref) {
                Some(queue) => println!(
                    "{{\"target_branch\":\"{}\",\"pr_number\":{},\"head_ref\":\"{}\"}}",
                    queue.target_branch, queue.pr_number, queue.head_ref
                ),
                None => println!("null"),
            }
            ExitCode::SUCCESS
        }
        [command, base, head, root, output] if command == "prepare-change-set" => {
            match prepare_change_set(base, head, root, output) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
        }
        [command, rest @ ..] if command == "validate-change-record" => {
            match change_record_command(rest) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command, rest @ ..] if command == "validate-pr-writing" => {
            match pr_writing_command(rest) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command, args @ ..] if command == "validate-dispatch-payload" => {
            match validate_dispatch_payload_command(args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command] if command == "diagnose-ci-failure" => match diagnose_ci_failure_command() {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::from(1)
            }
        },
        [command, base] if command == "validate-downstream-compatibility" => {
            let args = [base.clone()];
            match downstream_compatibility_command(&args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command, args @ ..] if command == "validate-private-downstream-compatibility" => {
            match private_downstream_compatibility_command(args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command, base, head, root, policy] if command == "validate-security" => {
            let args = [
                base.clone(),
                head.clone(),
                root.clone(),
                policy.clone(),
            ];
            match security_command(&args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command, root, policy, remote] if command == "privacy-push-preflight" => {
            match privacy_push_preflight(root, policy, remote) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(1)
                }
            }
        }
        [command, mode, repository, branch, base, head] if command == "validate-dependency-drift" => {
            let args = [mode.clone(), repository.clone(), branch.clone(), base.clone(), head.clone(), ".".to_string()];
            match dependency_drift_command(&args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(kind) => {
                    eprintln!("{}", dependency_gate_failure_message(kind));
                    ExitCode::from(1)
                }
            }
        }
        [command, mode, repository, branch, base, head, root]
            if command == "validate-dependency-drift" =>
        {
            let args = [mode.clone(), repository.clone(), branch.clone(), base.clone(), head.clone(), root.clone()];
            match dependency_drift_command(&args) {
                Ok(()) => ExitCode::SUCCESS,
                Err(kind) => {
                    eprintln!("{}", dependency_gate_failure_message(kind));
                    ExitCode::from(1)
                }
            }
        }
        [command, root] if command == "resolve-ci-range" => match resolve_ci_range_command(root) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::from(65)
            }
        },
        [command, base, head, root, policy, windows, force] if command == "central-ci-plan" => {
            match central_ci_plan(base, head, root, policy, windows, force) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, binary, cargo, target, output] if command == "artifact-manifest" => {
            match build_artifact_manifest(binary, cargo, target, output) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, event_path, contract_path] if command == "normalize-ci-event" => {
            match normalize_event(event_path, contract_path) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, context, review_mode, effort, model, agent, policy_dir]
            if command == "resolve-pr-plan" =>
        {
            match resolve_pr_plan_command(
                context, review_mode, effort, model, agent, policy_dir,
            ) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, args @ ..] if command == "resolve-branch-policy" => {
            policy_exit(resolve_branch_policy_command(args))
        }
        [command, args @ ..] if command == "repository-policy" => {
            policy_exit(repository_policy_command(args))
        }
        [command, args @ ..] if command == "resolve-deploy-manifest" => {
            policy_exit(resolve_deploy_manifest_command(args))
        }
        [command, args @ ..] if command == "resolve-deploy-manifests" => {
            policy_exit(resolve_deploy_manifests_command(args))
        }
        [command, args @ ..] if command == "resolve-github-api-scope" => {
            policy_exit(resolve_github_api_scope_command(args))
        }
        [command, args @ ..] if command == "resolve-ocr-distribution" => {
            policy_exit(resolve_ocr_distribution_command(args))
        }
        [command, args @ ..] if command == "install-ocr" => match install_ocr_command(args) {
            Ok(()) => ExitCode::SUCCESS,
            Err((code, error)) => {
                eprintln!("{error}");
                ExitCode::from(code)
            }
        },
        [command, args @ ..] if command == "run-ai-triage" => policy_exit(run_ai_triage(args)),
        [command, args @ ..] if command == "run-ai-review" => policy_exit(run_ai_review(args)),
        [command, args @ ..] if command == "apply-ai-triage" => {
            policy_exit(apply_ai_triage_command(args))
        }
        [command, args @ ..] if command == "apply-review-models" => {
            policy_exit(run_apply_review_models(args))
        }
        [command] if command == "bootstrap-status-signing" => {
            policy_exit(run_bootstrap_signing())
        }
        [command] if command == "resolve-release-repositories" => {
            policy_exit(resolve_release_repositories_command())
        }
        [command, args @ ..] if command == "artifact-privacy-scan" => {
            ExitCode::from(aw_engine::privacy::run_cli(args) as u8)
        }
        [command, path] if command == "normalize-release-sbom" => {
            policy_exit(normalize_release_sbom(path))
        }
        [command, args @ ..] if command == "install-packaging-tools" => {
            policy_exit(install_packaging_tools_command(args))
        }
        [command] if command == "verify-release-output" => {
            policy_exit(verify_release_output_command())
        }
        [command, args @ ..] if command == "verify-packaging-asset" => {
            policy_exit(verify_packaging_asset_command(args))
        }
        [command, args @ ..] if command == "extract-packaging-asset" => {
            policy_exit(extract_packaging_asset_command(args))
        }
        [command, args @ ..] if command == "create-packaging-archive" => {
            policy_exit(create_packaging_archive_command(args))
        }
        [command, args @ ..] if command == "resolve-release-packaging" => {
            policy_exit(resolve_release_packaging_command(args))
        }
        [command, args @ ..] if command == "export-packaging-names" => {
            policy_exit(export_packaging_names_command(args))
        }
        [command, args @ ..] if command == "task-ops-variable-handoff" => {
            policy_exit(task_ops_variable_handoff_command(args))
        }
        [command] if command == "validate-repository-variables" => {
            policy_exit(validate_repository_variables_command())
        }
        [command, args @ ..] if command == "publish-pr-review" => {
            policy_exit(publish_pr_review_command(args))
        }
        [command, args @ ..] if command == "wait-ci-evidence" => {
            policy_exit(wait_ci_evidence_command(args))
        }
        [command, args @ ..] if command == "dispatch-central-ci" => {
            policy_exit(dispatch_central_ci_command(args))
        }
        [command, args @ ..] if command == "resolve-branch-ci-ref" => {
            policy_exit(resolve_branch_ci_ref_command(args))
        }
        [command] if command == "main-write-guard" => policy_exit(main_write_guard_command()),
        [command, args @ ..] if command == "business-preflight" => {
            policy_exit(business_preflight_command(args))
        }
        [command] if command == "resolve-release-target" => {
            policy_exit(resolve_release_target_command())
        }
        [command, args @ ..] if command == "validate-release-route" => {
            policy_exit(validate_release_route_command(args))
        }
        [command] if command == "resolve-release-build-ingress" => {
            policy_exit(resolve_release_build_ingress_command())
        }
        [command, args @ ..] if command == "package-release-build" => {
            policy_exit(package_release_build_command(args))
        }
        [command, args @ ..] if command == "verify-release-attestations" => {
            policy_exit(verify_release_attestations_command(args))
        }
        [command, args @ ..] if command == "validate-release-build-request" => {
            policy_exit(validate_release_build_request_command(args))
        }
        [command, args @ ..] if command == "validate-task-source" => {
            policy_exit(validate_task_source_command(args))
        }
        [command] if command == "isolated-private-task" => {
            policy_exit(isolated_private_task_command())
        }
        [command, args @ ..] if command == "validate-control-access" => {
            policy_exit(validate_control_access_command(args))
        }
        [command, args @ ..] if command == "check-review-target" => {
            policy_exit(check_review_target_command(args))
        }
        [command, args @ ..] if command == "check-deploy-gap" => {
            policy_exit(run_check_deploy_gap(args))
        }
        [command, args @ ..] if command == "check-status-owner" => {
            policy_exit(check_status_owner_command(args))
        }
        [command, args @ ..] if command == "validate-ci-evidence" => {
            policy_exit(validate_ci_evidence_command(args))
        }
        [command] if command == "enroll-organization-repositories" => {
            enroll_organization_repositories_command()
        }
        [command, args @ ..] if command == "central-ci-enrollment" => {
            central_ci_enrollment_command(args)
        }
        [command, args @ ..] if command == "central-secret-scan" => {
            central_secret_scan_command(args)
        }
        [command] if command == "verify-deploy-credential-environment" => {
            policy_exit(verify_deploy_credential_environment_command())
        }
        [command] if command == "merge-group-ci" => match merge_group_ci_command() {
            Ok(()) => ExitCode::SUCCESS,
            Err((code, error)) => {
                eprintln!("{error}");
                ExitCode::from(code)
            }
        },
        [command, args @ ..] if command == "resolve-ci-control-ref" => {
            match resolve_ci_control_ref_command(args) {
                Ok(()) => ExitCode::SUCCESS,
                Err((code, error)) => {
                    eprintln!("{error}");
                    ExitCode::from(code)
                }
            }
        }
        [command, args @ ..] if command == "validate-ai-endpoint-access" => {
            policy_exit(validate_ai_endpoint_access_command(args))
        }
        [command, args @ ..] if command == "central-ci-pr-scope" => {
            central_ci_pr_scope_command(args)
        }
        [command, args @ ..] if command == "verify-private-docs" => {
            policy_exit(verify_private_docs_command(args))
        }
        [command, args @ ..] if command == "private-ci-plan" => {
            policy_exit(private_ci_plan_command(args))
        }
        [command, args @ ..] if command == "pr-merge-preflight" => {
            policy_exit(pr_merge_preflight_command(args))
        }
        [command, args @ ..] if command == "wait-review-turn" => match wait_review_turn_command(args) {
            Ok(()) => ExitCode::SUCCESS,
            Err(error) => {
                eprintln!("{error}");
                ExitCode::from(1)
            }
        },
        [command, args @ ..] if command == "private-task-key-plan" => {
            policy_exit(private_task_key_plan_command(args))
        }
        [command, args @ ..] if command == "native-ci-enrollment" => {
            policy_exit(native_ci_enrollment_command(args))
        }
        [command, args @ ..] if command == "native-ref-enrollment" => {
            policy_exit(native_ref_enrollment_command(args))
        }
        [command, args @ ..] if command == "dependency-lock-integrity" => {
            policy_exit(dependency_lock_integrity_command(args))
        }
        [command, args @ ..] if command == "pr-title-fingerprint" => {
            policy_exit(pr_title_fingerprint_command(args))
        }
        [command, args @ ..] if command == "ci-required-jobs" => {
            policy_exit(ci_required_jobs_command(args))
        }
        [command, args @ ..] if command == "validate-pr-payload" => {
            policy_exit(validate_pr_payload_command(args))
        }
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(64)
        }
    }
}

fn main() -> ExitCode {
    run()
}
