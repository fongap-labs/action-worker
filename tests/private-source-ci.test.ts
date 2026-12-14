import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Step = {
  name?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
};
type Job = {
  if?: string;
  needs?: string[];
  outputs?: Record<string, string>;
  strategy?: { matrix?: { shard?: string } };
  steps: Step[];
};
type Workflow = { jobs: Record<string, Job>; permissions: Record<string, string> };

test("source-owned CI runs only in the private caller with no central secret", async () => {
  const source = await readFile(".github/workflows/private-source-ci.yml", "utf8");
  const workflow = parse(source) as Workflow;
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.doesNotMatch(source, /secrets\.|secrets:|workflow_dispatch/);
  assert.match(source, /IS_PRIVATE.*github\.event\.repository\.private/);
  assert.match(source, /SOURCE.*github\.event\.pull_request\.head\.repo\.full_name/);
  assert.match(source, /EVENT_BASE|EVENT_HEAD/);
  assert.ok(source.includes('"$EVENT" == "pull_request_target"'));
  assert.doesNotMatch(source, /github\.sha/);
});

test("every Linux shard and Windows use trusted base controls and exact PR merge SHA", async () => {
  const workflow = parse(
    await readFile(".github/workflows/private-source-ci.yml", "utf8")
  ) as Workflow;
  const linux = workflow.jobs.linux;
  const windows = workflow.jobs.windows;
  assert.ok(linux);
  assert.ok(windows);
  assert.equal(
    linux.strategy?.matrix?.shard,
    "${{ fromJSON(needs.prepare.outputs.linux_shards) }}"
  );
  assert.match(windows.if ?? "", /has_windows == 'true'/);
  for (const id of ["linux", "windows"]) {
    const job = workflow.jobs[id];
    assert.ok(job, id);
    const steps = job.steps;
    const merge = steps.find((x) => x.name === "Checkout private PR merge snapshot");
    const controls = steps.find((x) => x.name === "Checkout trusted private CI controls");
    const pack = steps.find((x) => x.name === "Checkout pinned public test pack");
    assert.equal(merge?.with?.ref, "${{ needs.prepare.outputs.merge_sha }}");
    assert.equal(controls?.with?.ref, "${{ inputs.base_sha }}");
    assert.equal(pack?.with?.ref, "${{ inputs.action_worker_sha }}");
    for (const step of [merge, controls, pack]) {
      assert.equal(step?.with?.["persist-credentials"], false);
    }
    assert.ok(steps.some((step) => /trusted private (Linux|Windows) CI/.test(step.name ?? "")));
    assert.match(JSON.stringify(steps), /CENTRAL_CI_BASE_SHA/);
    assert.match(JSON.stringify(steps), /CENTRAL_CI_HEAD_SHA/);
  }
});

test("private CI plan is not a forged public control-plane verdict", async () => {
  const [source, plan] = await Promise.all([
    readFile(".github/workflows/private-source-ci.yml", "utf8"),
    readFile("scripts/private-ci-plan.ts", "utf8"),
  ]);
  assert.match(source, /node aw\/scripts\/private-ci-plan\.ts/);
  assert.match(plan, /resolveLinuxShards/);
  assert.match(plan, /declaresWindows !== hasWindowsScript/);
  assert.doesNotMatch(source, /CI Evidence|write-commit-status|continue-on-error/);
});

test("private caller pins PR merge parents and executes mandatory private security", async () => {
  const source = await readFile(".github/workflows/private-source-ci.yml", "utf8");
  const workflow = parse(source) as Workflow;
  const prep = workflow.jobs.prepare;
  const security = workflow.jobs.security;
  assert.ok(prep?.steps.some((step) => step.name === "Pin and verify PR merge parents"));
  assert.match(source, /refs\/pull\/\$\{\{ github\.event\.pull_request\.number \}\}\/merge/);
  assert.match(source, /actual_base.*BASE_SHA/);
  assert.match(source, /actual_head.*HEAD_SHA/);
  assert.ok(security);
  assert.ok(
    security.steps.some((step) => step.name === "Validate source security and dependency locks")
  );
  const securityInvocation = JSON.stringify(security.steps);
  assert.match(securityInvocation, /rust-engine.*aw-engine/);
  assert.match(securityInvocation, /validate-security/);
  assert.match(JSON.stringify(security.steps), /dependency-lock-integrity\.ts/);
  assert.doesNotMatch(source, /persist-credentials: true|secrets\./);
  const pinned = security.steps.find(
    (step) => step.name === "Checkout pinned public security tools"
  );
  const policy = security.steps.find(
    (step) => step.name === "Checkout protected current security policy"
  );
  assert.equal(pinned?.with?.ref, "${{ inputs.action_worker_sha }}");
  assert.equal(pinned?.with?.["persist-credentials"], false);
  assert.equal(policy?.with?.repository, "fongap-labs/action-worker");
  assert.equal(policy?.with?.ref, "${{ inputs.action_worker_sha }}");
  assert.equal(policy?.with?.["persist-credentials"], false);
  const verification = security.steps.find(
    (step) => step.name === "Verify immutable security inputs"
  );
  const gate = security.steps.find(
    (step) => step.name === "Validate source security and dependency locks"
  );
  assert.match(JSON.stringify(verification), /Trusted security policy commit:/);
  assert.ok(JSON.stringify(gate).includes("GITHUB_WORKSPACE/policy/policies/security.json"));
  assert.ok(!JSON.stringify(gate).includes("GITHUB_WORKSPACE/aw/policies/security.json"));
});

test("private source changes are screened before security and platform suites", async () => {
  const workflow = parse(
    await readFile(".github/workflows/private-source-ci.yml", "utf8")
  ) as Workflow;
  const prepare = workflow.jobs.prepare;
  const linux = workflow.jobs.linux;
  const security = workflow.jobs.security;
  const windows = workflow.jobs.windows;
  assert.ok(prepare);
  assert.ok(linux);
  assert.ok(security);
  assert.ok(windows);
  assert.equal(
    prepare.outputs?.full_ci_required,
    "${{ steps.change_tier.outputs.full_ci_required }}"
  );
  assert.equal(prepare.outputs?.run_linux, "${{ steps.change_tier.outputs.run_linux }}");
  assert.equal(prepare.outputs?.run_windows, "${{ steps.change_tier.outputs.run_windows }}");
  const steps = prepare.steps;
  const plan = steps.find((step) => step.name === "Resolve change-based CI tier");
  const install = steps.find((step) => step.name === "Install central fast-screen parser");
  const screen = steps.find((step) => step.name === "Fast source syntax screen");
  assert.ok(plan?.run?.includes("aw-engine\" central-ci-plan"));
  assert.ok(install?.run?.includes("npm ci --ignore-scripts"));
  assert.ok(screen?.run?.includes("aw/scripts/fast-screen-target.ts"));
  assert.ok(JSON.stringify(plan?.env).includes("AW_SHARED_CHANGE_SET_OUTPUT"));
  assert.ok(JSON.stringify(screen?.env).includes("AW_SHARED_CHANGE_SET"));
  assert.ok(steps.indexOf(plan!) < steps.indexOf(install!));
  assert.ok(steps.indexOf(install!) < steps.indexOf(screen!));
  assert.ok(linux.needs?.includes("security"));
  assert.ok(windows.needs?.includes("security"));
  assert.match(linux.if ?? "", /run_linux == 'true'/);
  assert.match(linux.if ?? "", /is_docs_only == 'true'/);
  assert.match(windows.if ?? "", /run_windows == 'true'/);
  assert.ok(security.needs?.includes("prepare"));
});

test("private final gate distinguishes full, fast and documentation-baseline runs", async () => {
  const workflow = parse(
    await readFile(".github/workflows/private-source-ci.yml", "utf8")
  ) as Workflow;
  const finalizer = workflow.jobs.finalize;
  assert.ok(finalizer);
  assert.equal(finalizer.if, "always()");
  for (const dependency of ["prepare", "linux", "security", "windows"]) {
    assert.ok(finalizer.needs?.includes(dependency), dependency);
  }
  const aggregate = finalizer.steps.find((step) => step.name === "Aggregate private CI result");
  assert.match(JSON.stringify(aggregate), /FULL_CI_REQUIRED/);
  assert.match(JSON.stringify(aggregate), /IS_DOCS_ONLY/);
  assert.match(JSON.stringify(aggregate), /HAS_WINDOWS/);
  assert.ok(aggregate?.run?.includes("true)"));
  assert.ok(aggregate?.run?.includes("false)"));
  assert.ok(aggregate?.run?.includes('"skipped"'));
  assert.ok(aggregate?.run?.includes('"success"'));
});

test("pinned private caller transports its actual target branch and matches the approved workflow hash", async () => {
  const { createHash } = await import("node:crypto");
  const caller = await readFile("templates/bridge/private-source-ci.yml", "utf8");
  const parsed = parse(caller) as Record<string, unknown>;
  const policy = JSON.parse(await readFile("policies/security.json", "utf8")) as {
    approved_workflows: { path: string; sha256: string }[];
  };
  const hash = createHash("sha256").update(caller.replace(/\r\n/g, "\n")).digest("hex");
  assert.ok(
    policy.approved_workflows.some(
      (item) => item.path === ".github/workflows/private-source-ci.yml" && item.sha256 === hash
    )
  );
  assert.match(caller, /pull_request_target/);
  assert.match(caller, /base_branch: \$\{\{ github\.event\.pull_request\.base\.ref \}\}/);
  assert.match(caller, /permissions:\n\s+contents: read/);
  assert.match(String(parsed["run-name"]), /github\.event\.pull_request\.base\.ref/);
  assert.doesNotMatch(
    caller,
    /github\.event\.pull_request\.title|github\.event\.inputs|workflow_dispatch/
  );
  const approvedCodeSha = "ed81d15325c5b8bce2a8faed04c54a928e04eb22";
  assert.ok(caller.includes(`private-source-ci.yml@${approvedCodeSha}`));
  assert.ok(caller.includes(`action_worker_sha: ${approvedCodeSha}`));
  assert.match(caller, /private-source-ci\.yml@[0-9a-f]{40}/);
  assert.doesNotMatch(caller, /secrets:|secrets\.|workflow_dispatch|pull_request:|write-all/);
});
