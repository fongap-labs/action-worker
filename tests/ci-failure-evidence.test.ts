import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import {
  buildFailureEvidence,
  classifyFailureEvidence,
  writeFailureEvidence,
} from "../scripts/ci-failure-evidence.ts";

const sha = "a".repeat(40);
const workerSha = "b".repeat(40);
const baseEnv: NodeJS.ProcessEnv = {
  CI_JOB_STATUS: "failure",
  GITHUB_REPOSITORY: "fongap-labs/example",
  GITHUB_SHA: sha,
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_JOB: "prepare",
  GITHUB_WORKFLOW_REF:
    "fongap-labs/example/.github/workflows/private-source-ci.yml@refs/heads/main",
  AW_SHA: workerSha,
  CI_FAILURE_STAGE: "prepare",
  CI_FAILED_STEP: "Validate managed PR target branch",
};

function write(overrides: NodeJS.ProcessEnv = {}): { dir: string; path?: string } {
  const dir = mkdtempSync(join(tmpdir(), "ci-failure-evidence-"));
  const path = writeFailureEvidence({ ...baseEnv, ...overrides }, join(dir, "evidence"));
  return { dir, path };
}

test("a successful job writes nothing and uploads nothing", () => {
  const { path, dir } = write({ CI_JOB_STATUS: "success" });
  assert.equal(path, undefined);
  assert.deepEqual(readdirSync(dir), []);
});

test("a failed job writes the strict evidence schema", () => {
  const { path } = write({ CI_FAILURE_EXIT_CODE: "1" });
  assert.ok(path);
  const value = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(Object.keys(value).sort(), [
    "action_worker_sha",
    "category",
    "commit_sha",
    "evidence_status",
    "exit_code",
    "failed_step",
    "job",
    "job_id",
    "pr_number",
    "repository",
    "result",
    "run_attempt",
    "run_id",
    "schema_version",
    "stage",
    "summary",
    "toolchain",
    "workflow",
  ]);
  assert.equal(value.repository, "fongap-labs/example");
  assert.equal(value.commit_sha, sha);
  assert.equal(value.action_worker_sha, workerSha);
  assert.equal(value.result, "failure");
  assert.equal(value.exit_code, 1);
  assert.equal(value.category, "configuration_error");
  assert.equal(value.evidence_status, "verified");
  assert.equal(value.job_id, null);
  assert.equal(value.pr_number, null);
  assert.deepEqual(value.toolchain, {});
});

test("compile and test failures get distinct categories", () => {
  assert.equal(classifyFailureEvidence("build", "cargo build"), "compile_failure");
  assert.equal(classifyFailureEvidence("linux", "Run unit tests"), "test_failure");
  assert.equal(classifyFailureEvidence("prepare", "Permission denied"), "permission_error");
  assert.equal(classifyFailureEvidence("security", "npm ci failed"), "dependency_error");
  assert.equal(classifyFailureEvidence("publish", "HTTP 503"), "external_service_error");
});

test("a runner initialization failure is marked as insufficient evidence", () => {
  const { path } = write({
    CI_FAILURE_STAGE: "runner",
    CI_FAILED_STEP: "",
    CI_FAILURE_EXIT_CODE: undefined,
  });
  assert.ok(path);
  const value = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(value.category, "runner_platform_error");
  assert.equal(value.exit_code, null);
  assert.equal(value.evidence_status, "insufficient");
});

test("missing native logs do not prevent structured evidence", () => {
  const { path } = write();
  assert.ok(path);
  const value = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(value.evidence_status, "step_name");
});

test("secret-like and injected values are rejected, never stored", () => {
  // Built at runtime so this test file itself carries no token-shaped literal.
  const fakeToken = ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
  for (const failedStep of [
    `echo ${fakeToken}`,
    "Authorization Bearer abc",
    "line\nrun: rm -rf /",
    "$(curl https://example.invalid)",
    "x".repeat(200),
  ]) {
    assert.throws(() => write({ CI_FAILED_STEP: failedStep }));
  }
  assert.throws(() => buildFailureEvidence({
    repository: "fongap-labs/example",
    commitSha: sha,
    runId: 1,
    runAttempt: 1,
    actionWorkerSha: workerSha,
    workflow: ".github/workflows/x.yml",
    job: "prepare",
    stage: "prepare",
    failedStep: "step",
    toolchain: { node: fakeToken },
  }));
});

test("private CI uploads evidence only on failure and never changes the result", () => {
  for (const name of ["private-source-ci.yml", "private-ref-ci.yml"]) {
    const workflow = parse(
      readFileSync(`.github/workflows/${name}`, "utf8")
    ) as {
      jobs: Record<string, { steps: Array<Record<string, unknown>> }>;
    };
    const prepare = workflow.jobs.prepare;
    assert.ok(prepare, name);
    const steps = prepare.steps;
    const checkout = steps.find((step) => step.name === "Checkout failure evidence tooling");
    const collect = steps.find((step) => step.name === "Collect CI failure evidence");
    const upload = steps.find((step) => step.name === "Upload CI failure evidence");
    assert.ok(checkout && collect && upload, name);
    assert.equal(checkout.if, "failure()", name);
    assert.equal(
      collect.if,
      "failure() && steps.evidence_checkout.outcome == 'success'",
      name
    );
    assert.equal(upload.if, "failure() && steps.failure_evidence.outcome == 'success'", name);
    // A failure-only step cannot change an already failed job, and the private CI
    // invariant forbids continue-on-error in these reusable workflows.
    assert.equal(collect["continue-on-error"], undefined, name);
    assert.equal(upload["continue-on-error"], undefined, name);
    assert.equal(
      upload.uses,
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      name
    );
    const withInput = upload.with as Record<string, unknown>;
    assert.equal(withInput["retention-days"], undefined, name);
    assert.match(String(withInput.path), /^\$\{\{ runner\.temp \}\}/, name);
    // The evidence step is the only new network step and it exists only for failures.
    const successful = steps.filter(
      (step) => String(step.name).startsWith("Upload CI failure") && step.if !== upload.if
    );
    assert.deepEqual(successful, [], name);
  }
});

test("invalid identities and unbounded numbers are rejected", () => {
  for (const overrides of [
    { GITHUB_REPOSITORY: "not a repo" },
    { GITHUB_SHA: "short" },
    { AW_SHA: "short" },
    { GITHUB_RUN_ID: "0" },
    { GITHUB_RUN_ATTEMPT: "-1" },
    { GITHUB_WORKFLOW_REF: "https://example.invalid/workflow.yml@main" },
    { CI_FAILURE_STAGE: "Prepare Job" },
  ]) {
    assert.throws(() => write(overrides), JSON.stringify(overrides));
  }
});
