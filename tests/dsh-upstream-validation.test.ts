import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  evaluateDshValidationReport,
  parseDshValidationPolicy,
  readDshValidationPolicy,
  type DshValidationTier,
  type TrustedDshValidationContext,
} from "../scripts/dsh-upstream-validation.ts";

const policy = readDshValidationPolicy();
const head = "a".repeat(40);
const base = "b".repeat(40);
const candidate = "c".repeat(40);
const stable = "d".repeat(40);
const digest = `sha256:${"e".repeat(64)}`;
const workflowRef = "fongap-labs/delta/.github/workflows/dsh-upstream-validation.yml@refs/heads/custom";
const verifier = "f".repeat(40);

const context: TrustedDshValidationContext = {
  run_id: "1001",
  run_attempt: 1,
  pr_number: 45,
  head_sha: head,
  base_sha: base,
  expected_candidate_sha: candidate,
  expected_candidate_lock_digest: digest,
  expected_baseline_commit_sha: stable,
  expected_baseline_lock_digest: digest,
  trusted_workflow_ref: workflowRef,
  trusted_verifier_sha: verifier,
  expected_policy_digest: digest,
  expected_test_digest: digest,
  expected_environment_digest: digest,
  required_tier: "L1",
};

function layerFor(id: string): DshValidationTier {
  if (id.startsWith("security.") || id.startsWith("product.") || id.startsWith("performance.") || id.startsWith("data.")) return "L3";
  if (id.startsWith("runtime.")) return "L2";
  return "L1";
}

function passingReport(tier: DshValidationTier = "L1"): Record<string, unknown> {
  const required = policy.required_checks_by_tier[tier];
  return {
    schema_version: "1.0",
    overall_status: "PASS",
    tier,
    target: {
      repository: policy.target_repository,
      branch: policy.target_branch,
      pr_number: context.pr_number,
      head_sha: head,
      base_sha: base,
      tested_sha: head,
    },
    upstream: {
      repository: policy.upstream_repository,
      version: null,
      tag: "dsh-v0.3.0-rc.4",
      commit_sha: candidate,
    },
    baseline: {
      version: "0.2.3-alpha.2",
      commit_sha: stable,
      lock_digest: digest,
      cache_key: null,
      cached: false,
    },
    candidate: {
      version: null,
      tag: "dsh-v0.3.0-rc.4",
      commit_sha: candidate,
      digest,
      lock_digest: digest,
    },
    execution: {
      mode: "ci",
      run_id: "1001",
      run_attempt: 1,
      workflow_ref: workflowRef,
      verifier_sha: verifier,
      policy_digest: digest,
      test_digest: digest,
      environment_digest: digest,
    },
    checks: required.map((id) => ({
      id,
      layer: layerFor(id),
      platform: policy.required_platform_by_check[id] ?? null,
      required: false,
      status: "PASS",
      error_code: null,
      reason: null,
    })),
    blocking_reasons: [],
    resource_usage: { os_matrix: ["linux-x64", "windows-x64"], duration_seconds: 12, runner_minutes: null },
    artifacts: [],
    generated_at: "2026-12-23T01:02:03.000Z",
  };
}

test("central policy is valid and required checks grow by tier", () => {
  const source = JSON.parse(readFileSync("policies/dsh-upstream-validation.json", "utf8")) as Record<string, unknown>;
  const parsed = parseDshValidationPolicy(source);
  assert.deepEqual(parsed.required_checks_by_tier.L1, policy.required_checks_by_tier.L1);
  assert.deepEqual(policy.candidate_channels, ["stable", "rc"]);
  assert.deepEqual(policy.automatic_upgrade_channels, ["stable", "rc"]);
  assert.throws(() => parseDshValidationPolicy({ ...source, candidate_channels: ["stable", "rc", "beta"] }),
    /release channel policy is invalid/u);
  assert.ok(policy.required_checks_by_tier.L2.includes("runtime.start.windows"));
  assert.ok(policy.required_checks_by_tier.L3.includes("performance.regression.linux"));
  assert.throws(
    () => parseDshValidationPolicy({ ...source, required_checks_by_tier: { L1: ["candidate.identity"], L2: [], L3: [] } }),
    /invalid L2 checks/u
  );
});

test("PASS is derived from central checks even when the report clears its required flags", () => {
  const report = passingReport();
  const evaluation = evaluateDshValidationReport(report, context, policy);
  assert.equal(evaluation.decision, "PASS");
  assert.deepEqual(evaluation.required_check_ids, policy.required_checks_by_tier.L1);
});

test("a self-reported PASS cannot cover a missing centrally required check", () => {
  const report = passingReport();
  (report.checks as Array<Record<string, unknown>>).pop();
  const evaluation = evaluateDshValidationReport(report, context, policy);
  assert.equal(evaluation.decision, "BLOCKED");
  assert.ok(evaluation.reasons.some((reason) => reason.startsWith("REQUIRED_CHECK_MISSING:")));
});

test("duplicate check IDs are rejected even when their objects differ", () => {
  const report = passingReport();
  const checks = report.checks as Array<Record<string, unknown>>;
  checks.push({ ...checks[0], reason: "duplicate identity" });
  const evaluation = evaluateDshValidationReport(report, context, policy);
  assert.equal(evaluation.decision, "BLOCKED");
  assert.ok(evaluation.reasons.some((reason) => reason.startsWith("DUPLICATE_CHECK_IDS:")));
});

test("report and execution identities must match the trusted PR snapshot", () => {
  const staleHead = passingReport();
  (staleHead.target as Record<string, unknown>).tested_sha = base;
  assert.equal(evaluateDshValidationReport(staleHead, context, policy).decision, "BLOCKED");

  const untrustedWorkflow = passingReport();
  (untrustedWorkflow.execution as Record<string, unknown>).verifier_sha = head;
  assert.equal(evaluateDshValidationReport(untrustedWorkflow, context, policy).decision, "BLOCKED");

  const badCandidate = passingReport();
  (badCandidate.candidate as Record<string, unknown>).commit_sha = stable;
  assert.equal(evaluateDshValidationReport(badCandidate, context, policy).decision, "BLOCKED");

  const badCandidateLock = passingReport();
  (badCandidateLock.candidate as Record<string, unknown>).lock_digest = `sha256:${"9".repeat(64)}`;
  const lockEvaluation = evaluateDshValidationReport(badCandidateLock, context, policy);
  assert.equal(lockEvaluation.decision, "BLOCKED");
  assert.ok(lockEvaluation.reasons.includes("CANDIDATE_IDENTITY_MISMATCH"));
});

test("central status follows required failures and review blocks", () => {
  const failed = passingReport();
  Object.assign((failed.checks as Array<Record<string, unknown>>)[0]!, {
    status: "FAIL",
    error_code: "CHECK_FAILED",
    reason: "Required candidate check failed.",
  });
  assert.equal(evaluateDshValidationReport(failed, context, policy).decision, "FAIL");

  const review = passingReport();
  Object.assign((review.checks as Array<Record<string, unknown>>)[0]!, {
    status: "REVIEW_REQUIRED",
    error_code: "REVIEW_NEEDED",
    reason: "A human review is required.",
  });
  assert.equal(evaluateDshValidationReport(review, context, policy).decision, "REVIEW_REQUIRED");
});

test("platform-complete L2 evidence is required from central policy", () => {
  const report = passingReport("L2");
  const l2Context = { ...context, required_tier: "L2" as const };
  assert.equal(evaluateDshValidationReport(report, l2Context, policy).decision, "PASS");
  const checks = report.checks as Array<Record<string, unknown>>;
  const windows = checks.find((check) => check.id === "runtime.start.windows");
  assert.ok(windows);
  windows.platform = "linux-x64";
  const evaluation = evaluateDshValidationReport(report, l2Context, policy);
  assert.equal(evaluation.decision, "BLOCKED");
  assert.ok(evaluation.reasons.some((reason) => reason === "REQUIRED_PLATFORM_MISSING: runtime.start.windows@windows-x64"));
});

test("CI PASS requires candidate SHA-256 digests under the report schema", () => {
  const incomplete = passingReport();
  (incomplete.candidate as Record<string, unknown>).digest = null;
  const evaluation = evaluateDshValidationReport(incomplete, context, policy);
  assert.equal(evaluation.decision, "BLOCKED");
  assert.ok(evaluation.reasons[0]?.startsWith("REPORT_SCHEMA_INVALID:"));
});
