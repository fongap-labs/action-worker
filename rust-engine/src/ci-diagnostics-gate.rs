//! Rust implementation of CI failure classification.
//!
//! The recorded corpus preserves compatibility with the retired TypeScript diagnostics.

use regex::Regex;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Severity {
    High,
    Medium,
    Low,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::High => "high",
            Self::Medium => "medium",
            Self::Low => "low",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recoverability {
    SafeRetry,
    DoNotRetry,
    Unknown,
}

impl Recoverability {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SafeRetry => "safe_retry",
            Self::DoNotRetry => "do_not_retry",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Evidence {
    JobLog,
    StepName,
    Unavailable,
}

impl Evidence {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::JobLog => "job_log",
            Self::StepName => "step_name",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedStep {
    pub job: String,
    pub step: String,
    pub kind: String,
    // Preserve the signed retry identity when a more precise diagnosis is added.
    pub retry_identity_kind: String,
    pub severity: Severity,
    pub recoverability: Recoverability,
    pub evidence: Evidence,
    pub recommendation: String,
    pub job_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct WorkflowJobFact {
    pub id: Option<u64>,
    pub name: Option<String>,
    pub html_url: Option<String>,
    pub conclusion: Option<String>,
    pub steps: Vec<(Option<String>, Option<String>)>,
}

struct Rule {
    kind: &'static str,
    severity: Severity,
    recoverability: Recoverability,
    recommendation: &'static str,
    pattern: Regex,
    legacy_pattern: Option<Regex>,
}

impl Rule {
    fn legacy_matches(&self, text: &str) -> bool {
        self.legacy_pattern.as_ref().unwrap_or(&self.pattern).is_match(text)
    }
}

fn rules() -> Vec<Rule> {
    let make = |kind, severity, recoverability, recommendation, pattern: &str| Rule {
        kind,
        severity,
        recoverability,
        recommendation,
        pattern: Regex::new(&format!("(?i){}", if kind == "dependency" {
            // A Gradle ensureResolved/ResourceResolver stack frame is not npm ERESOLVE.
            pattern.replace("ERESOLVE", r"\bERESOLVE\b")
        } else {
            pattern.to_string()
        })).expect("rule regex"),
        legacy_pattern: (kind == "dependency")
            .then(|| Regex::new(&format!("(?i){pattern}")).expect("legacy identity regex")),
    };
    vec![
        make("credential_missing", Severity::High, Recoverability::DoNotRetry,
            "Verify the existing credential name and Environment scope without reading its value.",
            r"missing required .{0,100}(?:token|secret|credential|api key|private key)|(?:secret|token|credential) (?:was )?(?:not found|not available|is unavailable)"),
        make("permission", Severity::High, Recoverability::DoNotRetry,
            "Check the installed app scope and requested permission; keep the existing gate enabled.",
            r"\bHTTP\s*(?:401|403)\b|permission denied|resource not accessible|insufficient scope|unauthorized|access denied"),
        make("security_gate", Severity::High, Recoverability::DoNotRetry,
            "Review the security evidence and trusted source; never bypass the gate.",
            r"secret scanning|security (?:scan|checks|gate)|attestation|provenance|signature verification|main write guard"),
        make("dependency", Severity::Medium, Recoverability::DoNotRetry,
            "Inspect the dependency and lockfile error; retry only if the log proves a transient fetch failure.",
            r"ERESOLVE|unable to resolve dependency|lockfile (?:is )?(?:out of date|incompatible)|package .* not found|could not resolve dependency"),
        make("configuration", Severity::Medium, Recoverability::DoNotRetry,
            "Correct the named configuration at its owning scope; do not retry unchanged input.",
            r"invalid (?:configuration|config|environment variable)|missing required configuration|must be configured|malformed (?:configuration|input)|\b(?:is|was) invalid\b|is unavailable or invalid"),
        make("stale_task", Severity::Medium, Recoverability::DoNotRetry,
            "Skip this stale task and evaluate the current source SHA before dispatching work.",
            r"task (?:has )?(?:expired|is stale)|stale (?:task|head|sha)|superseded (?:head|commit|task)|no longer current|outdated head sha"),
        make("source_test", Severity::Medium, Recoverability::DoNotRetry,
            "Fix the source or test failure and rerun the unchanged merge gate.",
            r"AssertionError|\bnot ok \d|test(?:s)? failed|typecheck failed|typescript error|\berror TS\d+\b|lint failed|biome lint failed|central-ci: phase=biome status=failed"),
        make("api_rate_limit", Severity::Low, Recoverability::SafeRetry,
            "Retry within the task budget after the server-provided rate-limit delay.",
            r"\bHTTP\s*429\b|rate limit|secondary rate limit|abuse detection|retry-after"),
        make("transient_network", Severity::Low, Recoverability::SafeRetry,
            "Retry the idempotent operation with bounded backoff; stop when its budget is exhausted.",
            r"ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT_TIMEOUT|fetch failed|socket hang up|connection reset|temporary failure in name resolution|network is unreachable"),
        make("upstream_service", Severity::Low, Recoverability::SafeRetry,
            "Retry once the upstream service recovers, respecting Retry-After and the task budget.",
            r"\bHTTP\s*5(?:00|02|03|04)\b|internal server error|bad gateway|service unavailable|gateway timeout|upstream (?:service )?(?:error|unavailable)"),
        make("runner", Severity::Low, Recoverability::SafeRetry,
            "Confirm the runner was lost or unavailable, then retry the idempotent job once within budget.",
            r"runner (?:was )?(?:lost|unavailable|shutdown)|failed to provision (?:a )?runner|runner has received a shutdown signal|no hosted parallelism"),
    ]
}

// These exact, emitted error lines supplement the original rules. In particular,
// do not treat a printed shell command or a bare numeric 429 as error evidence.
fn exact_rules() -> Vec<Rule> {
    let make = |kind, severity, recoverability, recommendation, pattern: &str| Rule {
        kind,
        severity,
        recoverability,
        recommendation,
        pattern: Regex::new(&format!(
            r"(?im)^(?:\d{{4}}-\d\d-\d\dT[^ \r\n]+Z[ \t]+)?[ \t]*(?:##\[error\])?[ \t]*(?:{pattern})[ \t]*\r?$"
        )).expect("exact evidence regex"),
        legacy_pattern: None,
    };
    vec![
        make("governance_conflict", Severity::Medium, Recoverability::DoNotRetry,
            "Correct the named governance violation; retain the existing rule and rerun the required gate.",
            r"Change title type must be one of: feat, fix, chore\.|SOURCE_FILE_CAPACITY .+: \d+ > \d+ bytes\.|SOURCE_TREE_CAPACITY: \d+ > \d+ bytes\."),
        make("evidence_missing", Severity::High, Recoverability::DoNotRetry,
            "Recover and validate the original evidence at its owning scope; never substitute an unrelated successful check.",
            r"Missing CI Evidence: .+|Private branch CI evidence is missing, stale or incomplete\.|Repair CI Evidence is missing, skipped, untrusted or failed\.|SOURCE_CAPACITY_READ_ERROR: cannot verify the exact committed Git tree\."),
        make("api_rate_limit", Severity::Low, Recoverability::SafeRetry,
            "Retry within the task budget after the server-provided rate-limit delay.",
            r"(?:> |Caused by: org\.gradle\.internal\.resource\.HttpErrorStatusCodeException: )?Received status code 429 from server: Too Many Requests"),
    ]
}

fn fallback_kind(label: &str) -> Option<&'static str> {
    let has = |pattern: &str| Regex::new(&format!("(?i){pattern}")).expect("fallback regex").is_match(label);
    if has("secret|security|attestation|provenance|signature") {
        Some("security_gate")
    } else if has("permission|app token|mint .*token|unauthorized|access denied|credential") {
        Some("permission")
    } else if has("rate limit|quota") {
        Some("api_rate_limit")
    } else if has("network|timeout|checkout|runner|download") {
        Some("transient_network")
    } else if has("npm|install dependencies|dependency") {
        Some("dependency")
    } else if has("config|environment|variable") {
        Some("configuration")
    } else if has("expired|stale|superseded") {
        Some("stale_task")
    } else if has("lint|biome|typescript|type.check|unit tests|contract tests|naming|actionlint|static analysis") {
        Some("source_test")
    } else {
        None
    }
}

fn finding(job: &str, step: &str, rule: &Rule, evidence: Evidence) -> FailedStep {
    FailedStep {
        job: job.to_string(),
        step: step.to_string(),
        kind: rule.kind.to_string(),
        retry_identity_kind: rule.kind.to_string(),
        severity: rule.severity,
        recoverability: if evidence == Evidence::JobLog {
            rule.recoverability
        } else {
            Recoverability::Unknown
        },
        evidence,
        recommendation: if evidence == Evidence::JobLog {
            rule.recommendation.to_string()
        } else {
            "Step names are not root-cause evidence; inspect the failed job log before retrying.".to_string()
        },
        job_url: None,
    }
}

pub fn classify_failure(job: &str, step: &str, error_text: &str) -> FailedStep {
    classify_failure_with_log(job, step, error_text, error_text)
}

fn classify_failure_with_log(job: &str, step: &str, error_text: &str, raw_log: &str) -> FailedStep {
    let detail = error_text.trim();
    if !detail.is_empty() || !raw_log.trim().is_empty() {
        let known = rules();
        let legacy = known.iter().find(|rule| rule.legacy_matches(detail));
        let actual = known.iter().find(|rule| rule.pattern.is_match(detail));
        let exact = exact_rules();
        let supplemental = exact.iter().find(|rule| rule.pattern.is_match(raw_log));
        // Keep any established deterministic failure ahead of transient evidence.
        let selected = actual.filter(|rule| rule.recoverability == Recoverability::DoNotRetry)
            .or_else(|| supplemental.filter(|rule| rule.recoverability == Recoverability::DoNotRetry))
            .or(actual)
            .or(supplemental);
        if let Some(rule) = selected {
            let mut result = finding(job, step, rule, Evidence::JobLog);
            // New diagnostic names and a corrected matcher must not reset the
            // budget for an unchanged source with a previously signed marker.
            result.retry_identity_kind = legacy.map(|rule| rule.kind).unwrap_or("unknown").to_string();
            return result;
        }
        return FailedStep {
            job: job.to_string(),
            step: step.to_string(),
            kind: "unknown".to_string(),
            retry_identity_kind: legacy.map(|rule| rule.kind).unwrap_or("unknown").to_string(),
            severity: Severity::Medium,
            recoverability: Recoverability::Unknown,
            evidence: Evidence::JobLog,
            recommendation: "The log did not match a known cause; inspect it before changing code or retrying.".to_string(),
            job_url: None,
        };
    }
    let label = format!("{job} {step}").to_ascii_lowercase();
    if let Some(kind) = fallback_kind(&label) {
        if let Some(rule) = rules().into_iter().find(|rule| rule.kind == kind) {
            return finding(job, step, &rule, Evidence::StepName);
        }
    }
    FailedStep {
        job: job.to_string(),
        step: step.to_string(),
        kind: "unknown".to_string(),
        retry_identity_kind: "unknown".to_string(),
        severity: Severity::Medium,
        recoverability: Recoverability::Unknown,
        evidence: Evidence::Unavailable,
        recommendation: "Read the failed job log and classify the root cause before making changes.".to_string(),
        job_url: None,
    }
}

fn safe_job_url(value: Option<&str>) -> Option<String> {
    let value = value?;
    let pattern = Regex::new(
        r"^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/actions/runs/[0-9]+/job/[0-9]+$",
    )
    .expect("url regex");
    pattern.is_match(value).then(|| value.to_string())
}

fn useful_failure_lines(log: &str) -> String {
    let lines: Vec<&str> = log.lines().collect();
    let annotated_pattern = Regex::new(
        r"(?i)##\[error\]|\b(?:Error|Exception|Failed|failure):|\bHTTP\s*(?:401|403|408|429|5\d\d)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|npm ERR!|AssertionError",
    )
    .expect("annotated regex");
    // Preserve the original line selection for the legacy signed retry identity.
    let do_not_retry: Vec<Rule> = rules()
        .into_iter()
        .filter(|rule| rule.recoverability == Recoverability::DoNotRetry && rule.kind != "security_gate")
        .collect();
    let annotated: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|line| {
            annotated_pattern.is_match(line)
                || do_not_retry.iter().any(|rule| rule.legacy_matches(line))
        })
        .collect();
    if annotated.is_empty() {
        let start = lines.len().saturating_sub(80);
        lines[start..].join("\n")
    } else {
        annotated.join("\n")
    }
}

/// Mirrors `summarizeFailures`.
pub fn summarize_failures(jobs: &[WorkflowJobFact], logs: &[(u64, String)]) -> Vec<FailedStep> {
    let mut failures = Vec::new();
    for job in jobs {
        let name = job.name.as_deref().unwrap_or("");
        if name.is_empty() || name == "validate-merge" || job.conclusion.as_deref() != Some("failure") {
            continue;
        }
        let steps: Vec<&(Option<String>, Option<String>)> = job
            .steps
            .iter()
            .filter(|(_, conclusion)| conclusion.as_deref() == Some("failure"))
            .collect();
        let raw_log = job.id
            .and_then(|id| logs.iter().find(|(key, _)| *key == id))
            .map(|(_, log)| log.as_str())
            .unwrap_or_default();
        let error_text = if raw_log.is_empty() { String::new() } else { useful_failure_lines(raw_log) };
        if steps.is_empty() {
            let mut failure = classify_failure_with_log(name, "Unknown failing step", &error_text, raw_log);
            failure.job_url = safe_job_url(job.html_url.as_deref());
            failures.push(failure);
            continue;
        }
        for (step_name, _) in steps {
            let label = step_name.as_deref().unwrap_or("Unknown failing step");
            let mut failure = classify_failure_with_log(name, label, &error_text, raw_log);
            failure.job_url = safe_job_url(job.html_url.as_deref());
            failures.push(failure);
        }
    }
    let weight = |severity: Severity| match severity {
        Severity::High => 0,
        Severity::Medium => 1,
        Severity::Low => 2,
    };
    failures.sort_by_key(|item| weight(item.severity));
    failures
}

/// Hashes only stable failure facts (ASCII-equivalent of the TypeScript NFKC form).
pub fn ci_failure_fingerprint(
    target_repository: &str,
    workflow: &str,
    job: &str,
    step: &str,
    error_kind: &str,
    source_sha: &str,
    repair_operation: &str,
) -> String {
    let normalize = |value: &str| {
        value
            .trim()
            .to_lowercase()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let fields = [
        "action-worker-ci-failure-v1".to_string(),
        normalize(target_repository),
        normalize(workflow),
        normalize(job),
        normalize(step),
        normalize(error_kind),
        source_sha.to_lowercase(),
        normalize(repair_operation),
    ];
    let encoded = serde_json::to_string(&fields).unwrap_or_default();
    format!("{:x}", Sha256::digest(encoded.as_bytes()))
        .chars()
        .take(62)
        .collect()
}

fn safe_label(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|ch| if matches!(ch, '\r' | '\n' | '|') { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let escaped: String = collapsed
        .chars()
        .map(|ch| {
            if "\\`*_{}[]()<>#+.!".contains(ch) {
                format!("\\{ch}")
            } else {
                ch.to_string()
            }
        })
        .collect();
    escaped.chars().take(140).collect()
}

/// Mirrors `markdownFailureSummary`.
pub fn markdown_failure_summary(findings: &[FailedStep], repository: &str, run_id: &str) -> String {
    let url = format!("https://github.com/{repository}/actions/runs/{run_id}");
    let mut lines = vec![
        "### CI failure triage (informational; cannot override the merge gate)".to_string(),
        String::new(),
        format!("[Open the failed run]({url})"),
        String::new(),
        "| Job | Failed step | Category / severity | Recovery | Evidence | Suggested verification |".to_string(),
        "| --- | --- | --- | --- | --- | --- |".to_string(),
    ];
    for item in findings.iter().take(20) {
        let job_url = safe_job_url(item.job_url.as_deref());
        let job = match job_url {
            Some(url) => format!("[{}]({url})", safe_label(&item.job)),
            None => safe_label(&item.job),
        };
        let evidence = if item.evidence == Evidence::JobLog {
            "job log".to_string()
        } else {
            item.evidence.as_str().replace('_', " ")
        };
        lines.push(format!(
            "| {job} | {} | {} / {} | {} | {evidence} | {} |",
            safe_label(&item.step),
            item.kind,
            item.severity.as_str(),
            item.recoverability.as_str(),
            safe_label(&item.recommendation)
        ));
    }
    if findings.len() > 20 {
        lines.push(String::new());
        lines.push(format!("Further failed steps omitted: {}.", findings.len() - 20));
    }
    if findings.is_empty() {
        lines.push(String::new());
        lines.push("No failed upstream step was visible; inspect the run directly.".to_string());
    }
    lines.push(String::new());
    lines.join("\n")
}
