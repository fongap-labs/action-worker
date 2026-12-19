import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

type Job = {
  uses?: string;
  if?: string;
  needs?: string[];
  outputs?: Record<string, string>;
  steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
};

const workflow = readFileSync(".github/workflows/validate-ci.yml", "utf8");
const jobs = (parse(workflow) as { jobs: Record<string, Job> }).jobs;

test("trusted planning and security remain in the fast CI path", () => {
  assert.equal(
    jobs["change-governance"]?.outputs?.full_ci_required,
    "${{ steps.execution_plan.outputs.full_ci_required }}"
  );
  const steps = jobs["change-governance"]?.steps ?? [];
  const plan = steps.find((step) => step.name === "Resolve trusted CI execution plan");
  assert.ok(plan?.run?.includes('"$GITHUB_WORKSPACE/rust-engine/target/debug/aw-engine" central-ci-plan'));
  assert.ok(plan?.env?.FORCE_FULL_VALIDATION);
  assert.ok(jobs.security?.if?.includes("github.event.repository.default_branch"));
  assert.equal(jobs.security?.if?.includes("inputs.dev_merge_sha"), false);
  const fastSteps = jobs.security?.steps ?? [];
  assert.ok(fastSteps.some((step) => step.name === "Validate security gate"));
});

test("only expensive controller validation jobs are conditional on the trusted plan", () => {
  const staticJob = jobs.static;
  assert.ok(staticJob?.needs?.includes("change-governance"));
  assert.ok(staticJob?.needs?.includes("security"));
  assert.ok(staticJob?.if?.includes("full_ci_required == 'true'"));

  for (const name of ["contracts", "private-sandbox-integration", "downstream-compatibility"]) {
    const job = jobs[name];
    assert.ok(job?.if?.includes("full_ci_required == 'true'"), name);
    assert.ok(job?.if?.includes("needs.static.result == 'success'"), name);
  }
});

test("downstream compatibility is scoped to contract-affecting changes", () => {
  assert.equal(
    jobs["change-governance"]?.outputs?.downstream_required,
    "${{ steps.downstream_scope.outputs.required }}"
  );
  assert.ok(
    jobs["downstream-compatibility"]?.if?.includes(
      "needs.change-governance.outputs.downstream_required == 'true'"
    )
  );
  const aggregate = jobs["validate-merge"]?.steps?.find(
    (step) => step.name === "Aggregate merge gate"
  );
  assert.equal(
    aggregate?.env?.DOWNSTREAM_REQUIRED,
    "${{ needs.change-governance.outputs.downstream_required }}"
  );
  assert.ok(aggregate?.run?.includes('downstream_expected="skipped"'));
});

test("final merge gate accepts only full success or deliberate fast-tier skips", () => {
  const gate = jobs["validate-merge"];
  assert.ok(gate?.if?.includes("always()"));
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
  assert.deepEqual(jobs["automatic-squash-merge"]?.needs, ["change-governance", "validate-merge"]);
});

test("native packaging runs only through the scope-bound merge dependency", () => {
  const packaging = parse(readFileSync(".github/workflows/packaging-native-integration.yml", "utf8"));
  assert.deepEqual(Object.keys(packaging.on), ["workflow_call"]);
  assert.equal(jobs["native-packaging"]?.uses, "./.github/workflows/packaging-native-integration.yml");
  assert.equal(jobs["native-packaging"]?.if, "needs.change-governance.outputs.packaging_required == 'true'");
  assert.ok(jobs["validate-merge"]?.needs?.includes("native-packaging"));
  const aggregate = jobs["validate-merge"]?.steps?.find((step) => step.name === "Aggregate merge gate");
  assert.equal(aggregate?.env?.PACKAGING_RESULT, "${{ needs.native-packaging.result }}");
  assert.equal(aggregate?.env?.PACKAGING_REQUIRED, "${{ needs.change-governance.outputs.packaging_required }}");
});

test("the merge gate rejects failed, cancelled, missing or inappropriately skipped packaging", {
  skip: spawnSync("bash", ["-c", "exit 0"]).status !== 0,
}, () => {
  const aggregate = jobs["validate-merge"]?.steps?.find((step) => step.name === "Aggregate merge gate");
  assert.ok(aggregate?.run);
  for (const [required, result, allowed] of [
    ["true", "success", true],
    ["true", "failure", false],
    ["true", "cancelled", false],
    ["true", "skipped", false],
    ["true", "", false],
    ["false", "skipped", true],
    ["", "skipped", false],
  ] as const) {
    const run: ReturnType<typeof spawnSync> = spawnSync("bash", ["-c", aggregate.run], {
      env: {
        ...process.env,
        EVENT: "push",
        FULL_CI_REQUIRED: "true",
        CHANGE_GOVERNANCE_RESULT: "success",
        FAST_GOVERNANCE_RESULT: "success",
        STATIC_RESULT: "success",
        CONTRACT_RESULT: "success",
        PRIVATE_SANDBOX_RESULT: "success",
        DOWNSTREAM_REQUIRED: "false",
        DOWNSTREAM_RESULT: "skipped",
        PACKAGING_REQUIRED: required,
        PACKAGING_RESULT: result,
      },
    });
    assert.equal(run.status, allowed ? 0 : 1, `required=${required} result=${result}`);
  }
});
