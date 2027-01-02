use serde_json::Value;

use aw_engine::ci_diagnostics_gate::{
    classify_failure, markdown_failure_summary, summarize_failures, WorkflowJobFact,
};

#[test]
fn ci_diagnostics_match_recorded_typescript_outputs() {
    let raw = include_str!("../corpus/ci-diagnostics.json");
    let corpus: Value = serde_json::from_str(raw).expect("corpus must be valid JSON");

    for case in corpus["classifications"].as_array().expect("classifications") {
        let job = case["job"].as_str().expect("job");
        let step = case["step"].as_str().expect("step");
        let error = case["errorText"].as_str().expect("errorText");
        let expected = &case["result"];
        let actual = classify_failure(job, step, error);
        assert_eq!(actual.job, expected["job"].as_str().expect("job"));
        assert_eq!(actual.step, expected["step"].as_str().expect("step"));
        assert_eq!(actual.kind, expected["kind"].as_str().expect("kind"), "case: {job}/{step} {error}");
        assert_eq!(actual.retry_identity_kind, expected["kind"].as_str().expect("kind"));
        assert_eq!(actual.severity.as_str(), expected["severity"].as_str().expect("severity"));
        assert_eq!(actual.recoverability.as_str(), expected["recoverability"].as_str().expect("recoverability"));
        assert_eq!(actual.evidence.as_str(), expected["evidence"].as_str().expect("evidence"));
        assert_eq!(actual.recommendation, expected["recommendation"].as_str().expect("recommendation"));
    }

    let jobs: Vec<WorkflowJobFact> = [
        (Some(1u64), Some("build"), Some("https://github.com/fongap-labs/action-worker/actions/runs/42/job/1"), Some("failure"), vec![(Some("Run tests"), Some("failure")), (Some("Setup"), Some("success"))]),
        (None, Some("validate-merge"), None, Some("failure"), vec![]),
        (Some(3), Some("api"), None, Some("success"), vec![]),
    ]
    .into_iter()
    .map(|(id, name, url, conclusion, steps)| WorkflowJobFact {
        id,
        name: name.map(str::to_string),
        html_url: url.map(str::to_string),
        conclusion: conclusion.map(str::to_string),
        steps: steps
            .into_iter()
            .map(|(step, result)| (step.map(str::to_string), result.map(str::to_string)))
            .collect(),
    })
    .collect();
    let logs = vec![(
        1u64,
        "##[error]AssertionError: expected 1 to equal 2\nError: tests failed".to_string(),
    )];

    let actual_summary = summarize_failures(&jobs, &logs);
    let expected_summary = corpus["summary"].as_array().expect("summary");
    assert_eq!(actual_summary.len(), expected_summary.len());
    for (actual, expected) in actual_summary.iter().zip(expected_summary.iter()) {
        assert_eq!(actual.kind, expected["kind"].as_str().expect("kind"));
        assert_eq!(actual.severity.as_str(), expected["severity"].as_str().expect("severity"));
        assert_eq!(actual.recoverability.as_str(), expected["recoverability"].as_str().expect("recoverability"));
        assert_eq!(actual.evidence.as_str(), expected["evidence"].as_str().expect("evidence"));
        assert_eq!(actual.job_url.as_deref(), expected["job_url"].as_str());
    }

    let actual_markdown = markdown_failure_summary(&actual_summary, "fongap-labs/action-worker", "42");
    assert_eq!(actual_markdown, corpus["markdown"].as_str().expect("markdown"));
}

fn failed_job(id: Option<u64>, name: &str, step: Option<&str>, url: Option<&str>) -> WorkflowJobFact {
    WorkflowJobFact {
        id,
        name: Some(name.to_string()),
        html_url: url.map(str::to_string),
        conclusion: Some("failure".to_string()),
        steps: step
            .map(|label| vec![(Some(label.to_string()), Some("failure".to_string()))])
            .unwrap_or_default(),
    }
}

#[test]
fn aggregate_gate_is_not_the_root_cause() {
    let findings = summarize_failures(&[
        failed_job(None, "validate-merge", Some("Aggregate merge gate"), None),
        failed_job(None, "Security checks", Some("Validate security gate"), None),
        failed_job(None, "Static analysis", Some("Lint with Biome"), None),
        failed_job(None, "Main CI", Some("Mint PR status write token"), None),
    ], &[]);
    let actual: Vec<_> = findings.iter().map(|finding| (
        finding.kind.as_str(), finding.severity.as_str(), finding.recoverability.as_str()
    )).collect();
    assert_eq!(actual, [
        ("security_gate", "high", "unknown"),
        ("permission", "high", "unknown"),
        ("source_test", "medium", "unknown"),
    ]);
    assert!(findings.iter().all(|finding| finding.evidence.as_str() == "step_name"));
}

#[test]
fn log_evidence_distinguishes_temporary_faults_from_permanent_blockers() {
    for (detail, kind, recovery) in [
        ("temporary network failure: ECONNRESET", "transient_network", "safe_retry"),
        ("API rate limit exceeded (HTTP 429); Retry-After: 30", "api_rate_limit", "safe_retry"),
        ("Cloudflare returned HTTP 503 Service Unavailable", "upstream_service", "safe_retry"),
        ("The hosted runner lost communication with the server", "runner", "safe_retry"),
        ("npm ERR! ERESOLVE unable to resolve dependency tree", "dependency", "do_not_retry"),
        ("npm ERR! code ECONNRESET", "transient_network", "safe_retry"),
        ("npm ERR! command failed", "unknown", "unknown"),
        ("ECONNRESET\nAssertionError: expected 2 to equal 3", "source_test", "do_not_retry"),
        ("ETIMEDOUT\nAIG_PUBLIC_URL is invalid", "configuration", "do_not_retry"),
        ("ERESOLVE\nHTTP 503", "dependency", "do_not_retry"),
        ("HTTP 503\nerror TS2322: Type mismatch", "source_test", "do_not_retry"),
        ("AIG_PUBLIC_URL is invalid", "configuration", "do_not_retry"),
        ("Resource not accessible by integration (HTTP 403)", "permission", "do_not_retry"),
        ("Missing required ai-gateway-ops configuration: CLOUDFLARE_API_TOKEN_OPS", "credential_missing", "do_not_retry"),
        ("AssertionError: expected 2 to equal 3", "source_test", "do_not_retry"),
        ("central-ci: phase=biome status=failed exit=1", "source_test", "do_not_retry"),
        ("Secret scanning security gate failed", "security_gate", "do_not_retry"),
        ("Task expired because the head SHA was superseded", "stale_task", "do_not_retry"),
        ("Unexpected gateway response", "unknown", "unknown"),
    ] {
        let finding = classify_failure("Arbitrary step name", "Run", detail);
        assert_eq!(finding.kind, kind, "{detail}");
        assert_eq!(finding.recoverability.as_str(), recovery, "{detail}");
        assert_eq!(finding.evidence.as_str(), "job_log", "{detail}");
    }
    let finding = classify_failure(
        "Security checks", "Validate security gate", "npm ERR! ERESOLVE unable to resolve dependency tree"
    );
    assert_eq!(finding.kind, "dependency");
    assert_eq!(finding.recoverability.as_str(), "do_not_retry");
}

#[test]
fn early_deterministic_failures_prevent_late_transient_retry() {
    use aw_engine::failure::{ci_failure_marker, CiFailureFinding, MarkerContext};
    let job = failed_job(Some(42), "Central CI", None, None);
    for (line, kind) in [
        ("not ok 1 - source regression", "source_test"),
        ("AIG_PUBLIC_URL is invalid", "configuration"),
        ("central-ci: phase=biome status=failed exit=1", "source_test"),
    ] {
        let log = format!("{line}\n{}", "Error: ECONNRESET\n".repeat(81));
        let findings = summarize_failures(&[job.clone()], &[(42, log.clone())]);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].kind, kind);
        assert_eq!(findings[0].recoverability.as_str(), "do_not_retry");
        let markers: Vec<_> = findings.iter().map(|finding| CiFailureFinding {
            job: finding.job.clone(),
            step: finding.step.clone(),
            kind: finding.retry_identity_kind.clone(),
            recoverability: finding.recoverability.as_str().to_string(),
            evidence: finding.evidence.as_str().to_string(),
        }).collect();
        assert!(ci_failure_marker(&markers, &MarkerContext {
            target_repository: "fongap-labs/example".to_string(),
            workflow: ".github/workflows/central-ci-dispatch.yml".to_string(),
            source_sha: "a".repeat(40),
            repair_operation: "central_ci_retry".to_string(),
        }, &log, 0).starts_with("N:"));
    }
}

#[test]
fn missing_logs_never_authorize_retry() {
    let job = failed_job(Some(42), "Central CI", None, None);
    let findings = summarize_failures(&[job.clone()], &[(42,
        "2026-11-30T02:04:26Z ##[error]temporary network failure: ECONNRESET".to_string()
    )]);
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].kind, "transient_network");
    assert_eq!(findings[0].recoverability.as_str(), "safe_retry");
    assert_eq!(findings[0].evidence.as_str(), "job_log");
    let unknown = summarize_failures(&[job], &[(42, String::new())]);
    assert_eq!(unknown[0].recoverability.as_str(), "unknown");
    let fallback = classify_failure("Linux CI", "Install dependencies", "");
    assert_eq!(fallback.kind, "dependency");
    assert_eq!(fallback.recoverability.as_str(), "unknown");
    assert_eq!(classify_failure("New job", "Unrecognized phase", "").kind, "unknown");
    let mut skipped = failed_job(None, "Skipped", None, None);
    skipped.conclusion = Some("skipped".to_string());
    assert!(summarize_failures(&[skipped], &[]).is_empty());
}

#[test]
fn summary_redacts_raw_logs_and_escapes_labels() {
    let findings = summarize_failures(
        &[failed_job(Some(42), "Inspect secret", Some("Inspect credentials"), None)],
        &[(42, "Missing required ai-gateway-ops configuration: TOKEN_VALUE_SHOULD_NOT_APPEAR".to_string())],
    );
    let summary = markdown_failure_summary(&findings, "fongap-labs/action-worker", "123");
    assert!(summary.contains("credential_missing"));
    assert!(summary.contains("do_not_retry"));
    assert!(!summary.contains("TOKEN_VALUE_SHOULD_NOT_APPEAR"));
    let summary = markdown_failure_summary(
        &[classify_failure("job | secret", "Unsafe\nstep", "")],
        "fongap-labs/action-worker", "123",
    );
    assert!(summary.contains("actions/runs/123"));
    assert!(!summary.contains("Unsafe\nstep"));
    assert!(summary.contains("cannot override the merge gate"));
    assert!(summary.contains("job secret"));
}

#[test]
fn summary_links_only_trusted_job_urls() {
    let findings = summarize_failures(&[
        failed_job(None, "Static analysis", Some("Lint with Biome"),
            Some("https://github.com/fongap-labs/action-worker/actions/runs/123/job/456")),
        failed_job(None, "Security checks", Some("Validate security gate"),
            Some("https://evil.example.org/inject")),
    ], &[]);
    let summary = markdown_failure_summary(&findings, "fongap-labs/action-worker", "123");
    assert!(summary.contains("[Static analysis](https://github.com/fongap-labs/action-worker/actions/runs/123/job/456)"));
    assert!(!summary.contains("evil.example.org"));
}

#[test]
fn exact_governance_and_evidence_failures_remain_non_retryable() {
    for (detail, kind) in [
        ("2027-01-02T05:40:02.9919259Z ##[error]Change title type must be one of: feat, fix, chore.", "governance_conflict"),
        ("SOURCE_FILE_CAPACITY \"large.bin\": 1048577 > 1048576 bytes.", "governance_conflict"),
        ("SOURCE_TREE_CAPACITY: 15728641 > 15728640 bytes.", "governance_conflict"),
        ("##[error]Missing CI Evidence: report.json", "evidence_missing"),
        ("Private branch CI evidence is missing, stale or incomplete.", "evidence_missing"),
        ("Repair CI Evidence is missing, skipped, untrusted or failed.", "evidence_missing"),
        ("SOURCE_CAPACITY_READ_ERROR: cannot verify the exact committed Git tree.", "evidence_missing"),
    ] {
        let job = failed_job(Some(42), "Change governance", Some("Run"), None);
        let log = format!("{detail}\n##[error]Process completed with exit code 1.");
        let findings = summarize_failures(&[job.clone()], &[(42, log)]);
        assert_eq!(findings[0].kind, kind, "{detail}");
        assert_eq!(findings[0].recoverability.as_str(), "do_not_retry");
        assert_eq!(findings[0].retry_identity_kind, "unknown");
        let mixed_log = format!("{detail}\nError: ECONNRESET");
        let mixed = summarize_failures(&[job], &[(42, mixed_log)]);
        assert_eq!(mixed[0].kind, kind);
        assert_eq!(mixed[0].recoverability.as_str(), "do_not_retry");
        assert_eq!(mixed[0].retry_identity_kind, "transient_network");
    }
    let security = classify_failure("Security", "Run", "attestation verification failed\nMissing CI Evidence: report.json");
    assert_eq!(security.kind, "security_gate");
    assert_eq!(security.recoverability.as_str(), "do_not_retry");
    let echo = classify_failure("Run", "Run", "echo '##[error]Missing CI Evidence: report.json'");
    assert_eq!(echo.kind, "unknown");
}

#[test]
fn real_gradle_rate_limit_does_not_match_npm_dependency_token() {
    use aw_engine::failure::{ci_failure_marker, CiFailureFinding, MarkerContext};
    let job = failed_job(Some(42), "Android/TGZ/Worker/OCI", Some("Build"), None);
    let log = concat!(
        "2027-01-02T05:01:26.0848702Z                > Received status code 429 from server: Too Many Requests\n",
        "2027-01-02T05:01:26.1235928Z \tat org.gradle.api.internal.artifacts.configurations.DefaultArtifactCollection.ensureResolved(DefaultArtifactCollection.java:123)\n",
        "2027-01-02T05:01:26.1387603Z ##[error]Process completed with exit code 75."
    );
    let findings = summarize_failures(&[job.clone()], &[(42, log.to_string())]);
    let actual = &findings[0];
    assert_eq!(actual.kind, "api_rate_limit");
    assert_eq!(actual.recoverability.as_str(), "safe_retry");
    assert_eq!(actual.evidence.as_str(), "job_log");
    // The prior matcher interpreted the stack frame as ERESOLVE. Keep its
    // exact signed identity so an old non-retryable attempt still counts.
    assert_eq!(actual.retry_identity_kind, "dependency");
    let context = MarkerContext {
        target_repository: "fongap-labs/example".to_string(),
        workflow: ".github/workflows/central-ci-dispatch.yml".to_string(),
        source_sha: "a".repeat(40),
        repair_operation: "central_ci_retry".to_string(),
    };
    let finding = CiFailureFinding {
        job: actual.job.clone(),
        step: actual.step.clone(),
        kind: actual.retry_identity_kind.clone(),
        recoverability: actual.recoverability.as_str().to_string(),
        evidence: actual.evidence.as_str().to_string(),
    };
    let previous = CiFailureFinding { recoverability: "do_not_retry".to_string(), ..finding.clone() };
    let old = ci_failure_marker(&[previous], &context, log, 0);
    let new = ci_failure_marker(&[finding], &context, log, 0);
    assert!(old.starts_with("N:"));
    assert!(new.starts_with("R0:"));
    assert_eq!(old.split_once(':').unwrap().1, new.split_once(':').unwrap().1);
    for permanent in [
        "npm ERR! ERESOLVE unable to resolve dependency tree",
        "AssertionError: expected 2 to equal 3",
        "##[error]Secret scanning security gate failed",
    ] {
        let mixed = summarize_failures(&[job.clone()], &[(42, format!("{permanent}\n{log}"))]);
        assert_eq!(mixed[0].recoverability.as_str(), "do_not_retry");
    }
    let unknown = classify_failure("Run", "Run", "artifact count 429");
    assert_eq!(unknown.recoverability.as_str(), "unknown");
    let echo = classify_failure("Run", "Run", "echo 'Received status code 429 from server: Too Many Requests'");
    assert_eq!(echo.recoverability.as_str(), "unknown");
    let unresolved = classify_failure("Run", "Run", "at DefaultArtifactCollection.ensureResolved");
    assert_eq!(unresolved.kind, "unknown");
    assert_eq!(unresolved.recoverability.as_str(), "unknown");
}
