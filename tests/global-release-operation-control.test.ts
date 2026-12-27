import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import {
  admitOperation,
  assertFreshOperationCheckpoint,
  type ControlledOperation,
  type OperationControlPolicy,
  type OperationIdentity,
  operationControlVariable,
  operationControlVariablePath,
  operationFence,
  recheckOperation,
  runtimeOperationFence,
} from "../scripts/global-operation-control.ts";
import { rollbackRelease } from "../scripts/publish-release.ts";
import { dispatchAndWaitForNpm } from "../scripts/release-npm-dispatch.ts";
import { configureNpmAuth, publishNpmTarball } from "../scripts/npm-publish.ts";
import { ensureDistTag } from "../scripts/republish-release-npm.ts";
import { reconcileDshMirror } from "../scripts/dsh-mirror-reconcile.ts";

const active: OperationControlPolicy = { schema_version: 1, enforcement: "enforced" };
const staged: OperationControlPolicy = { schema_version: 1, enforcement: "staged" };
const id = (operation: ControlledOperation): OperationIdentity => ({
  operation, run_id: "902", run_attempt: "1",
});
function authority() {
  let mode = "running";
  let generation = 1;
  let calls = 0;
  return {
    set(next: string) { mode = next; generation += 1; },
    calls: () => calls,
    reader: {
      async get(path: string): Promise<unknown> {
        assert.equal(path, operationControlVariablePath);
        calls += 1;
        return {
          name: operationControlVariable,
          value: JSON.stringify({ schema_version: 1, generation, mode, decision_ref: "approve/example" }),
          updated_at: "2026-12-27T05:00:00Z",
        };
      },
    },
  };
}
const ops: ControlledOperation[] = ["release", "release-dispatch", "npm-release", "engine-release", "mirror-dispatch"];

test("all second-stage operations retain staged/no-network and fail closed on stopped or stale generation", async () => {
  for (const operation of ops) {
    const source = authority();
    const identity = id(operation);
    assert.equal(await admitOperation(staged, identity, source.reader), "staged");
    await recheckOperation(staged, identity, "staged", source.reader);
    assert.equal(source.calls(), 0);
    const receipt = await admitOperation(active, identity, source.reader);
    await recheckOperation(active, identity, receipt, source.reader);
    source.set("draining");
    await assert.rejects(() => recheckOperation(active, identity, receipt, source.reader), /draining/);
    source.set("stopped");
    await assert.rejects(() => admitOperation(active, identity, source.reader), /stopped/);
    source.set("running");
    await assert.rejects(() => recheckOperation(active, identity, receipt, source.reader), /changed/);
  }
});

test("release producer receipt is not an npm, engine or mirror admission, even in same run", async () => {
  const source = authority();
  const receipt = await admitOperation(active, id("release-dispatch"), source.reader);
  for (const op of ["release", "npm-release", "engine-release", "mirror-dispatch"] as const) {
    await assert.rejects(() => recheckOperation(active, id(op), receipt, source.reader), /receipt/);
  }
});

test("actual release draft rollback transport respects stopped state and preserves ambiguous publication", async () => {
  const source = authority();
  const identity = id("release");
  const receipt = await admitOperation(active, identity, source.reader);
  const fence = operationFence(active, identity, receipt, source.reader);
  const writes: string[][] = [];
  const run = async (args: readonly string[]) => { writes.push([...args]); return ""; };
  await rollbackRelease("owner/repo", "v1.0.0", "123", true, true, "test-token", fence, run);
  assert.deepEqual(writes, []);
  source.set("stopped");
  await rollbackRelease("owner/repo", "v1.0.0", "123", true, false, "test-token", fence, run);
  assert.deepEqual(writes, []);
  source.set("running");
  await rollbackRelease("owner/repo", "v1.0.0", "123", true, false, "test-token", fence, run);
  assert.deepEqual(writes, []);
  const fresh = await admitOperation(active, identity, source.reader);
  await rollbackRelease("owner/repo", "v1.0.0", "123", true, false, "test-token",
    operationFence(active, identity, fresh, source.reader), run);
  assert.deepEqual(writes, [["api", "--method", "DELETE", "repos/owner/repo/releases/123"]]);
});

test("actual npm child dispatch helper refuses stale release receipt before sending any request", async () => {
  const source = authority();
  const identity = id("release");
  const receipt = await admitOperation(active, identity, source.reader);
  source.set("stopped");
  let dispatches = 0;
  await assert.rejects(() => dispatchAndWaitForNpm({
    releaseId: "123", releaseKey: "dsh-delta-code", version: "1.0.0", tag: "v1.0.0",
    assetName: "fongap-labs-dsh-delta-code.tgz", sha256: "a".repeat(64), token: "test",
    runId: "902", attempt: "1",
    beforePrivilege: operationFence(active, identity, receipt, source.reader),
    dispatch: async () => { dispatches += 1; throw new Error("isolated unexpected dispatch"); },
  }), /stopped/);
  assert.equal(dispatches, 0);
});

test("actual npm publish helper checks state after authentication preparation but before package write", async () => {
  const root = join(process.cwd(), ".local-test-tmp");
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, "global-npm-"));
  const source = authority();
  const identity = id("npm-release");
  const receipt = await admitOperation(active, identity, source.reader);
  const fence = operationFence(active, identity, receipt, source.reader);
  let writes = 0;
  const run = async () => { writes += 1; return Buffer.from(""); };
  source.set("draining");
  await assert.rejects(
    () => publishNpmTarball(join(work, "fixture.tgz"), work, "test", "1.0.0", fence, run),
    /draining/
  );
  assert.equal(writes, 0);
  source.set("running");
  const fresh = await admitOperation(active, identity, source.reader);
  await publishNpmTarball(join(work, "fixture.tgz"), work, "test", "1.0.0",
    operationFence(active, identity, fresh, source.reader), run);
  assert.equal(writes, 1);
});

test("actual npm dist-tag helper preserves read-only idempotence and blocks a stale write", async () => {
  const source = authority();
  const identity = id("npm-release");
  const receipt = await admitOperation(active, identity, source.reader);
  source.set("stopped");
  const fence = operationFence(active, identity, receipt, source.reader);
  let writes = 0;
  const mutate = async () => { writes += 1; return Buffer.from(""); };
  await ensureDistTag("@fongap-labs/test", "1.0.0", process.cwd(), {}, fence,
    async () => '{"latest":"1.0.0"}', mutate);
  await assert.rejects(
    () => ensureDistTag("@fongap-labs/test", "1.0.0", process.cwd(), {}, fence,
      async () => '{"latest":"0.9.0"}', mutate),
    /stopped/
  );
  assert.equal(writes, 0);
});

test("trusted npm process strips control credential and receipt before building child environment", async () => {
  const token = process.env.AW_GLOBAL_CONTROL_READ_TOKEN;
  const receipt = process.env.AW_GLOBAL_CONTROL_RECEIPT;
  const root = join(process.cwd(), ".local-test-tmp");
  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, "global-npm-env-"));
  try {
    process.env.AW_GLOBAL_CONTROL_READ_TOKEN = "isolated-read-test";
    process.env.AW_GLOBAL_CONTROL_RECEIPT = "isolated-receipt";
    const fence = runtimeOperationFence("npm-release");
    await fence();
    const env = await configureNpmAuth(work, "npm-test");
    assert.equal(env.AW_GLOBAL_CONTROL_READ_TOKEN, undefined);
    assert.equal(env.AW_GLOBAL_CONTROL_RECEIPT, undefined);
  } finally {
    if (token === undefined) delete process.env.AW_GLOBAL_CONTROL_READ_TOKEN;
    else process.env.AW_GLOBAL_CONTROL_READ_TOKEN = token;
    if (receipt === undefined) delete process.env.AW_GLOBAL_CONTROL_RECEIPT;
    else process.env.AW_GLOBAL_CONTROL_RECEIPT = receipt;
  }
});

test("mirror checkpoint binds operation/run/attempt and cannot recycle deploy or stale proof", async () => {
  const source = authority();
  const identity = id("mirror-dispatch");
  const receipt = await admitOperation(active, identity, source.reader);
  const proof = { schema_version: 1, checked_at_ms: 100000, receipt };
  assert.doesNotThrow(() => assertFreshOperationCheckpoint(identity, proof, 100001));
  assert.throws(() => assertFreshOperationCheckpoint(identity, proof, 130001), /stale/);
  assert.throws(() => assertFreshOperationCheckpoint({ ...identity, run_attempt: "2" }, proof, 100001), /receipt/);
  assert.throws(() => assertFreshOperationCheckpoint(id("deploy"), proof, 100001), /receipt/);
});

test("actual mirror reconciliation remains read-only on no-change/inflight and refuses dispatch on stop", async () => {
  const source = authority();
  const identity = id("mirror-dispatch");
  const receipt = await admitOperation(active, identity, source.reader);
  source.set("stopped");
  const fence = operationFence(active, identity, receipt, source.reader);
  const candidate = { tag: "dsh-v0.4.0-rc.1", version: "0.4.0-rc.1", sha: "a".repeat(40) };
  const old = { tag: "dsh-v0.3.0-rc.5", version: "0.3.0-rc.5", sha: "b".repeat(40) };
  const head = "c".repeat(40);
  const tree = (sha: string) => sha === candidate.sha ? "e".repeat(40) : "d".repeat(40);
  const mirror = (current = old) => ({ get: async (path: string) =>
    path.includes("/git/ref/") ? { object: { sha: head } } : {
      sha: head, parents: [], commit: { tree: { sha: tree(current.sha) }, message: [
        "Delta DSH engine snapshot", "", "Snapshot-Format: delta-dsh-engine-v1",
        "Upstream-Repository: deepseek-ai/deepseek-harness",
        `Upstream-Tag: ${current.tag}`, `Upstream-Version: ${current.version}`,
        `Upstream-Commit: ${current.sha}`, `Upstream-Tree: ${tree(current.sha)}`,
      ].join("\n") }
    } });
  const upstream = { get: async (path: string) => {
    const sha = path.split("/").at(-1)!;
    return { sha, commit: { tree: { sha: tree(sha) } } };
  } };
  const actions = (status: string) => ({ get: async () => ({ workflow_runs: [{ status }] }) });
  let calls = 0;
  const dispatch = async () => { await fence(); calls += 1; };
  assert.equal(await reconcileDshMirror(candidate, mirror(candidate), upstream, actions("completed"), dispatch), "NO_CHANGE");
  assert.equal(await reconcileDshMirror(candidate, mirror(), upstream, actions("in_progress"), dispatch), "PENDING");
  await assert.rejects(
    () => reconcileDshMirror(candidate, mirror(), upstream, actions("completed"), dispatch),
    /stopped/
  );
  assert.equal(calls, 0);
});

type Step = { name: string; id?: string; if?: string; run?: string; env?: Record<string, string> };
type Workflow = { jobs: Record<string, { steps: Step[]; outputs?: Record<string, string> }> };
const workflow = (name: string) =>
  parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")) as Workflow;
function step(steps: Step[], name: string): Step {
  const found = steps.find(x => x.name === name);
  assert.ok(found, name);
  return found;
}
function ordered(steps: Step[], a: string, b: string): void {
  assert.ok(steps.indexOf(step(steps, a)) < steps.indexOf(step(steps, b)), `${a} before ${b}`);
}

test("both actual stable/beta release dispatch jobs admit early and pass receipt to guarded publication", () => {
  const release = workflow("handle-release-dispatch");
  for (const job of ["release", "beta-release"]) {
    const steps = release.jobs[job]!.steps;
    ordered(steps, "Admit governed release under global operation control", "Install production dependencies");
    ordered(steps, "Admit governed release under global operation control", "Mint target-only release publication token");
    const effect = step(steps, "Publish governed release");
    assert.ok(effect.env?.AW_GLOBAL_CONTROL_RECEIPT?.includes("steps.operation_release.outputs.receipt"));
    assert.equal(effect.run, "node scripts/publish-release.ts");
  }
  const code = readFileSync("scripts/publish-release.ts", "utf8");
  assert.match(code, /await beforePrivilege\(\);\s+const releaseJson = JSON.parse/);
  assert.match(code, /await beforePrivilege\(\);\s+await runGithubCli\(\s+\["release", "upload"/);
  assert.match(code, /await beforePrivilege\(\);\s+isPublishAttempted = true;/);
  assert.match(code, /attempt: process.env.GITHUB_RUN_ATTEMPT.*\n\s+beforePrivilege,/);
  assert.match(code, /isPublishAttempted,\s+releaseWriteToken,\s+beforePrivilege/);
});

test("release producer guards actual dispatcher effects, keeps manual preview read-only", () => {
  const app = workflow("release-app");
  const prepare = app.jobs.prepare!;
  assert.match(step(prepare.steps, "Admit release dispatch under global operation control").if ?? "", /validation_only/);
  assert.match(prepare.outputs?.operation_control_receipt ?? "", /steps\.operation_release_dispatch\.outputs\.receipt/);
  const dispatch = step(app.jobs.package!.steps, "Dispatch Release Governance");
  assert.match(dispatch.run ?? "", /recheck release-dispatch\s+unset AW_GLOBAL_CONTROL_READ_TOKEN AW_GLOBAL_CONTROL_RECEIPT\s+gh api/);
  const tool = workflow("release-tool").jobs.sync!.steps;
  ordered(tool, "Admit tool release dispatch under global operation control", "Mint release dispatch token");
  assert.match(step(tool, "Dispatch release governance").run ?? "", /recheck release-dispatch\s+unset AW_GLOBAL_CONTROL_READ_TOKEN AW_GLOBAL_CONTROL_RECEIPT\s+gh api/);
});

test("npm workflow keeps source tokens isolated and passes control receipt only to trusted Node script", () => {
  const steps = workflow("release-npm-auto").jobs.publish!.steps;
  ordered(steps, "Admit npm publication under global operation control", "Mint target-scoped Draft Release token");
  const effect = step(steps, "Publish and verify npm package");
  assert.equal(effect.env?.AW_APP_PRIVATE_KEY, undefined);
  assert.equal(effect.env?.AW_CONTROL_TOKEN, undefined);
  assert.equal(effect.env?.AW_RELEASE_WRITE_API_TOKEN, undefined);
  assert.match(effect.env?.AW_GLOBAL_CONTROL_RECEIPT ?? "", /steps\.operation_npm\.outputs\.receipt/);
  assert.equal(step(steps, "Validate and download Draft Release package").env?.AW_NPM_TOKEN, undefined);
});

test("engine actual shell keeps all existing effects and gates every mutation, read-only published verification remains", () => {
  const engine = workflow("engine-distribution");
  const check = step(engine.jobs.fingerprint!.steps, "Admit unpublished engine under global operation control");
  assert.equal(check.if, "steps.existing.outputs.published == 'false'");
  ordered(engine.jobs.publish!.steps, "Recheck engine publication before attestation", "Attest build provenance");
  const shell = step(engine.jobs.publish!.steps, "Publish immutable fingerprint release").run!;
  const writes = shell.split("\n").map((line, index, lines) => ({ line, previous: lines[index - 1]?.trim() }))
    .filter(x => /gh api --method (POST|PATCH|DELETE)/.test(x.line));
  assert.equal(writes.length, 5);
  assert.ok(writes.every(x => x.previous === "fence"));
  assert.match(shell, /unset AW_GLOBAL_CONTROL_READ_TOKEN AW_GLOBAL_CONTROL_RECEIPT/);
  assert.match(shell, /node scripts\/global-operation-control.ts recheck engine-release/);
  const syntax = spawnSync("bash", ["-n"], { input: shell, encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test("mirror checkpoint is separate trusted step, original reconcile receives no new secret or write token", () => {
  const steps = workflow("intake").jobs["state-recovery"]!.steps;
  ordered(steps, "Admit mirror dispatch under global operation control", "Verify mirror dispatch control checkpoint");
  ordered(steps, "Verify mirror dispatch control checkpoint", "Reconcile pure DSH engine mirror");
  const mirror = step(steps, "Reconcile pure DSH engine mirror");
  assert.ok(mirror.if?.includes("always()"));
  assert.equal(mirror.env?.AW_GLOBAL_CONTROL_READ_TOKEN, undefined);
  assert.equal(mirror.env?.AW_DSH_TARGET_WRITE_TOKEN, undefined);
  assert.match(mirror.env?.AW_GLOBAL_CONTROL_CHECKPOINT_READY ?? "", /steps\.operation_mirror_checkpoint\.outcome == 'success'/);
  assert.match(readFileSync("scripts/global-operation-control.ts", "utf8"), /AW_GLOBAL_CONTROL_CHECKPOINT_READY !== "true"/);
  assert.match(step(steps, "Verify mirror dispatch control checkpoint").run ?? "", /mirror-checkpoint mirror-dispatch/);
  assert.match(readFileSync("scripts/dsh-mirror-reconcile.ts", "utf8"), /verifyCheckpoint\(\);\s+await runText\("gh"/);
});
