use base64::Engine;
use std::collections::BTreeSet;
use std::fs::{read_to_string, write, OpenOptions};
use std::io::Write;
use std::process::{Command, ExitCode};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use aw_engine::{
    artifact_manifest::{artifact_manifest, verify_artifact},
    change_record_gate::{
        change_record_json, validate_agent_guide_change, validate_change, validate_commit_gate,
        validate_pr_body_gate,
    },
    ci_diagnostics_gate::{
        ci_failure_fingerprint, markdown_failure_summary, summarize_failures, WorkflowJobFact,
    },
    dispatch_payload_gate::{
        assert_task_execution_allowed, task_concurrency_group, validate_dispatch,
        validate_repository_capability,
    },
    downstream_compat_gate::{compatibility_regressions, profiles_from_manifest, Consumer},
    runner_policy_gate::parse_runner_policy,
    engineering_gate::validate_engineering_diff,
    security_gate::collect_security_violations,
    ci_context::{detect_context, resolve_central_ci_plan},
    ci_contract_compatibility::{scan, ReadJson},
    ci_event_normalizer::{normalize_ci_event, output_lines},
    config_naming_validator::{external_policy, should_scan, validate_config_text},
    dependency_gate::{
        compare_dependency_trees, dependency_gate_failure_message, parse_dependency_policy,
        Blob, DependencyPolicy, GateErrorKind, Tree,
    },
    is_active_branch, is_full_sha, is_repository_name, is_safe_relative_path, parse_change_set,
    parse_queue_head,
    runtime_version_resolver::resolve_runtime_versions,
};
use serde_json::{json, Value};

const USAGE: &str = "Usage: aw-engine <ci-contract-compatibility | resolve-runtime-versions <policy> [--github-output] [root] | parse-queue-head <ref> | bench-queue-head <corpus> <iterations> | changed-files <base> <head> <root> | prepare-change-set <base> <head> <root> <output> | normalize-ci-event <event-path> <contract-path> | resolve-ci-range <root> | central-ci-plan <base> <head> <root> <policy-dir> <has-windows> <force-full> | validate-config-naming <policy> <base> <head> <root> | validate-change-record <title> <base> <head> <root> <policy-dir> [--authorized-transfer] | validate-change-record --commit-message <file> | validate-security <base> <head> <root> <policy> | validate-engineering-language <base> <head> <root> | validate-downstream-compatibility <base> | diagnose-ci-failure | validate-dispatch-payload [client-payload-json] | validate-dependency-drift <local|pull> <repository> <branch> <base> <head> [root] | artifact-manifest <binary> <cargo-toml> <target> <output> | verify-artifact <binary> <manifest> | validate-identity <sha> <branch> <repository> | validate-path <path>>";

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

fn bench(corpus: &str, iterations: &str) -> Result<(), String> {
    let text = read_to_string(corpus).map_err(|error| format!("Unable to read corpus: {error}"))?;
    let refs: Vec<&str> = text
        .lines()
        .filter_map(|line| line.split_once('\t').map(|(_, head_ref)| head_ref))
        .collect();
    let iterations: usize = iterations
        .parse()
        .map_err(|_| "Invalid benchmark iteration count.".to_string())?;
    if refs.is_empty() || iterations == 0 {
        return Err("Invalid benchmark input.".to_string());
    }

    let start = Instant::now();
    let mut matches = 0usize;
    for _ in 0..iterations {
        for head_ref in &refs {
            if parse_queue_head(head_ref).is_some() {
                matches += 1;
            }
        }
    }
    let elapsed_ns = start.elapsed().as_nanos();
    println!(
        "{{\"matches\":{matches},\"elapsed_ns\":{elapsed_ns},\"refs\":{},\"iterations\":{iterations}}}",
        refs.len()
    );
    Ok(())
}

fn changed_files(base: &str, head: &str, root: &str) -> Result<(), String> {
    if !is_full_sha(base) || !is_full_sha(head) {
        return Err("Change scan requires full commit SHAs.".to_string());
    }
    let output = Command::new("git")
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
    if !output.status.success() {
        return Err("git diff failed.".to_string());
    }
    let raw =
        String::from_utf8(output.stdout).map_err(|_| "git output is not UTF-8.".to_string())?;
    let entries = parse_change_set(&raw);
    let fields: Vec<String> = entries
        .iter()
        .map(|entry| {
            format!(
                "{{\"path\":\"{}\",\"status\":\"{}\"}}",
                json_escape(&entry.path),
                entry.status
            )
        })
        .collect();
    println!("{{\"entries\":[{}]}}", fields.join(","));
    Ok(())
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
        return Ok((
            if before == "0".repeat(40) {
                root_commit(&sha, root)?
            } else {
                before
            },
            sha,
        ));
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

/// Returns `Ok(true)` when naming rules pass, `Ok(false)` when violations were
/// reported, and `Err` when the inputs are invalid.
fn validate_config_naming_command(
    policy_path: &str,
    base: &str,
    head: &str,
    root: &str,
) -> Result<bool, String> {
    if !is_full_sha(base) || !is_full_sha(head) {
        return Err("Configuration naming requires full commit SHAs.".to_string());
    }
    let raw = read_to_string(policy_path)
        .map_err(|error| format!("Unable to read naming policy: {error}"))?;
    let value: Value =
        serde_json::from_str(&raw).map_err(|error| format!("Naming policy is invalid: {error}"))?;
    let policy = external_policy(&value)?;

    let paths = match std::env::var("AW_SHARED_CHANGE_SET") {
        Ok(path) if !path.is_empty() => {
            let raw = read_to_string(&path)
                .map_err(|error| format!("Unable to read shared change set: {error}"))?;
            let value: Value = serde_json::from_str(&raw)
                .map_err(|error| format!("Shared change set is invalid: {error}"))?;
            value
                .get("acmr_paths")
                .and_then(Value::as_array)
                .ok_or("Shared change set requires acmr_paths.")?
                .iter()
                .filter_map(Value::as_str)
                .filter(|path| is_safe_relative_path(path))
                .map(str::to_string)
                .collect::<Vec<String>>()
        }
        _ => {
            let diff = Command::new("git")
                .args([
                    "diff",
                    "--no-ext-diff",
                    "--name-only",
                    "--diff-filter=ACMR",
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
            String::from_utf8(diff.stdout)
                .map_err(|_| "git output is not UTF-8.".to_string())?
                .lines()
                .filter(|path| is_safe_relative_path(path))
                .map(str::to_string)
                .collect::<Vec<String>>()
        }
    };

    let mut errors = BTreeSet::new();
    let mut scanned = 0usize;
    for path in paths {
        if !should_scan(&path) {
            continue;
        }
        scanned += 1;
        let file = std::path::Path::new(root).join(&path);
        let Ok(text) = read_to_string(file) else {
            continue;
        };
        for error in validate_config_text(&policy, &path, &text) {
            errors.insert(error);
        }
    }
    if !errors.is_empty() {
        for error in &errors {
            eprintln!("::error::{error}");
        }
        return Ok(false);
    }
    println!("Configuration naming conventions passed ({scanned} changed config files).");
    Ok(true)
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
    if args.len() == 2 && args[0] == "--commit-message" {
        let message = read_to_string(&args[1])
            .map_err(|_| "Unable to read commit message.".to_string())?;
        validate_commit_gate(&message)?;
        println!("Commit message preflight passed.");
        return Ok(());
    }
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

    if std::env::var("AW_REQUIRE_PR_BODY").as_deref() == Ok("true") {
        let body = match std::env::var("PR_BODY_PATH") {
            Ok(path) if !path.is_empty() => read_to_string(path)
                .map_err(|_| "Unable to read PR body.".to_string())?,
            _ => std::env::var("PR_BODY").unwrap_or_default(),
        };
        validate_pr_body_gate(&body)?;
    }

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

    if let Ok(repository) = std::env::var("AW_VALIDATED_REPOSITORY") {
        if repository != "fongap-labs/action-worker" {
            let central = read_to_string("docs/AGENT_POLICY.md")
                .map_err(|_| "Central agent policy is unavailable.".to_string())?;
            validate_agent_guide_change(&repository, base, head, root, &central)?;
        }
    }

    let output = change_record_json(&record);
    if std::env::var_os("GITHUB_OUTPUT").is_some() {
        write("/tmp/change-record.json", format!("{output}\n"))
            .map_err(|_| "Unable to write change record output.".to_string())?;
        let path = std::env::var("GITHUB_OUTPUT").unwrap_or_default();
        if !path.is_empty() {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|_| "Unable to open GitHub output.".to_string())?;
            writeln!(file, "json={output}").map_err(|_| "Unable to write GitHub output.".to_string())?;
        }
    }
    println!("{output}");
    Ok(())
}

fn github_json(path: &str) -> Result<Value, String> {
    let token = std::env::var("GH_TOKEN")
        .or_else(|_| std::env::var("AW_CI_COMPAT_READ_TOKEN"))
        .unwrap_or_default();
    if token.is_empty() {
        return Err("Downstream compatibility read token is missing.".to_string());
    }
    let url = format!("https://api.github.com/{path}");
    let output = Command::new("curl")
        .args([
            "-fsS",
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            &format!("Authorization: Bearer {token}"),
            "-H",
            "X-GitHub-Api-Version: 2022-11-28",
            "-H",
            "User-Agent: fongap-labs-downstream-compatibility",
            &url,
        ])
        .output()
        .map_err(|_| "Downstream compatibility read failed.".to_string())?;
    if !output.status.success() {
        return Err(format!(
            "Downstream compatibility read failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| "Downstream compatibility read failed.".to_string())
}

fn is_manifest_path(path: &str) -> bool {
    let is_github = path.starts_with(".github/") && path.ends_with("/release.manifest.json");
    let is_project = path.starts_with("projects/")
        && path.split('/').nth(1).is_some_and(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        })
        && path.ends_with("/deploy.json");
    is_github || is_project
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
            let tree = github_json(&format!(
                "repos/{full_name}/git/trees/{branch}?recursive=1"
            ))?;
            if tree.get("truncated").and_then(Value::as_bool) != Some(false) {
                return Err(format!("Cannot inspect complete repository tree: {full_name}"));
            }
            for entry in tree.get("tree").and_then(Value::as_array).unwrap_or(&Vec::new()) {
                let path = json_string(Some(entry), "path");
                if json_string(Some(entry), "type") != "blob" || !is_manifest_path(&path) {
                    continue;
                }
                let content = github_json(&format!(
                    "repos/{full_name}/contents/{path}?ref={branch}"
                ))?;
                if content.get("encoding").and_then(Value::as_str) != Some("base64") {
                    return Err(format!("Cannot read downstream manifest: {full_name}/{path}"));
                }
                let encoded: String = content
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .chars()
                    .filter(|ch| !ch.is_whitespace())
                    .collect();
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded.as_bytes())
                    .map_err(|_| "Downstream manifest is invalid.".to_string())?;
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
    if fields.target_branch == "dev"
        && (fields.agent_domain != "coding" || fields.operation != "task")
    {
        return Err("::error::Dev execution only admits isolated coding tasks.".to_string());
    }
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
            let first = findings.first().ok_or("No failure findings.".to_string())?;
            let marker = ci_failure_fingerprint(
                &target,
                &workflow,
                &first.job,
                &first.step,
                &first.kind,
                &source_sha,
                &operation,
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

fn engineering_command(args: &[String]) -> Result<(), String> {
    if args.len() != 3 {
        return Err(
            "Usage: aw-engine validate-engineering-language <base> <head> <root>".to_string(),
        );
    }
    let base = &args[0];
    let head = &args[1];
    let root = std::path::Path::new(&args[2]);
    let policy = std::path::Path::new("policies/security.json");
    let shared = match std::env::var("AW_SHARED_CHANGE_SET") {
        Ok(path) if !path.is_empty() => {
            let raw = read_to_string(&path)
                .map_err(|_| "Unable to read shared change set.".to_string())?;
            let value: Value =
                serde_json::from_str(&raw).map_err(|_| "Shared change set is invalid.".to_string())?;
            value
                .get("changed_files")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|path| is_safe_relative_path(path))
                        .map(str::to_string)
                        .collect::<Vec<String>>()
                })
                .ok_or("Shared change set requires changed_files.".to_string())?
        }
        _ => Vec::new(),
    };
    let paths = if shared.is_empty() { None } else { Some(shared.as_slice()) };
    let (files, additions, failures, messages) =
        validate_engineering_diff(base, head, root, policy, paths)?;
    let summary = [
        "## Engineering language".to_string(),
        String::new(),
        format!("- Changed files: {files}"),
        format!("- Added lines: {additions}"),
        format!("- Violations: {failures}"),
    ]
    .join("\n");
    if let Ok(path) = std::env::var("GITHUB_STEP_SUMMARY") {
        if !path.is_empty() {
            let mut file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .map_err(|_| "Unable to open step summary.".to_string())?;
            writeln!(file, "{summary}").map_err(|_| "Unable to write step summary.".to_string())?;
        }
    }
    for message in &messages {
        eprintln!("{message}");
    }
    if failures > 0 {
        return Err(format!("Engineering language gate failed with {failures} violation(s)."));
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
    matches!(reference, "main" | "dev" | "next" | "aw-transfer" | "gh-readonly-queue")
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
        || (branch != "main" && head_repo != repository)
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
        || !matches!(branch.as_str(), "main" | "dev" | "next")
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
    let package_manager = root.and_then(|root| {
        let manifest = std::path::Path::new(root).join("package.json");
        let text = std::fs::read_to_string(manifest).ok()?;
        let value: Value = serde_json::from_str(&text).ok()?;
        value
            .get("packageManager")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    let plan = resolve_runtime_versions(&policy, package_manager.as_deref())?;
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
                "requires_pnpm={}",
                plan.get("requires_pnpm")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            ),
        ];
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|error| format!("Unable to open GitHub output: {error}"))?;
        writeln!(file, "{}", lines.join("\n"))
            .map_err(|error| format!("Unable to write GitHub output: {error}"))?;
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

fn verify_engine_artifact(binary: &str, manifest_path: &str) -> Result<(), String> {
    let bytes = std::fs::read(binary).map_err(|error| format!("Unable to read binary: {error}"))?;
    let raw = read_to_string(manifest_path)
        .map_err(|error| format!("Unable to read manifest: {error}"))?;
    let manifest: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("Manifest is not valid JSON: {error}"))?;
    verify_artifact(&bytes, &manifest, "aw-engine")?;
    println!(
        "{{\"verified\":true,\"version\":\"{}\",\"target\":\"{}\"}}",
        manifest
            .get("version")
            .and_then(Value::as_str)
            .unwrap_or(""),
        manifest.get("target").and_then(Value::as_str).unwrap_or("")
    );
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
        [command, corpus, iterations] if command == "bench-queue-head" => {
            match bench(corpus, iterations) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
        }
        [command, base, head, root] if command == "changed-files" => {
            match changed_files(base, head, root) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(64)
                }
            }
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
        [command, base, head, root] if command == "validate-engineering-language" => {
            let args = [base.clone(), head.clone(), root.clone()];
            match engineering_command(&args) {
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
        [command, policy, base, head, root] if command == "validate-config-naming" => {
            match validate_config_naming_command(policy, base, head, root) {
                Ok(true) => ExitCode::SUCCESS,
                Ok(false) => ExitCode::from(1),
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::from(65)
                }
            }
        }
        [command, sha, branch, repository] if command == "validate-identity" => {
            println!(
                "{{\"is_full_sha\":{},\"is_active_branch\":{},\"is_repository\":{}}}",
                is_full_sha(sha),
                is_active_branch(branch),
                is_repository_name(repository)
            );
            ExitCode::SUCCESS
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
        [command, binary, manifest_path] if command == "verify-artifact" => {
            match verify_engine_artifact(binary, manifest_path) {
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
        [command, path] if command == "validate-path" => {
            println!(
                "{{\"is_safe_relative_path\":{}}}",
                is_safe_relative_path(path)
            );
            ExitCode::SUCCESS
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
