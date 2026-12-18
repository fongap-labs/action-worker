import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

function workflow(path: string) {
  return parse(readFileSync(path, "utf8")) as {
    jobs: Record<
      string,
      { if?: string; steps: Array<{ name?: string; if?: string; id?: string; run?: string }> }
    >;
  };
}

function step(
  steps: Array<{ name?: string; if?: string; id?: string; run?: string }>,
  name: string
) {
  const match = steps.find((item) => item.name === name);
  assert.ok(match, "Missing " + name);
  return match;
}

test("PR governance releases its runner while CI is signed pending, never approves a deferred gate", () => {
  const steps = workflow(".github/workflows/handle-pr-dispatch.yml").jobs.govern!.steps;
  const dispatch = steps.find((item) => item.id === "ci_dispatch");
  assert.ok(dispatch);
  assert.equal(dispatch.name, "Dispatch centralized CI");
  for (const name of [
    "Collect CI evidence",
    "Validate CI evidence",
    "Mark deterministic gate passed",
    "Mint final governance read token",
    "Resolve governance ownership",
  ]) {
    assert.match(step(steps, name).if ?? "", /steps\.ci_dispatch\.outputs\.deferred != 'true'/);
  }
  assert.match(step(steps, "Validate CI evidence").run ?? "", /validate-ci-evidence/);
  const merge = workflow(".github/workflows/handle-pr-dispatch.yml").jobs["auto-merge"];
  assert.ok(merge);
  assert.match(
    readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8"),
    /needs\.govern\.outputs\.approved == 'true'/
  );
});

test("long-running central PR CI takes over the signed lease and preserves required jobs", () => {
  const content = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  const steps = workflow(".github/workflows/central-ci-dispatch.yml").jobs.prepare!.steps;
  const lease = step(steps, "Attach PR CI lease to active Central CI run");
  assert.match(lease.if ?? "", /github\.event\.action == 'run-central-ci'/);
  assert.match(lease.run ?? "", /write-commit-status\.ts/);
  assert.match(lease.run ?? "", /\bci_evidence\b/);
  assert.match(lease.run ?? "", /write-commit-status\.ts/);
  assert.match(content, /name: Attach branch CI lease to active Central CI run/);
  for (const job of ["linux", "windows", "security", "finalize"])
    assert.ok(content.includes(`  ${job}:`));
  assert.match(content, /needs\.prepare\.outputs\.should_run != 'false'/);
});

test("CI success resumes PR governance only after signed source and completed run verification", () => {
  const steps = workflow(".github/workflows/ci-follow-up.yml").jobs["follow-up"]!.steps;
  const verified = step(steps, "Verify completed CI evidence and source revision");
  const resume = step(steps, "Resume PR governance after verified CI");
  assert.match(verified.run ?? "", /verify-ci-follow-up\.ts/);
  assert.match(resume.if ?? "", /steps\.verified\.outputs\.current == 'true'/);
  assert.match(resume.if ?? "", /pr_number > 0/);
  assert.match(resume.run ?? "", /run-pr-governance/);
  assert.match(resume.run ?? "", /--arg request_id "ci-done-\$CI_RUN_ID"/);
  assert.match(resume.run ?? "", /target_branch:\$target_branch/);
  assert.ok(steps.indexOf(verified) < steps.indexOf(resume));
});

test("CI failure and prepare failure reopen a red gate only after status publication", () => {
  const steps = workflow(".github/workflows/central-ci-dispatch.yml").jobs.finalize!.steps;
  const publish = step(steps, "Publish target status");
  const resume = step(steps, "Resume PR governance after failed CI");
  assert.match(publish.run ?? "", /echo "published=true"/);
  assert.match(publish.run ?? "", /central-ci-pr-scope/);
  assert.match(resume.if ?? "", /steps\.ci_publish\.outputs\.published == 'true'/);
  assert.match(resume.if ?? "", /steps\.ci_publish\.outcome == 'failure'/);
  assert.match(resume.run ?? "", /run-pr-governance/);
  assert.match(resume.run ?? "", /central-ci-pr-scope/);
  assert.match(resume.run ?? "", /target_branch:\$target_branch/);
  assert.ok(steps.indexOf(publish) < steps.indexOf(resume));
  const failureSteps = workflow(".github/workflows/central-ci-dispatch.yml").jobs[
    "prepare-failure"
  ]!.steps;
  const failed = step(failureSteps, "Publish failed CI Evidence for the current head");
  const recover = step(failureSteps, "Resume PR governance after CI prepare failure");
  assert.match(failed.run ?? "", /echo "published=true"/);
  assert.match(failed.run ?? "", /central-ci-pr-scope/);
  assert.match(recover.if ?? "", /steps\.prepare_publish\.outputs\.published == 'true'/);
  assert.match(recover.run ?? "", /run-pr-governance/);
  assert.match(recover.run ?? "", /target_branch:\$target_branch/);
  assert.ok(failureSteps.indexOf(failed) < failureSteps.indexOf(recover));
});

test("only stable governance may refresh or approve the stable merge gate", () => {
  const content = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  const steps = workflow(".github/workflows/handle-pr-dispatch.yml").jobs.govern!.steps;
  // The governed default branch is the stable line; a beta-only branch never
  // refreshes or publishes the stable merge gate.
  assert.match(content, /target_is_default: \$\{\{ steps\.payload\.outputs\.target_is_default \}\}/);
  assert.match(
    step(steps, "Refresh behind branch before expensive CI").if ?? "",
    /target_is_default == 'true'/
  );
  const review = steps.filter((item) => item.name === "Publish PR review");
  assert.ok(review.length > 0);
  for (const item of review) assert.match(item.if ?? "", /target_is_default == 'true'/);
  assert.doesNotMatch(content, /target_role/);
  assert.equal(
    steps.some((item) => item.name === "Verify current dev governance scope"),
    false
  );
});

test("retired development merge and audit paths are absent", () => {
  const jobs = workflow(".github/workflows/handle-pr-dispatch.yml").jobs;
  assert.equal(jobs["dev-merge"], undefined);
  const steps = jobs.govern!.steps;
  assert.equal(
    steps.some((item) => item.name === "Verify dev merge admission without write access"),
    false
  );
  const content = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  assert.match(content, /target_is_default: \$\{\{ steps\.payload\.outputs\.target_is_default \}\}/);
  assert.doesNotMatch(content, /AW_DEV_GOVERNANCE_RECEIPT:/);
  assert.doesNotMatch(content, /dev-merge-(?:admission|execution)\.ts/);
  const intake = readFileSync(".github/workflows/intake.yml", "utf8");
  assert.doesNotMatch(intake, /audit-dev-writes\.ts/);
  assert.doesNotMatch(intake, /^  dev-(?:writes|merge-check|merge-audit):$/m);
});

test("retired development merge scripts and masked outputs stay absent", () => {
  const content = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  assert.doesNotMatch(content, /needs\.govern\.outputs\.dev_head|\bdev_head:/);
  assert.doesNotMatch(content, /dev-merge-execution\.ts|dev-merge-admission\.ts/);
  assert.doesNotMatch(content, /run: test "\$REQUESTED_HEAD" = "\$RESOLVED_HEAD"/);
});

test("automatic merge handles a skipped legacy ancestor without bypassing governance", () => {
  const jobs = workflow(".github/workflows/handle-pr-dispatch.yml").jobs;
  const merge = jobs["auto-merge"];
  assert.match(merge?.if ?? "", /!cancelled\(\)/);
  assert.match(merge?.if ?? "", /needs\.govern\.result == 'success'/);
  assert.equal(jobs["dev-merge"], undefined);
});
