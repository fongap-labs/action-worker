//! Central secret scan of the commits a pull request adds.
//!
//! Gitleaks is pinned and checksum-verified. Findings are printed redacted:
//! rule names and counts always; file and line only for public targets. Raw
//! scanner stderr never enters a public log.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const GITLEAKS_VERSION: &str = "8.30.1";
pub const GITLEAKS_LINUX_X64_SHA256: &str =
    "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb";
pub const GITLEAKS_LINUX_X64_ASSET_ID: u64 = 378332058;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadSource {
    pub url: String,
    pub headers: Vec<String>,
}

pub fn gitleaks_download_sources() -> Vec<DownloadSource> {
    let archive = format!("gitleaks_{GITLEAKS_VERSION}_linux_x64.tar.gz");
    vec![
        DownloadSource {
            url: format!(
                "https://github.com/gitleaks/gitleaks/releases/download/v{GITLEAKS_VERSION}/{archive}"
            ),
            headers: Vec::new(),
        },
        DownloadSource {
            url: format!(
                "https://api.github.com/repos/gitleaks/gitleaks/releases/assets/{GITLEAKS_LINUX_X64_ASSET_ID}"
            ),
            headers: vec![
                "Accept: application/octet-stream".to_string(),
                "X-GitHub-Api-Version: 2022-11-28".to_string(),
            ],
        },
    ]
}

fn is_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn sha256_file(path: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(path)?;
    Ok(Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanError {
    pub message: String,
    pub cannot_run: bool,
}

impl ScanError {
    fn cannot_run(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            cannot_run: true,
        }
    }

    fn usage(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            cannot_run: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Source import baselines
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceImportBaseline {
    pub bootstrap_sha: String,
    pub upstream_sha: String,
    pub source_repository: Option<String>,
}

pub fn load_source_import_baselines(policy: &Value) -> Result<Vec<SourceImportBaseline>, String> {
    if policy.get("schema_version").and_then(Value::as_i64) != Some(1) {
        return Err("Source import baseline policy is invalid.".to_string());
    }
    let entries = policy
        .get("baselines")
        .and_then(Value::as_array)
        .ok_or_else(|| "Source import baseline policy is invalid.".to_string())?;
    let mut seen = BTreeSet::new();
    let mut baselines = Vec::new();
    for entry in entries {
        let bootstrap = entry.get("bootstrap_sha").and_then(Value::as_str).unwrap_or("");
        let source = entry.get("source_sha").and_then(Value::as_str).unwrap_or("");
        let repository = entry
            .get("source_repository")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !is_sha(bootstrap) || !is_sha(source) || !crate::is_repository_name(repository) {
            return Err("Source import baseline policy contains an invalid record.".to_string());
        }
        if !seen.insert(bootstrap.to_string()) {
            return Err(
                "Source import baseline policy contains a duplicate bootstrap commit.".to_string(),
            );
        }
        baselines.push(SourceImportBaseline {
            bootstrap_sha: bootstrap.to_string(),
            upstream_sha: source.to_string(),
            source_repository: Some(format!("https://github.com/{repository}.git")),
        });
    }
    Ok(baselines)
}

pub fn resolve_source_import_base(baselines: &[SourceImportBaseline], base: &str) -> String {
    baselines
        .iter()
        .find(|entry| entry.bootstrap_sha == base)
        .map(|entry| entry.upstream_sha.clone())
        .unwrap_or_else(|| base.to_string())
}

fn git_import_command(root: &Path, args: &[&str]) -> Result<String, String> {
    let global_config = if cfg!(windows) { "NUL" } else { "/dev/null" };
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", global_config)
        .stdin(Stdio::null())
        .output()
        .map_err(|_| "Pinned source import command failed.".to_string())?;
    if !output.status.success() {
        return Err("Pinned source import command failed.".to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub fn ensure_pinned_import_source_available(
    root: &Path,
    baseline: &SourceImportBaseline,
) -> Result<String, String> {
    let mut object_type = git_import_command(root, &["cat-file", "-t", &baseline.upstream_sha])
        .unwrap_or_default();
    if object_type != "commit" {
        if let Some(repository) = &baseline.source_repository {
            git_import_command(
                root,
                &[
                    "fetch",
                    "--quiet",
                    "--no-tags",
                    "--no-recurse-submodules",
                    "--filter=blob:none",
                    "--depth=1",
                    repository,
                    &baseline.upstream_sha,
                ],
            )?;
            object_type = git_import_command(root, &["cat-file", "-t", &baseline.upstream_sha])?;
        }
    }
    if object_type != "commit" {
        return Err("Pinned source import baseline is unavailable as a Git commit.".to_string());
    }
    let actual = git_import_command(
        root,
        &[
            "rev-parse",
            "--verify",
            &format!("{}^{{commit}}", baseline.upstream_sha),
        ],
    )?;
    if actual != baseline.upstream_sha {
        return Err(
            "Pinned source import baseline does not match its immutable SHA.".to_string(),
        );
    }
    Ok(baseline.upstream_sha.clone())
}

// ---------------------------------------------------------------------------
    // Scanner outcomes
// ---------------------------------------------------------------------------

pub struct ScanSummary {
    pub count: usize,
    pub rules: String,
    pub annotations: Vec<String>,
}

pub fn scanner_failure_reason(
    status: Option<i32>,
    was_signaled: bool,
    error_code: Option<&str>,
    stderr: &str,
) -> String {
    match error_code {
        Some("ENOBUFS") => return "scanner output exceeded the bounded capture buffer".to_string(),
        Some("ENOENT") => return "scanner executable not found".to_string(),
        Some("EACCES") => return "scanner executable cannot be executed".to_string(),
        Some(_) => return "scanner process could not start".to_string(),
        None => {}
    }
    if was_signaled {
        return "scanner terminated by a signal".to_string();
    }
    let unknown_flag = Regex::new(r"(?i)unknown flag|unknown shorthand flag|unknown command").unwrap();
    let bad_config =
        Regex::new(r"(?i)invalid.*config|failed to.*config|config.*(?:error|parse)").unwrap();
    let bad_revision = Regex::new(
        r"(?i)fatal: bad revision|unknown revision|ambiguous argument|bad object|not a git repository",
    )
    .unwrap();
    if unknown_flag.is_match(stderr) {
        return "scanner rejected a CLI option".to_string();
    }
    if bad_config.is_match(stderr) {
        return "scanner rejected its configuration".to_string();
    }
    if bad_revision.is_match(stderr) {
        return "scanner could not resolve the Git commit range".to_string();
    }
    match status {
        Some(code) => format!("scanner exited with code {code}"),
        None => "scanner exited without a status".to_string(),
    }
}

pub fn summarize_findings(
    findings: &Value,
    is_target_public: bool,
) -> Result<ScanSummary, String> {
    let items = findings
        .as_array()
        .ok_or_else(|| "unreadable gitleaks report".to_string())?;
    let mut counts: Vec<(String, usize)> = Vec::new();
    for item in items {
        let rule = item
            .get("RuleID")
            .map(|value| match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .unwrap_or_else(|| "unknown".to_string());
        match counts.iter_mut().find(|(name, _)| name == &rule) {
            Some((_, count)) => *count += 1,
            None => counts.push((rule, 1)),
        }
    }
    let annotations = if is_target_public {
        items
            .iter()
            .take(20)
            .map(|item| {
                let file = item
                    .get("File")
                    .map(|value| match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_else(|| "undefined".to_string());
                let line = item
                    .get("StartLine")
                    .map(|value| match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_else(|| "undefined".to_string());
                let rule = item
                    .get("RuleID")
                    .map(|value| match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_else(|| "undefined".to_string());
                format!("::warning file={file},line={line}::{rule} (secret redacted)")
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(ScanSummary {
        count: items.len(),
        rules: counts
            .into_iter()
            .map(|(rule, count)| format!("{rule} x{count}"))
            .collect::<Vec<String>>()
            .join(", "),
        annotations,
    })
}

pub fn download_failure_reason(
    exit_code: Option<i32>,
    was_signaled: bool,
    error_code: Option<&str>,
    http_status: &str,
) -> String {
    if error_code == Some("ENOENT") {
        return "curl executable not found".to_string();
    }
    if error_code == Some("ETIMEDOUT") {
        return "download timed out".to_string();
    }
    if was_signaled {
        return "download process terminated by a signal".to_string();
    }
    if http_status.len() == 3
        && matches!(http_status.as_bytes()[0], b'4' | b'5')
        && http_status.bytes().all(|byte| byte.is_ascii_digit())
    {
        return format!("download returned HTTP {http_status}");
    }
    if exit_code != Some(0) {
        return format!(
            "download process failed with code {}",
            exit_code
                .map(|code| code.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        );
    }
    "download did not return HTTP 200".to_string()
}

fn download(directory: &Path) -> Result<PathBuf, String> {
    if !cfg!(target_os = "linux") || !cfg!(target_arch = "x86_64") {
        return Err("unsupported platform".to_string());
    }
    let archive_name = format!("gitleaks_{GITLEAKS_VERSION}_linux_x64.tar.gz");
    let path = directory.join(&archive_name);
    let mut downloaded = false;
    let mut last_failure = "download did not return HTTP 200".to_string();
    for source in gitleaks_download_sources() {
        let mut command = Command::new("curl");
        command.args([
            "--fail",
            "--location",
            "--silent",
            "--show-error",
            "--retry",
            "3",
            "--retry-all-errors",
            "--retry-delay",
            "1",
            "--connect-timeout",
            "15",
            "--max-time",
            "180",
            "--max-filesize",
            "20000000",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
        ]);
        for header in &source.headers {
            command.arg("--header").arg(header);
        }
        let output = command
            .arg("--output")
            .arg(&path)
            .args(["--write-out", "%{http_code}", &source.url])
            .output()
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    "curl executable not found".to_string()
                } else {
                    "download process could not start".to_string()
                }
            })?;
        let status = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if output.status.success() && status == "200" {
            downloaded = true;
            break;
        }
        last_failure = download_failure_reason(
            output.status.code(),
            output.status.code().is_none(),
            None,
            &status,
        );
    }
    if !downloaded {
        return Err(last_failure);
    }
    let digest = sha256_file(&path).map_err(|_| "downloaded archive is unreadable".to_string())?;
    if digest != GITLEAKS_LINUX_X64_SHA256 {
        return Err("checksum of the gitleaks archive does not match the pinned value".to_string());
    }
    let unpacked = Command::new("tar")
        .args(["-xzf"])
        .arg(&path)
        .arg("-C")
        .arg(directory)
        .arg("gitleaks")
        .status()
        .map_err(|_| "the archive could not be unpacked".to_string())?;
    if !unpacked.success() {
        return Err("the archive could not be unpacked".to_string());
    }
    Ok(directory.join("gitleaks"))
}

// ---------------------------------------------------------------------------
// Synthetic import scan commit
// ---------------------------------------------------------------------------

fn git_scan_command(
    target: &Path,
    args: &[&str],
    input: Option<&str>,
) -> Result<String, String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(target).args(args);
    if input.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    if args.first() == Some(&"commit-tree") {
        command
            .env("GIT_AUTHOR_NAME", "Central Security")
            .env("GIT_AUTHOR_EMAIL", "scanner@invalid")
            .env("GIT_COMMITTER_NAME", "Central Security")
            .env("GIT_COMMITTER_EMAIL", "scanner@invalid");
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "pinned import commit could not be verified".to_string())?;
    if let Some(input) = input {
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(input.as_bytes())
                .map_err(|_| "pinned import commit could not be verified".to_string())?;
        }
    }
    let output = child
        .wait_with_output()
        .map_err(|_| "pinned import commit could not be verified".to_string())?;
    if !output.status.success() {
        return Err("pinned import commit could not be verified".to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub fn synthetic_import_scan_commit(
    target: &Path,
    upstream: &str,
    head: &str,
) -> Result<String, String> {
    if git_scan_command(target, &["rev-parse", "--verify", &format!("{upstream}^{{commit}}")], None)?
        != upstream
        || git_scan_command(target, &["rev-parse", "--verify", &format!("{head}^{{commit}}")], None)?
            != head
    {
        return Err("pinned import commit identity mismatch".to_string());
    }
    let tree = git_scan_command(target, &["rev-parse", &format!("{head}^{{tree}}")], None)?;
    let scan_commit = git_scan_command(
        target,
        &["commit-tree", &tree, "-p", upstream],
        Some("Synthetic delta import security tree comparison\n"),
    )?;
    if !is_sha(&scan_commit) {
        return Err("synthetic import scan commit is invalid".to_string());
    }
    Ok(scan_commit)
}

pub fn synthetic_import_scan_commit_with_pinned_source(
    target: &Path,
    upstream: &str,
    head: &str,
    baselines: &[SourceImportBaseline],
    bootstrap: &str,
) -> Result<String, String> {
    let available = ensure_source_import_available(target, bootstrap, baselines)
        .map_err(|_| "pinned import commit could not be verified".to_string())?;
    if available.as_deref() != Some(upstream) {
        return Err("pinned import commit could not be verified".to_string());
    }
    synthetic_import_scan_commit(target, upstream, head)
}

pub fn ensure_source_import_available(
    root: &Path,
    bootstrap: &str,
    baselines: &[SourceImportBaseline],
) -> Result<Option<String>, String> {
    match baselines.iter().find(|entry| entry.bootstrap_sha == bootstrap) {
        None => Ok(None),
        Some(baseline) => ensure_pinned_import_source_available(root, baseline).map(Some),
    }
}

// ---------------------------------------------------------------------------
// Scan orchestration
// ---------------------------------------------------------------------------

pub struct ScanOptions<'a> {
    pub target: &'a str,
    pub base: &'a str,
    pub head: &'a str,
    pub config: &'a str,
    pub baseline_policy: &'a str,
}

fn temporary_work_directory() -> PathBuf {
    let root = std::env::var("RUNNER_TEMP").unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    Path::new(&root).join(format!(
        "gitleaks-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ))
}

pub fn run_scan(options: &ScanOptions<'_>, mode: &str) -> Result<i32, ScanError> {
    if options.target.is_empty() || options.base.is_empty() || options.head.is_empty() {
        return Err(ScanError::usage(
            "Usage: aw-engine central-secret-scan <target-root> <base-sha> <head-sha> [config] [baseline-policy]",
        ));
    }
    if !matches!(mode, "warn" | "enforce") {
        return Err(ScanError::usage("AW_GITLEAKS_MODE must be warn or enforce."));
    }
    if !is_sha(options.base) || !is_sha(options.head) {
        return Err(ScanError::usage("base and head must be full commit SHAs."));
    }
    let work = temporary_work_directory();
    std::fs::create_dir_all(&work)
        .map_err(|_| ScanError::cannot_run("the scan workspace could not be created"))?;
    let bin = match std::env::var("GITLEAKS_BIN") {
        Ok(value) if !value.is_empty() => PathBuf::from(value),
        _ => download(&work).map_err(ScanError::cannot_run)?,
    };
    let report = work.join("report.json");
    let baselines_text = std::fs::read_to_string(options.baseline_policy)
        .map_err(|_| ScanError::cannot_run("source import baseline policy is unavailable"))?;
    let baselines_value: Value = serde_json::from_str(&baselines_text)
        .map_err(|_| ScanError::cannot_run("source import baseline policy is invalid"))?;
    let baselines = load_source_import_baselines(&baselines_value)
        .map_err(ScanError::cannot_run)?;
    let comparison_base = resolve_source_import_base(&baselines, options.base);
    let scan_head = if comparison_base == options.base {
        options.head.to_string()
    } else {
        synthetic_import_scan_commit_with_pinned_source(
            Path::new(options.target),
            &comparison_base,
            options.head,
            &baselines,
            options.base,
        )
        .map_err(ScanError::cannot_run)?
    };
    let mut args: Vec<String> = vec![
        "git".to_string(),
        options.target.to_string(),
        "--log-opts".to_string(),
        format!("{comparison_base}..{scan_head}"),
        "--report-format".to_string(),
        "json".to_string(),
        "--report-path".to_string(),
        report.display().to_string(),
        "--redact".to_string(),
        "--no-banner".to_string(),
        "--exit-code".to_string(),
        "0".to_string(),
    ];
    if !options.config.is_empty() {
        args.push("--config".to_string());
        args.push(options.config.to_string());
    }
    let output = if bin.extension().and_then(|value| value.to_str()) == Some("mjs") {
        Command::new("node").arg(&bin).args(&args).output()
    } else {
        Command::new(&bin).args(&args).output()
    }
    .map_err(|error| {
        ScanError::cannot_run(scanner_failure_reason(
            None,
            false,
            error.raw_os_error().map(|_| "spawn").or(Some("ENOENT")),
            "",
        ))
    })?;
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if output.stdout.len() + output.stderr.len() > 8 * 1024 * 1024 {
        return Err(ScanError::cannot_run(
            "scanner output exceeded the bounded capture buffer",
        ));
    }
    if !output.status.success() {
        return Err(ScanError::cannot_run(scanner_failure_reason(
            output.status.code(),
            output.status.code().is_none(),
            None,
            &stderr,
        )));
    }
    let summary = {
        let text = std::fs::read_to_string(&report)
            .map_err(|_| ScanError::cannot_run("unreadable gitleaks report"))?;
        let findings: Value = serde_json::from_str(&text)
            .map_err(|_| ScanError::cannot_run("unreadable gitleaks report"))?;
        summarize_findings(
            &findings,
            std::env::var("TARGET_PRIVATE").as_deref() == Ok("false"),
        )
        .map_err(ScanError::cannot_run)?
    };
    let range = format!(
        "{}..{}",
        &comparison_base[..comparison_base.len().min(7)],
        &options.head[..options.head.len().min(7)]
    );
    if summary.count == 0 {
        println!("central secret scan: no findings in {range}");
        return Ok(0);
    }
    println!(
        "::warning::central secret scan: {} finding(s) in {range} (rules: {})",
        summary.count, summary.rules
    );
    for line in &summary.annotations {
        println!("{line}");
    }
    if mode == "enforce" {
        eprintln!(
            "::error::central secret scan found {} finding(s)",
            summary.count
        );
        return Ok(1);
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn findings_are_summarised_by_rule_in_first_seen_order() {
        let findings = json!([
            {"RuleID": "jwt", "File": "a.txt", "StartLine": 1},
            {"RuleID": "jwt", "File": "b.txt", "StartLine": 2},
            {"RuleID": "aws-access-token", "File": "c.txt", "StartLine": 3}
        ]);
        let private = summarize_findings(&findings, false).unwrap();
        assert_eq!(private.count, 3);
        assert_eq!(private.rules, "jwt x2, aws-access-token x1");
        assert!(private.annotations.is_empty());
        let public = summarize_findings(&findings, true).unwrap();
        assert_eq!(public.annotations.len(), 3);
        assert!(public.annotations[0].contains("::warning file=a.txt,line=1::jwt (secret redacted)"));
        assert!(summarize_findings(&json!({}), true).is_err());
    }

    #[test]
    fn scanner_failures_reveal_only_safe_categories() {
        assert_eq!(
            scanner_failure_reason(Some(126), false, None, "Error: unknown flag --unsupported"),
            "scanner rejected a CLI option"
        );
        assert_eq!(
            scanner_failure_reason(None, false, Some("ENOBUFS"), ""),
            "scanner output exceeded the bounded capture buffer"
        );
        assert_eq!(
            scanner_failure_reason(Some(128), false, None, "fatal: bad revision; secret=never"),
            "scanner could not resolve the Git commit range"
        );
        assert_eq!(
            scanner_failure_reason(Some(3), false, None, ""),
            "scanner exited with code 3"
        );
        assert_eq!(
            scanner_failure_reason(None, true, None, ""),
            "scanner terminated by a signal"
        );
    }

    #[test]
    fn downloads_classify_http_and_transport_failures() {
        let sources = gitleaks_download_sources();
        assert_eq!(sources.len(), 2);
        assert_eq!(
            sources[0].url,
            "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz"
        );
        assert_eq!(
            sources[1].url,
            "https://api.github.com/repos/gitleaks/gitleaks/releases/assets/378332058"
        );
        assert_eq!(
            download_failure_reason(Some(22), false, None, "403"),
            "download returned HTTP 403"
        );
        assert_eq!(
            download_failure_reason(Some(28), false, None, "000"),
            "download process failed with code 28"
        );
        assert_eq!(
            download_failure_reason(None, false, Some("ENOENT"), ""),
            "curl executable not found"
        );
    }

    #[test]
    fn baseline_policy_resolves_the_pinned_upstream() {
        let policy = json!({
            "schema_version": 1,
            "baselines": [{
                "bootstrap_sha": "a".repeat(40),
                "source_sha": "b".repeat(40),
                "source_repository": "fongap-labs/delta"
            }]
        });
        let baselines = load_source_import_baselines(&policy).unwrap();
        assert_eq!(resolve_source_import_base(&baselines, &"a".repeat(40)), "b".repeat(40));
        assert_eq!(resolve_source_import_base(&baselines, &"c".repeat(40)), "c".repeat(40));
        assert!(load_source_import_baselines(&json!({"schema_version": 1, "baselines": [{}]})).is_err());
        let duplicate = json!({"schema_version": 1, "baselines": [
            {"bootstrap_sha": "a".repeat(40), "source_sha": "b".repeat(40), "source_repository": "o/r"},
            {"bootstrap_sha": "a".repeat(40), "source_sha": "c".repeat(40), "source_repository": "o/r"}
        ]});
        assert!(load_source_import_baselines(&duplicate).is_err());
    }

    fn git(directory: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(directory)
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn scratch(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "aw-secret-scan-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn synthetic_import_scan_compares_only_the_pinned_parent_and_tree() {
        let directory = scratch("synthetic");
        git(&directory, &["init", "-b", "main"]);
        git(&directory, &["config", "user.name", "Security fixture"]);
        git(&directory, &["config", "user.email", "security@invalid"]);
        std::fs::write(directory.join("upstream.txt"), "known-upstream-content\n").unwrap();
        git(&directory, &["add", "-A"]);
        git(&directory, &["commit", "-m", "upstream"]);
        let upstream = git(&directory, &["rev-parse", "HEAD"]);
        git(&directory, &["checkout", "--orphan", "delta-import"]);
        git(&directory, &["rm", "-rf", "."]);
        std::fs::write(directory.join("upstream.txt"), "known-upstream-content\n").unwrap();
        std::fs::write(directory.join("delta.txt"), "new-data\n").unwrap();
        git(&directory, &["add", "-A"]);
        git(&directory, &["commit", "-m", "import"]);
        let head = git(&directory, &["rev-parse", "HEAD"]);
        let synthetic = synthetic_import_scan_commit(&directory, &upstream, &head).unwrap();
        assert_eq!(git(&directory, &["show", "-s", "--format=%P", &synthetic]), upstream);
        assert_eq!(
            git(&directory, &["diff", "--name-only", &upstream, &synthetic]),
            "delta.txt"
        );
        assert_ne!(synthetic, head);
        assert!(synthetic_import_scan_commit(&directory, &"0".repeat(40), &head).is_err());
        let _ = std::fs::remove_dir_all(directory);
    }

    #[test]
    fn pinned_source_is_fetched_only_when_the_target_lacks_it() {
        let scratch = scratch("import-source");
        let source_work = scratch.join("source-work");
        let source_bare = scratch.join("source.git");
        let target = scratch.join("target");
        std::fs::create_dir_all(&source_work).unwrap();
        std::fs::create_dir_all(&target).unwrap();
        git(&source_work, &["init", "-b", "main"]);
        git(&source_work, &["config", "user.name", "Secret scan fixture"]);
        git(&source_work, &["config", "user.email", "secret-scan@invalid"]);
        std::fs::write(source_work.join("inherited.txt"), "pinned upstream content\n").unwrap();
        git(&source_work, &["add", "-A"]);
        git(&source_work, &["commit", "-m", "pinned upstream"]);
        let upstream = git(&source_work, &["rev-parse", "HEAD"]);
        let init = Command::new("git")
            .args(["init", "--bare"])
            .arg(&source_bare)
            .status()
            .unwrap();
        assert!(init.success());
        git(&source_work, &["remote", "add", "fixture", source_bare.to_str().unwrap()]);
        git(&source_work, &["push", "fixture", "main"]);
        git(&target, &["init", "-b", "delta-import"]);
        git(&target, &["config", "user.name", "Secret scan fixture"]);
        git(&target, &["config", "user.email", "secret-scan@invalid"]);
        std::fs::write(target.join("inherited.txt"), "pinned upstream content\n").unwrap();
        std::fs::write(target.join("delta.txt"), "Delta-owned content\n").unwrap();
        git(&target, &["add", "-A"]);
        git(&target, &["commit", "-m", "Delta import"]);
        let head = git(&target, &["rev-parse", "HEAD"]);
        let baseline = SourceImportBaseline {
            bootstrap_sha: "a".repeat(40),
            upstream_sha: upstream.clone(),
            source_repository: Some(source_bare.display().to_string()),
        };
        let scan_head = synthetic_import_scan_commit_with_pinned_source(
            &target,
            &upstream,
            &head,
            &[baseline],
            &"a".repeat(40),
        )
        .unwrap();
        assert_eq!(
            git(&target, &["rev-parse", "--verify", &format!("{upstream}^{{commit}}")]),
            upstream
        );
        assert_eq!(git(&target, &["show", "-s", "--format=%P", &scan_head]), upstream);
        assert_eq!(
            git(&target, &["diff", "--name-only", &upstream, &scan_head]),
            "delta.txt"
        );
        let _ = std::fs::remove_dir_all(scratch);
    }
}
