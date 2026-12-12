import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

type Job = {
  if?: string;
  needs?: string[];
  outputs?: Record<string, string>;
  steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
};

const workflow = readFileSync(".github/workflows/validate-ci.yml", "utf8");
const jobs = (parse(workflow) as { jobs: Record<string, Job> }).jobs;

test("trusted planning keeps naming and security mandatory in one fast job", () => {
  assert.equal(
    jobs["change-governance"]?.outputs?.full_ci_required,
    "${{ steps.execution_plan.outputs.full_ci_required }}"
  );
  const steps = jobs["change-governance"]?.steps ?? [];
  const plan = steps.find((step) => step.name === "Resolve trusted CI execution plan");
  assert.ok(plan?.run?.includes("central-ci-plan.ts"));
  assert.equal(
    plan?.env?.FORCE_FULL_VALIDATION,
    "${{ github.event_name != 'pull_request' || inputs.dev_merge_sha != '' }}"
  );
  assert.equal(jobs.security?.if, undefined);
  assert.equal(jobs.naming, undefined);
  const fastSteps = jobs.security?.steps ?? [];
  assert.ok(fastSteps.some((step) => step.name === "Validate naming rules"));
  assert.ok(fastSteps.some((step) => step.name === "Validate security gate"));
  const governanceSteps = jobs["change-governance"]?.steps ?? [];
  const changeSetIndex = governanceSteps.findIndex(
    (step) => step.name === "Prepare trusted change set"
  );
  const planIndex = governanceSteps.findIndex(
    (step) => step.name === "Resolve trusted CI execution plan"
  );
  assert.ok(changeSetIndex >= 0 && changeSetIndex < planIndex);
  for (const stepName of [
    "Resolve trusted CI execution plan",
    "Validate PR change record",
    "Validate engineering language",
  ]) {
    const step = governanceSteps.find((candidate) => candidate.name === stepName);
    assert.equal(
      step?.env?.AW_SHARED_CHANGE_SET,
      "${{ runner.temp }}/action-worker-trusted-change-set.json",
      stepName
    );
  }
});

test("only expensive controller validation jobs are conditional on the trusted plan", () => {
  const staticJob = jobs.static;
  assert.ok(staticJob?.needs?.includes("change-governance"));
  assert.ok(staticJob?.needs?.includes("security"));
  assert.equal(staticJob?.needs?.includes("naming"), false);
  assert.ok(staticJob?.if?.includes("full_ci_required == 'true'"));

  for (const name of ["contracts", "private-sandbox-integration", "downstream-compatibility"]) {
    const job = jobs[name];
    assert.ok(job?.if?.includes("full_ci_required == 'true'"), name);
    assert.ok(job?.if?.includes("needs.static.result == 'success'"), name);
  }
});

test("final merge gate accepts only full success or deliberate fast-tier skips", () => {
  const gate = jobs["validate-merge"];
  assert.equal(gate?.if, "always()");
  const aggregate = gate?.steps?.find((step) => step.name === "Aggregate merge gate");
  assert.equal(
    aggregate?.env?.FULL_CI_REQUIRED,
    "${{ needs.change-governance.outputs.full_ci_required }}"
  );
  assert.ok(aggregate?.run?.includes('case "$FULL_CI_REQUIRED" in'));
  assert.ok(aggregate?.run?.includes('true) heavy_expected="success"'));
  assert.ok(aggregate?.run?.includes('false) heavy_expected="skipped"'));
  assert.ok(aggregate?.run?.includes('"$STATIC_RESULT" != "$heavy_expected"'));
  assert.ok(aggregate?.run?.includes('"$FAST_GOVERNANCE_RESULT" != "success"'));
  assert.deepEqual(jobs["automatic-squash-merge"]?.needs, ["validate-merge"]);
});
