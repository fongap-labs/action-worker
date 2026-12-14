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
