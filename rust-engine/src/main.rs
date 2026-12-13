use std::collections::BTreeSet;
use std::fs::{read_to_string, write, OpenOptions};
use std::io::Write;
use std::process::{Command, ExitCode};
use std::time::Instant;

use aw_engine::{
    artifact_manifest::{artifact_manifest, verify_artifact},
    ci_context::{detect_context, resolve_central_ci_plan},
    ci_contract_compatibility::{scan, ReadJson},
    ci_event_normalizer::{normalize_ci_event, output_lines},
    config_naming_validator::{external_policy, should_scan, validate_config_text},
    is_active_branch, is_full_sha, is_repository_name, is_safe_relative_path, parse_change_set,
    parse_queue_head,
    runtime_version_resolver::resolve_runtime_versions,
};
use serde_json::{json, Value};

const USAGE: &str = "Usage: aw-engine <ci-contract-compatibility | resolve-runtime-versions <policy> [--github-output] [root] | parse-queue-head <ref> | bench-queue-head <corpus> <iterations> | changed-files <base> <head> <root> | prepare-change-set <base> <head> <root> <output> | normalize-ci-event <event-path> <contract-path> | resolve-ci-range <root> | central-ci-plan <base> <head> <root> <policy-dir> <has-windows> <force-full> | validate-config-naming <policy> <base> <head> <root> | artifact-manifest <binary> <cargo-toml> <target> <output> | verify-artifact <binary> <manifest> | validate-identity <sha> <branch> <repository> | validate-path <path>>";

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
