import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { armNativeAutoMerge } from "../scripts/auto-merge-pr.ts";
import {
  admitOperation,
  assertControlTransition,
  assertFreshDeployCheckpoint,
  type OperationControlPolicy,
  type OperationControlState,
  type OperationIdentity,
  operationControlVariable,
  operationControlVariablePath,
  operationFence,
  parseOperationControlPolicy,
  parseOperationControlState,
  recheckOperation,
} from "../scripts/global-operation-control.ts";
import { buildScopedDeployEnvironment } from "../scripts/run-scoped-deploy.ts";

const active: OperationControlPolicy = { schema_version: 1, enforcement: "enforced" };
const staged: OperationControlPolicy = { schema_version: 1, enforcement: "staged" };
const identity: OperationIdentity = { operation: "merge", run_id: "100", run_attempt: "1" };
const running: OperationControlState = {
  schema_version: 1,
  generation: 4,
  mode: "running",
  decision_ref: "approved/example-4",
};
const variable = (state: unknown = running, updated_at = "2026-12-27T03:00:00Z") => ({
  name: operationControlVariable,
  value: JSON.stringify(state),
  updated_at,
});
function live(initial: unknown = variable()) {
  let response = initial;
  let calls = 0;
  return {
    set(next: unknown) { response = next; },
    calls: () => calls,
    reader: {
      async get(path: string): Promise<unknown> {
        assert.equal(path, operationControlVariablePath);
        calls += 1;
        if (response instanceof Error) throw response;
        return response;
      },
    },
  };
}

test("versioned policy is deliberately staged and no runtime secret or network is needed", async () => {
  assert.deepEqual(
    parseOperationControlPolicy(JSON.parse(readFileSync("policies/global-operation-control.json", "utf8"))),
    staged
  );
  const source = live(new Error("read is not permitted"));
  const receipt = await admitOperation(staged, identity, source.reader);
  assert.equal(receipt, "staged");
  await recheckOperation(staged, identity, receipt, source.reader);
  assert.equal(source.calls(), 0);
  // A workflow receipt from the staged migration cannot unlock enforced state.
  await assert.rejects(() => recheckOperation(active, identity, receipt, source.reader), /receipt/);
  assert.equal(source.calls(), 0);
});

test("running state issues a same-run, same-attempt, operation-bound receipt", async () => {
  const source = live();
  const receipt = await admitOperation(active, identity, source.reader);
  assert.notEqual(receipt, "staged");
  await recheckOperation(active, identity, receipt, source.reader);
  assert.equal(source.calls(), 2);
  for (const invalid of [
    { ...identity, operation: "deploy" as const },
    { ...identity, run_attempt: "2" },
    { ...identity, run_id: "101" },
  ]) {
    await assert.rejects(() => recheckOperation(active, invalid, receipt, source.reader), /receipt/);
  }
  assert.equal(source.calls(), 2);
});

test("draining and stopped prohibit new admission and effects of an admitted run", async () => {
  for (const mode of ["draining", "stopped"] as const) {
    const source = live();
    const receipt = await admitOperation(active, identity, source.reader);
    const before = operationFence(active, identity, receipt, source.reader);
    source.set(variable({ ...running, generation: 5, mode }));
    await assert.rejects(() => admitOperation(active, identity, source.reader), new RegExp(mode));
    let effects = 0;
    await assert.rejects(async () => {
      await before();
      effects += 1;
    }, new RegExp(mode));
    assert.equal(effects, 0);
  }
});

test("parallel admitted work observes a stop or resume generation; no stale work is revived", async () => {
  const source = live();
  const other = { ...identity, run_id: "101" };
  const [first, second] = await Promise.all([
    admitOperation(active, identity, source.reader),
    admitOperation(active, other, source.reader),
  ]);
  source.set(variable({ ...running, generation: 5, mode: "stopped" }));
  const stale = () => Promise.allSettled([
    recheckOperation(active, identity, first, source.reader),
    recheckOperation(active, other, second, source.reader),
  ]);
  assert.ok((await stale()).every((result) => result.status === "rejected"));
  source.set(variable({ ...running, generation: 6, decision_ref: "approved/resume" }));
  assert.ok((await stale()).every((result) => result.status === "rejected"));
  const fresh = await admitOperation(active, { ...identity, run_attempt: "2" }, source.reader);
  await recheckOperation(active, { ...identity, run_attempt: "2" }, fresh, source.reader);
});

test("same-generation changes, rollback and replayed admission are rejected", async () => {
  const source = live();
  const receipt = await admitOperation(active, identity, source.reader);
  for (const next of [
    variable({ ...running, decision_ref: "changed" }),
    variable(running, "2026-12-27T03:00:01Z"),
    variable({ ...running, generation: 3 }),
  ]) {
    source.set(next);
    await assert.rejects(() => recheckOperation(active, identity, receipt, source.reader), /changed/);
  }
  assert.throws(() => assertControlTransition(running, running), /advance/);
  assert.throws(() => assertControlTransition(running, { ...running, generation: 3 }), /advance/);
  assert.doesNotThrow(() => assertControlTransition(running, { ...running, generation: 5, mode: "draining" }));
});

test("authorization is checked every time rather than cached; failure is closed", async () => {
  const source = live();
  const receipt = await admitOperation(active, identity, source.reader);
  const beforeEffect = operationFence(active, identity, receipt, source.reader);
  await beforeEffect();
  source.set(new Error("API 403"));
  await assert.rejects(beforeEffect, /unavailable or invalid/);
  source.set(new Error("API 429"));
  await assert.rejects(beforeEffect, /unavailable or invalid/);
  source.set(new Error("network timeout"));
  await assert.rejects(beforeEffect, /unavailable or invalid/);
  assert.equal(source.calls(), 5);
});

test("absent, damaged or unexpected input never succeeds when enforced", async () => {
  for (const response of [
    null,
    {},
    { name: "different", value: JSON.stringify(running), updated_at: "2026-12-27T03:00:00Z" },
    { ...variable(), updated_at: "bad" },
    { ...variable(), value: "bad" },
    variable({ ...running, generation: 0 }),
    variable({ ...running, generation: 1.5 }),
    variable({ ...running, mode: "paused" }),
    variable({ ...running, decision_ref: "line\nbreak" }),
    variable({ ...running, additional: true }),
  ]) {
    const source = live(response);
    await assert.rejects(() => admitOperation(active, identity, source.reader), /unavailable or invalid/);
  }
  assert.throws(() => parseOperationControlPolicy({ schema_version: 1, enforcement: "wrong" }), /policy invalid/);
  assert.throws(() => parseOperationControlPolicy({ schema_version: 1 }), /policy invalid/);
  assert.throws(() => parseOperationControlState({ ...running, generation: Number.MAX_SAFE_INTEGER + 1 }), /state invalid/);
});

test("privilege fence denies real native merge transport before fallback handling", async () => {
  const source = live();
  const receipt = await admitOperation(active, identity, source.reader);
  source.set(variable({ ...running, generation: 5, mode: "stopped" }));
  let writes = 0;
  let fallbackReads = 0;
  await assert.rejects(
    () => armNativeAutoMerge(
      { node_id: "PR_1", merged: false, auto_merge: null },
      async () => { writes += 1; return "{}"; },
      "isolated-test-token",
      async () => { fallbackReads += 1; return {}; },
      operationFence(active, identity, receipt, source.reader)
    ),
    /stopped/
  );
  assert.equal(writes, 0);
  assert.equal(fallbackReads, 0);
});

test("all included event types are evaluated uniformly, and read-only paths need no privilege fence", async () => {
  // Scheduled work is normally forwarded as a repository_dispatch; no event
  // payload can claim a bypass. Here simulation covers both direct and forwarded events.
  for (const [_event, run] of Object.entries({ schedule: "201", repository_dispatch: "202", workflow_dispatch: "203" })) {
    const source = live(variable({ ...running, generation: 5, mode: "stopped" }));
    const id = { ...identity, run_id: run, operation: "deploy" as const };
    await assert.rejects(() => admitOperation(active, id, source.reader), /stopped/);
    assert.equal(source.calls(), 1);
  }
  const deploy = readFileSync(".github/workflows/deploy-source-script.yml", "utf8");
  assert.match(deploy, /name: Admit deployment under global operation control\s+if: "!\(github.event_name == 'workflow_dispatch' && inputs.validation_only\)"/);
  assert.match(deploy, /needs.prepare.outputs.validation_only == 'false'/);
});

test("runtime CLI staged mode writes receipt in a real local execution", () => {
  const tmp = join(process.cwd(), ".local-test-tmp");
  mkdirSync(tmp, { recursive: true });
  const output = join(mkdtempSync(join(tmp, "operation-control-")), "github-output");
  const execution = spawnSync(process.execPath, ["scripts/global-operation-control.ts", "admit", "deploy"], {
    env: { ...process.env, GITHUB_OUTPUT: output, AW_GLOBAL_CONTROL_READ_TOKEN: "" },
    encoding: "utf8",
  });
  assert.equal(execution.status, 0, execution.stderr);
  assert.equal(readFileSync(output, "utf8"), "receipt=staged\n");
  assert.match(execution.stdout, /STAGED_NOT_ENFORCED/);
  assert.doesNotMatch(execution.stdout, /\bPASS\b/);
});

test("deploy checkpoint verifies same run, attempt, and strict short freshness before product spawn", async () => {
  const source = live();
  const deployIdentity = { ...identity, operation: "deploy" as const };
  const receipt = await admitOperation(active, deployIdentity, source.reader);
  const issued = { schema_version: 1, checked_at_ms: 100000, receipt };
  assert.doesNotThrow(() => assertFreshDeployCheckpoint(deployIdentity, issued, 100100));
  assert.throws(() => assertFreshDeployCheckpoint(deployIdentity, issued, 130001), /stale/);
  assert.throws(() => assertFreshDeployCheckpoint(deployIdentity, issued, 99999), /stale/);
  assert.throws(() => assertFreshDeployCheckpoint({ ...deployIdentity, run_attempt: "2" }, issued, 100100), /receipt/);
  assert.throws(() => assertFreshDeployCheckpoint(deployIdentity, { ...issued, receipt: "staged" }, 100100), /receipt/);
});

test("deployment product child is never given global control credentials or receipt", () => {
  const scoped = buildScopedDeployEnvironment({
    PATH: "/bin",
    AW_GLOBAL_CONTROL_READ_TOKEN: "test-control",
    AW_GLOBAL_CONTROL_RECEIPT: "admission",
  }, { schema_version: 1, secrets: [] }, new Map());
  assert.equal(scoped.AW_GLOBAL_CONTROL_READ_TOKEN, undefined);
  assert.equal(scoped.AW_GLOBAL_CONTROL_RECEIPT, undefined);
});

type Step = { name: string; id?: string; run?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps: Step[]; outputs?: Record<string, string> }> };
function workflow(name: string): Workflow {
  return parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")) as Workflow;
}
function stepOrder(steps: Step[], first: string, second: string) {
  const a = steps.findIndex((step) => step.name === first);
  const b = steps.findIndex((step) => step.name === second);
  assert.ok(a >= 0 && b > a, `${first} before ${second}`);
}

test("actual merge and branch-refresh workflow paths preserve existing permission scope and invoke the fence", () => {
  const pr = workflow("handle-pr-dispatch");
  const govern = pr.jobs.govern!.steps;
  stepOrder(govern, "Admit branch refresh under global operation control", "Mint PR branch refresh token");
  const refresh = govern.find(step => step.name === "Refresh behind branch before expensive CI")!;
  assert.ok(refresh.run!.indexOf("global-operation-control.ts recheck branch-refresh") <
    refresh.run!.indexOf("gh api --method PUT"));
  assert.ok(refresh.env?.AW_GLOBAL_CONTROL_RECEIPT?.includes("steps.operation_refresh.outputs.receipt"));
  const merge = Object.values(pr.jobs).find(job => job.steps.some(step => step.name === "Automatically merge CI-green PR"))!.steps;
  stepOrder(merge, "Admit automatic merge under global operation control", "Mint automatic merge token");
  const execute = merge.find(step => step.name === "Automatically merge CI-green PR")!;
  assert.match(execute.env?.AW_GLOBAL_CONTROL_RECEIPT ?? "", /steps\.operation_merge\.outputs\.receipt/);
  const code = readFileSync("scripts/auto-merge-pr.ts", "utf8");
  assert.match(code, /runtimeOperationFence\("merge"\)/);
  assert.match(code, /await beforePrivilege\(\);\s+try \{\s+await squashManagedPull/);
  assert.match(code, /await beforePrivilege\(\);\s+await postGithubCommitStatus/);
  const queue = readFileSync("scripts/merge-queue-execution.ts", "utf8");
  assert.match(queue, /await beforePrivilege\(\);\s+const entry = await enqueueManagedPull/);
});

test("actual source deployment path transfers one receipt and checks immediately before execution", () => {
  const deploy = workflow("deploy-source-script");
  stepOrder(deploy.jobs.prepare!.steps, "Admit deployment under global operation control", "Install dependencies");
  assert.match(deploy.jobs.prepare!.outputs?.operation_control_receipt ?? "", /steps\.operation_deploy\.outputs\.receipt/);
  stepOrder(deploy.jobs.deploy!.steps, "Recheck global operation control after Environment approval", "Stage authorized deployment Secrets");
  const execute = deploy.jobs.deploy!.steps.find(step => step.name === "Execute source-owned deploy entrypoint")!;
  assert.equal(execute.env, undefined);
  const checkpoint = deploy.jobs.deploy!.steps.find(step => step.name === "Final live deployment authorization checkpoint")!;
  assert.match(checkpoint.env?.AW_GLOBAL_CONTROL_RECEIPT ?? "", /needs\.prepare\.outputs\.operation_control_receipt/);
  assert.match(checkpoint.run ?? "", /deploy-checkpoint deploy/);
  stepOrder(deploy.jobs.deploy!.steps, "Final live deployment authorization checkpoint", "Stage authorized deployment Secrets");
  const code = readFileSync("scripts/run-scoped-deploy.ts", "utf8");
  assert.match(code, /runtimeDeployCheckpoint\(\)/);
  assert.match(code, /verifyCheckpoint\(\);\s+const child = spawnSync/);
});
