import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Step = {
  name?: string;
  run?: string;
  with?: Record<string, string | boolean | number>;
};
type Job = {
  if?: string;
  needs?: string[];
  strategy?: { matrix?: { shard?: string } };
  steps: Step[];
};
type Workflow = {
  jobs: Record<string, Job>;
  permissions: Record<string, string>;
};

const path = ".github/workflows/private-ref-ci.yml";

test("private managed branch CI accepts only a protected, immutable private push", async () => {
  const source = await readFile(path, "utf8");
  const workflow = parse(source) as Workflow;
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.doesNotMatch(source, /secrets\.|write-commit-status|CI Evidence|continue-on-error/);
  assert.doesNotMatch(source, /pull_request_target|workflow_dispatch|repository_dispatch/);
  const prepare = workflow.jobs.prepare;
  assert.ok(prepare);
  const checkout = prepare.steps.find((s) => s.name === "Checkout protected private branch commit");
  assert.equal(checkout?.with?.["fetch-depth"], 2);
  const prWorkflow = parse(
    await readFile(".github/workflows/private-source-ci.yml", "utf8")
  ) as Workflow;
  const prCheckout = prWorkflow.jobs.prepare?.steps.find(
    (s) => s.name === "Checkout GitHub PR merge snapshot for exact parent verification"
  );
  assert.equal(prCheckout?.with?.["fetch-depth"], 2);
  for (const name of ["linux", "windows", "security"]) {
    const target = prWorkflow.jobs[name]?.steps.find((s) => s.with?.path === "target");
    assert.equal(target?.with?.["fetch-depth"], 0);
  }
  const serialized = source;
  for (const marker of [
    '"$EVENT" == "push"',
    '"$REF" == "refs/heads/$BRANCH_NAME"',
    '"$IS_PRIVATE" == "true"',
    '"$HEAD_SHA" == "$EVENT_SHA"',
    '"$HEAD_SHA" == "$EVENT_AFTER"',
    '"$BASE_SHA" == "$EVENT_BEFORE"',
    "git -C control show -s --format=%P HEAD",
  ]) {
    assert.ok(serialized.includes(marker), marker);
  }
  assert.match(serialized, /aw-engine" private-ci-plan/);
});

test("private managed branch Linux and Windows run pinned source code on caller runners", async () => {
  const workflow = parse(await readFile(path, "utf8")) as Workflow;
  const linux = workflow.jobs.linux;
  const windows = workflow.jobs.windows;
  assert.ok(linux);
  assert.ok(windows);
  assert.equal(
    linux.strategy?.matrix?.shard,
    "${{ fromJSON(needs.prepare.outputs.linux_shards) }}"
  );
  assert.match(windows.if ?? "", /has_windows == 'true'/);
  const linuxRun = linux.steps.find((s) => s.name === "Run private branch Linux CI")?.run ?? "";
  assert.match(linuxRun, /verify-private-docs --ref/);
  assert.match(linuxRun, /central-ci\.sh/);
  assert.match(JSON.stringify(linux.steps), /CENTRAL_CI_PR_NUMBER/);
  for (const name of ["linux", "windows"]) {
    const steps = workflow.jobs[name]?.steps ?? [];
    const checkout = steps.find((s) => s.name === "Checkout exact private branch commit");
    const pack = steps.find((s) => s.name === "Checkout pinned public test pack");
    assert.equal(checkout?.with?.ref, "${{ inputs.ref_sha }}");
    assert.equal(pack?.with?.ref, "${{ needs.prepare.outputs.central_sha }}");
    assert.equal(pack?.with?.repository, "${{ job.workflow_repository }}");
    assert.equal(checkout?.with?.["persist-credentials"], false);
    assert.equal(pack?.with?.["persist-credentials"], false);
    assert.match(JSON.stringify(steps), /\.github\/scripts\/central-ci\.(?:sh|ps1)/);
  }
});

test("private managed branch CI is a no-op on ungoverned branches", async () => {
  const workflow = parse(await readFile(path, "utf8")) as Workflow;
  const role = workflow.jobs.prepare?.steps.find((s) => s.name === "Validate governed branch");
  assert.ok(role?.run);
  assert.match(role.run, /ungoverned/);
  assert.match(role.run, /should_run=false/);
  for (const name of ["linux", "security", "windows"]) {
    assert.match(workflow.jobs[name]?.if ?? "", /should_run == 'true'/);
  }
});

test("private managed branch security and complete result remain fail-closed", async () => {
  const source = await readFile(path, "utf8");
  const workflow = parse(source) as Workflow;
  const security = workflow.jobs.security;
  const verify = workflow.jobs.verify;
  assert.ok(security);
  assert.ok(verify);
  assert.deepEqual(verify.needs, ["prepare", "linux", "security", "windows"]);
  assert.equal(verify.if, "always()");
  const securityInvocation = JSON.stringify(security.steps);
  assert.match(securityInvocation, /rust-engine.*aw-engine/);
  assert.match(securityInvocation, /validate-security/);
  assert.match(JSON.stringify(security.steps), /dependency-lock-integrity/);
  const tools = security.steps.find((s) => s.name === "Checkout pinned public security tools");
  assert.equal(tools?.with?.repository, "${{ job.workflow_repository }}");
  assert.equal(tools?.with?.ref, "${{ needs.prepare.outputs.central_sha }}");
  assert.equal(tools?.with?.["persist-credentials"], false);
  assert.match(securityInvocation, /aw\/policies\/security\.json/);
  assert.doesNotMatch(source, /cargo build|rust-toolchain@/);
  assert.equal(source.match(/uses: \.\/aw\/\.github\/actions\/fetch-engine/g)?.length, 3);
  const run = verify.steps.find((s) => s.name === "Require complete private branch execution")?.run;
  assert.ok(run);
  assert.match(run, /"\$PREPARE" == "success"/);
  assert.match(run, /"\$LINUX" == "success"/);
  assert.match(run, /"\$SECURITY" == "success"/);
  assert.match(run, /"\$WINDOWS" == "success"/);
  assert.match(run, /"\$WINDOWS" == "skipped"/);
});
