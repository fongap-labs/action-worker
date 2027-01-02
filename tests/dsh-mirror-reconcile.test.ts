import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { test } from "node:test";
import { reconcileDshMirror, parseMirrorSnapshot, parseDshUpstreamHead, retryableMirrorFailure, waitForDshMirror } from "../scripts/dsh-mirror-reconcile.ts";

const candidate = { ref: "refs/heads/master", sha: "a".repeat(40) };
const old = { tag: "dsh-v0.3.0-rc.5", version: "0.3.0-rc.5", sha: "b".repeat(40) };
const mirrorHead = "c".repeat(40);
const oldTree = "d".repeat(40);
const newTree = "e".repeat(40);
function snapshot(identity = old, tree = oldTree) {
  return { sha: mirrorHead, parents: [], commit: { tree: { sha: tree }, message: [
    "Delta DSH engine snapshot", "", "Snapshot-Format: delta-dsh-engine-v1",
    "Upstream-Repository: deepseek-ai/deepseek-harness",
    `Upstream-Tag: ${identity.tag}`, `Upstream-Version: ${identity.version}`,
    `Upstream-Commit: ${identity.sha}`, `Upstream-Tree: ${tree}`,
  ].join("\n") } };
}
function headSnapshot(identity = candidate, tree = newTree) {
  return { sha: mirrorHead, parents: [], commit: { tree: { sha: tree }, message: [
    "Delta DSH engine snapshot", "", "Snapshot-Format: delta-dsh-engine-v2",
    "Upstream-Repository: deepseek-ai/deepseek-harness",
    `Upstream-Ref: ${identity.ref}`, `Upstream-Commit: ${identity.sha}`, `Upstream-Tree: ${tree}`,
  ].join("\n") } };
}
const actualReader = (value = snapshot()) => ({ get: async (path: string) =>
  path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : value });
const upstreamReader = { get: async (path: string) => {
  const sha = path.split("/").at(-1);
  return { sha, commit: { tree: { sha: sha === candidate.sha ? newTree : oldTree } } };
} };
const name = `DSH mirror ${candidate.ref} @ ${candidate.sha}`;
function run(overrides: Record<string, unknown> = {}) {
  return { id: 1, run_number: 1, run_attempt: 1, status: "completed", conclusion: "failure",
    event: "workflow_dispatch", head_branch: "main", display_title: name, ...overrides };
}
const inventory = (...runs: unknown[]) => ({ get: async () => ({ total_count: runs.length, workflow_runs: runs }) });

test("mirror follows the official symbolic HEAD independently of the release pin", () => {
  assert.deepEqual(parseDshUpstreamHead(`ref: refs/heads/master\tHEAD\n${candidate.sha}\tHEAD\n`), candidate);
  for (const text of [
    `${candidate.sha}\tHEAD`, `ref: refs/tags/dsh-v0.4.1\tHEAD\n${candidate.sha}\tHEAD`,
    `ref: refs/heads/master\tHEAD\n${candidate.sha}\tHEAD\n${old.sha}\tHEAD`,
    `ref: refs/heads/master\tHEAD\ninvalid\tHEAD`,
  ]) assert.throws(() => parseDshUpstreamHead(text), /identity is invalid/);
});

test("central HEAD dispatch is idempotent and guarded by existing active run", async () => {
  let calls = 0;
  const dispatch = async (identity: typeof candidate) => { assert.deepEqual(identity, candidate); calls += 1; };
  assert.equal(await reconcileDshMirror(candidate, actualReader(), upstreamReader, inventory(), dispatch), "DISPATCHED");
  assert.equal(calls, 1);
  assert.equal(await reconcileDshMirror(candidate, actualReader(), upstreamReader,
    inventory(run({ status: "in_progress", conclusion: null })), dispatch), "PENDING");
  assert.equal(await reconcileDshMirror(candidate, actualReader(headSnapshot()), upstreamReader,
    { get: async () => assert.fail("unchanged HEAD must not query runs") }, dispatch), "NO_CHANGE");
  await assert.rejects(reconcileDshMirror(candidate, actualReader(headSnapshot(candidate, oldTree)),
    upstreamReader, inventory(), dispatch), /tree does not match/);
  assert.equal(calls, 1);
});

test("mirror retries only a proven transient failure and bounds same HEAD attempts", async () => {
  let calls = 0;
  const dispatch = async () => { calls++; };
  const transient = async () => "dsh-engine-mirror: FAIL REMOTE_UNAVAILABLE: timeout.";
  assert.equal(await reconcileDshMirror(candidate, actualReader(), upstreamReader, inventory(run()), dispatch, transient), "DISPATCHED");
  await assert.rejects(reconcileDshMirror(candidate, actualReader(), upstreamReader, inventory(run({run_attempt: 3})), dispatch, transient), /budget exhausted/);
  await assert.rejects(reconcileDshMirror(candidate, actualReader(), upstreamReader, inventory(run({conclusion:"success"})), dispatch, transient), /expected source snapshot is absent/);
  await assert.rejects(reconcileDshMirror(candidate, actualReader(), upstreamReader, inventory(run()), dispatch,
    async () => "dsh-engine-mirror: BLOCKED UNSAFE_UPSTREAM_WORKFLOW: unsafe."), /not a verified retryable failure/);
  await assert.rejects(reconcileDshMirror(candidate, actualReader(), upstreamReader, inventory(run()), dispatch), /not a verified retryable failure/);
  await assert.rejects(reconcileDshMirror(candidate, actualReader(), upstreamReader,
    { get: async () => ({total_count: 2, workflow_runs: [run()]}) }, dispatch), /inventory is incomplete/);
  assert.equal(retryableMirrorFailure("dsh-engine-mirror: FAIL REMOTE_UNAVAILABLE: timeout.\ndsh-engine-mirror: BLOCKED NON_FAST_FORWARD_MIRROR: bad."), false);
  assert.equal(calls, 1);
});

test("mirror rejects nonroot and malformed source tree, and preserves old source metadata", () => {
  assert.deepEqual(parseMirrorSnapshot(snapshot()), { ...old, tree: oldTree });
  assert.throws(() => parseMirrorSnapshot({ ...snapshot(), parents: [{ sha: old.sha }] }), /parentless/);
  const bad = snapshot(); bad.commit.tree.sha = newTree;
  assert.throws(() => parseMirrorSnapshot(bad), /tree/);
  const head = headSnapshot();
  assert.deepEqual(parseMirrorSnapshot(head), { ...candidate, tree: newTree });
  for (const ref of ["refs/tags/fake", "refs/heads/../master", "refs/heads/master.lock", "refs/heads/master\nUpstream-Tag: fake"]) {
    assert.throws(() => parseMirrorSnapshot({ ...head, commit: { ...head.commit, message: head.commit.message.replace("refs/heads/master", ref) } }), /mapping/);
  }
  assert.throws(() => parseMirrorSnapshot({ ...head, parents: [{ sha: old.sha }] }), /parentless/);
});

test("hourly recovery uses existing scoped actions independently of product discovery", () => {
  const workflow = readFileSync(".github/workflows/intake.yml", "utf8");
  const step = workflow.slice(workflow.indexOf("      - name: Reconcile pure DSH engine mirror"), workflow.indexOf("      - name: Reconcile changed Delta engine status"));
  assert.match(step, /steps\.recovery_trigger\.outputs\.run == 'true'/);
  assert.match(step, /steps\.dsh_actions_app\.outputs\.token/);
  assert.match(step, /steps\.dsh_target_app\.outputs\.token/);
  assert.doesNotMatch(step, /dsh_discovery|DSH_MIRROR_TAG|AW_DSH_TARGET_WRITE_TOKEN|secrets\./);
  assert.ok(workflow.indexOf("Mint DSH validation dispatch token") < workflow.indexOf("Discover configured DSH releases"));
});
test("trusted DSH control repair resumes candidate and mirror recovery without broad recovery", (t) => {
  const workflow = parseYaml(readFileSync(".github/workflows/intake.yml", "utf8"));
  const steps = workflow.jobs["state-recovery"].steps as Array<{ name: string; id?: string; if?: string; run?: string }>;
  const gate = steps.find((step) => step.id === "recovery_trigger")!;
  assert.ok(gate.run);
  const broadRecovery = steps.find((step) => step.name === "Recover orphaned and due governance tasks")?.if ?? "";
  assert.match(broadRecovery, /github\.event_name != 'push'/);
  assert.match(broadRecovery, /github\.event.action != 'run-intake'/);
  assert.match(workflow.jobs["state-recovery"].if, /github.event.action == 'run-intake'/);
  for (const name of ["Open one governed DSH candidate pull request", "Consume identity-bound DSH validation reports"]) {
    assert.equal(steps.find((step) => step.name === name)?.if, "steps.recovery_trigger.outputs.run == 'true'");
  }
  const dir = mkdtempSync(join(tmpdir(), "dsh-recovery-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "--quiet"); git("config", "user.name", "fixture"); git("config", "user.email", "fixture");
  mkdirSync(join(dir, "scripts")); mkdirSync(join(dir, "policies"));
  writeFileSync(join(dir, "scripts/dsh-mirror-reconcile.ts"), "baseline");
  writeFileSync(join(dir, "policies/repository-access.json"), "baseline");
  writeFileSync(join(dir, "policies/dsh-upstream-validation.json"), JSON.stringify({target_repository:"test-org/product"}));
  git("add", "."); git("commit", "-qm", "baseline");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "policies/repository-access.json"), "unrelated");
  git("add", "."); git("commit", "-qm", "unrelated");
  const unrelated = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "scripts/dsh-mirror-reconcile.ts"), "repair");
  git("add", "."); git("commit", "-qm", "mirror repair");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "scripts/dsh-upstream-pr.ts"), "candidate repair");
  git("add", "."); git("commit", "-qm", "candidate repair");
  const candidateHead = git("rev-parse", "HEAD");
  const run = (event: string, before: string, control: string, action="", repository="") => {
    const out = join(dir, "github-output");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-c", gate.run!], { cwd: dir, env: { ...process.env, RECOVERY_EVENT: event, RECOVERY_ACTION: action, NOTIFIED_REPOSITORY: repository, BEFORE_SHA: before, CONTROL_SHA: control, GITHUB_OUTPUT: out }, encoding: "utf8" });
    return { status: r.status, output: readFileSync(out, "utf8").trim() };
  };
  assert.deepEqual(run("push", head, candidateHead), { status: 0, output: "run=true" });
  git("checkout", "--quiet", "--detach", head);
  assert.deepEqual(run("push", unrelated, head), { status: 0, output: "run=true" });
  git("checkout", "--quiet", "--detach", unrelated);
  assert.deepEqual(run("push", base, unrelated), { status: 0, output: "run=false" });
  assert.deepEqual(run("push", "invalid", unrelated), { status: 65, output: "" });
  assert.deepEqual(run("schedule", "", unrelated), { status: 0, output: "run=true" });
  assert.deepEqual(run("workflow_dispatch", "", unrelated), { status: 0, output: "run=true" });
  assert.deepEqual(run("repository_dispatch", "", unrelated, "run-state-recovery"), { status: 0, output: "run=true" });
  assert.deepEqual(run("repository_dispatch", "", unrelated, "run-intake", "test-org/product"), { status: 0, output: "run=true" });
  assert.deepEqual(run("repository_dispatch", "", unrelated, "run-intake", "test-org/other"), { status: 0, output: "run=false" });
  assert.deepEqual(run("repository_dispatch", "", unrelated, "run-intake", ""), { status: 0, output: "run=false" });
  assert.deepEqual(run("repository_dispatch", "", unrelated, "run-intake", "test-org/product; env"), { status: 0, output: "run=false" });
});

test("post-dispatch observation waits for a verified actual mirror without dispatching twice", async () => {
  let count = 0;
  let pauses = 0;
  const nextHead = "f".repeat(40);
  const reader = { get: async (path: string) => {
    if (path.includes("/git/ref/")) {
      count++;
      return { object: { sha: count < 3 ? mirrorHead : nextHead } };
    }
    return path.endsWith(nextHead) ? { ...headSnapshot(candidate, newTree), sha: nextHead } : snapshot();
  } };
  const upstreamReader = { get: async () => ({ sha: candidate.sha, commit: { tree: { sha: newTree } } }) };
  assert.equal(await waitForDshMirror(candidate, reader, upstreamReader, async () => { pauses++; }, 4), "SYNCED");
  assert.equal(count, 3);
  assert.equal(pauses, 2);
});

test("mirror observation times out without inventing a sync, and rejects a wrong immutable tree", async () => {
  let pauses = 0;
  const waiting = { get: async (path: string) => path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : snapshot() };
  const upstreamReader = { get: async () => ({ sha: candidate.sha, commit: { tree: { sha: newTree } } }) };
  assert.equal(await waitForDshMirror(candidate, waiting, upstreamReader, async () => { pauses++; }, 3), "PENDING");
  assert.equal(pauses, 2);
  const wrong = { get: async (path: string) => path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : headSnapshot(candidate, oldTree) };
  await assert.rejects(waitForDshMirror(candidate, wrong, upstreamReader, async () => {}, 1), /tree does not match/);
  await assert.rejects(waitForDshMirror(candidate, waiting, upstreamReader, async () => {}, 10), /bound is invalid/);
});

test("manual DSH recovery reuses the serialized lane, never broad governance or deployment", () => {
  const workflow = parseYaml(readFileSync(".github/workflows/intake.yml", "utf8"));
  assert.deepEqual(workflow.on.workflow_dispatch, {});
  const jobs = workflow.jobs;
  const recovery = jobs["state-recovery"];
  assert.match(recovery.if, /github.event_name == 'workflow_dispatch' && github.repository == 'fongap-labs\/action-worker' && github.ref == format\('refs\/heads\/\{0\}', github.event.repository.default_branch\)/);
  assert.equal(recovery.concurrency.group, "state-ledger-recovery");
  const steps = recovery.steps as Array<{ name: string; if?: string }>;
  assert.match(steps.find((step) => step.name === "Recover orphaned and due governance tasks")?.if ?? "", /github.event_name != 'workflow_dispatch'/);
  for (const name of ["pull-requests", "main-ci", "main-writes", "task-sources", "task-schedules", "deploy-schedules", "readme-badges"]) {
    assert.match(jobs[name].if, /github.event_name != 'workflow_dispatch'/, name);
  }
});
