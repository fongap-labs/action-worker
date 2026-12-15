//! CI failure fingerprints and bounded retry markers.
//!
//! Only stable failure facts are hashed; timestamps and request IDs are
//! deliberately excluded.

use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const MAX_CI_FAILURE_ATTEMPTS: u32 = 3;
pub const MAX_CI_SERVER_RETRY_AFTER_SECONDS: u64 = 86_400;
const DIGEST_LENGTH: usize = 62;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiFailureIdentity {
    pub target_repository: String,
    pub workflow: String,
    pub job: String,
    pub step: String,
    pub error_kind: String,
    pub source_sha: String,
    pub repair_operation: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiFailureFinding {
    pub job: String,
    pub step: String,
    pub kind: String,
    pub recoverability: String,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkerContext {
    pub target_repository: String,
    pub workflow: String,
    pub source_sha: String,
    pub repair_operation: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CiFailureMarker {
    pub retryable: bool,
    pub retry_after_seconds: u64,
    pub fingerprint: String,
}

fn normalized(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ")
}

fn digest(value: &Value) -> String {
    let text = serde_json::to_string(value).unwrap_or_default();
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()[..DIGEST_LENGTH]
        .to_string()
}

pub fn ci_failure_fingerprint(identity: &CiFailureIdentity) -> String {
    digest(&json!([
        "action-worker-ci-failure-v1",
        normalized(&identity.target_repository),
        normalized(&identity.workflow),
        normalized(&identity.job),
        normalized(&identity.step),
        normalized(&identity.error_kind),
        identity.source_sha.to_lowercase(),
        normalized(&identity.repair_operation),
    ]))
}

pub fn server_retry_after_seconds(error_text: &str, now_ms: i64) -> Option<u64> {
    let retry_after =
        Regex::new(r"(?i)retry-after\s*[:=]\s*([^\r\n;]+)").expect("retry-after");
    let reset = Regex::new(r"(?i)x-ratelimit-reset\s*[:=]\s*(\d+)").expect("reset");
    let mut delays: Vec<u64> = Vec::new();
    for capture in retry_after.captures_iter(error_text) {
        let value = capture.get(1).map(|item| item.as_str().trim()).unwrap_or("");
        if value.is_empty() {
            continue;
        }
        if let Ok(seconds) = value.parse::<f64>() {
            if seconds.is_finite() && seconds >= 0.0 {
                delays.push(seconds.ceil() as u64);
                continue;
            }
        }
        if let Some(date) = crate::status::parse_timestamp(value) {
            delays.push((((date - now_ms) as f64 / 1000.0).ceil().max(0.0)) as u64);
        }
    }
    for capture in reset.captures_iter(error_text) {
        if let Some(value) = capture.get(1) {
            if let Ok(seconds) = value.as_str().parse::<i64>() {
                delays.push(
                    (((seconds * 1000 - now_ms) as f64 / 1000.0).ceil().max(0.0)) as u64,
                );
            }
        }
    }
    delays.into_iter().max()
}

pub fn ci_failure_marker(
    findings: &[CiFailureFinding],
    context: &MarkerContext,
    error_text: &str,
    now_ms: i64,
) -> String {
    let fallback = vec![CiFailureFinding {
        job: "unknown".to_string(),
        step: "unknown".to_string(),
        kind: "unknown".to_string(),
        recoverability: "unknown".to_string(),
        evidence: "unavailable".to_string(),
    }];
    let effective = if findings.is_empty() {
        &fallback
    } else {
        findings
    };
    let retry_after_seconds = server_retry_after_seconds(error_text, now_ms).unwrap_or(0);
    let retryable = retry_after_seconds <= MAX_CI_SERVER_RETRY_AFTER_SECONDS
        && effective.iter().all(|finding| {
            finding.recoverability == "safe_retry" && finding.evidence == "job_log"
        });
    let mut parts: Vec<String> = effective
        .iter()
        .map(|finding| {
            ci_failure_fingerprint(&CiFailureIdentity {
                target_repository: context.target_repository.clone(),
                workflow: context.workflow.clone(),
                job: finding.job.clone(),
                step: finding.step.clone(),
                error_kind: finding.kind.clone(),
                source_sha: context.source_sha.clone(),
                repair_operation: context.repair_operation.clone(),
            })
        })
        .collect();
    parts.sort();
    parts.dedup();
    let fingerprint = digest(&json!(["action-worker-ci-failure-set-v1", parts]));
    if retryable {
        format!("R{retry_after_seconds}:{fingerprint}")
    } else {
        format!("N:{fingerprint}")
    }
}

pub fn parse_ci_failure_marker(description: &str) -> Option<CiFailureMarker> {
    let retryable = Regex::new(r"^R(\d{1,5}):([0-9a-f]{62})$").expect("retry marker");
    if let Some(captures) = retryable.captures(description) {
        let seconds: u64 = captures.get(1)?.as_str().parse().ok()?;
        if seconds > MAX_CI_SERVER_RETRY_AFTER_SECONDS {
            return None;
        }
        return Some(CiFailureMarker {
            retryable: true,
            retry_after_seconds: seconds,
            fingerprint: captures.get(2)?.as_str().to_string(),
        });
    }
    let permanent = Regex::new(r"^N:([0-9a-f]{62})$").expect("permanent marker");
    permanent.captures(description).map(|captures| CiFailureMarker {
        retryable: false,
        retry_after_seconds: 0,
        fingerprint: captures.get(1).map(|item| item.as_str()).unwrap_or("").to_string(),
    })
}

pub fn ci_failure_retry_delay_ms(
    failure_count: i64,
    fingerprint: &str,
    retry_after_seconds: u64,
) -> u64 {
    let attempt = failure_count.clamp(1, MAX_CI_FAILURE_ATTEMPTS as i64) as u32;
    let exponential_ms = (5 * 60_000u64 * 2u64.pow(attempt - 1)).min(30 * 60_000);
    let jitter_byte = u8::from_str_radix(fingerprint.get(..2).unwrap_or("00"), 16).unwrap_or(0);
    let jitter_ms = (jitter_byte as f64 / 255.0 * 60_000.0).floor() as u64;
    (exponential_ms + jitter_ms).max(retry_after_seconds * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn identity() -> CiFailureIdentity {
        CiFailureIdentity {
            target_repository: "Fongap-Labs/Action-Worker".to_string(),
            workflow: "Central CI".to_string(),
            job: "Linux".to_string(),
            step: "Test".to_string(),
            error_kind: "assertion".to_string(),
            source_sha: SHA.to_uppercase(),
            repair_operation: "repair".to_string(),
        }
    }

    fn context() -> MarkerContext {
        let identity = identity();
        MarkerContext {
            target_repository: identity.target_repository,
            workflow: identity.workflow,
            source_sha: identity.source_sha,
            repair_operation: identity.repair_operation,
        }
    }

    fn safe_finding() -> CiFailureFinding {
        CiFailureFinding {
            job: "Linux".to_string(),
            step: "Test".to_string(),
            kind: "assertion".to_string(),
            recoverability: "safe_retry".to_string(),
            evidence: "job_log".to_string(),
        }
    }

    #[test]
    fn fingerprints_match_the_typescript_authority() {
        assert_eq!(
            ci_failure_fingerprint(&identity()),
            "9a8f784518817a75471f142b04c3abcc60bfbce2664eee1af9af6d2d2fb7c3"
        );
    }

    #[test]
    fn markers_round_trip_and_require_log_evidence() {
        let marker = ci_failure_marker(&[safe_finding()], &context(), "retry-after: 3", 0);
        assert_eq!(
            marker,
            "R3:1f6fc40da1c29e58e088b0f3d605995e2749923502796b36f242a62de37533"
        );
        assert_eq!(
            parse_ci_failure_marker(&marker),
            Some(CiFailureMarker {
                retryable: true,
                retry_after_seconds: 3,
                fingerprint: "1f6fc40da1c29e58e088b0f3d605995e2749923502796b36f242a62de37533"
                    .to_string()
            })
        );
        let mut unsafe_finding = safe_finding();
        unsafe_finding.evidence = "step_name".to_string();
        assert!(ci_failure_marker(&[unsafe_finding], &context(), "", 0).starts_with('N'));
        assert!(ci_failure_marker(&[], &context(), "", 0).starts_with('N'));
        assert_eq!(parse_ci_failure_marker("R90000:".to_string().as_str()), None);
        assert_eq!(parse_ci_failure_marker("garbage"), None);
    }

    #[test]
    fn retry_delay_is_bounded_and_server_aware() {
        assert_eq!(ci_failure_retry_delay_ms(2, &"ab".repeat(31), 10), 640_235);
        assert_eq!(ci_failure_retry_delay_ms(99, &"00".repeat(31), 0), 20 * 60_000);
        assert_eq!(ci_failure_retry_delay_ms(1, &"00".repeat(31), 3_600), 3_600_000);
        assert_eq!(
            server_retry_after_seconds("retry-after: 3\nx-ratelimit-reset: 1000", 0),
            Some(1000)
        );
        assert_eq!(server_retry_after_seconds("nothing", 0), None);
    }
}
