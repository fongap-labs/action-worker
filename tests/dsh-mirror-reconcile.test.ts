import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { test } from "node:test";
import { assessDshCandidates, parseDshTagRefs, selectDshMirrorCandidate } from "../scripts/dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "../scripts/dsh-upstream-validation.ts";
import { reconcileDshMirror, parseMirrorSnapshot, waitForDshMirror } from "../scripts/dsh-mirror-reconcile.ts";

const policy = readDshValidationPolicy();
const candidate = { tag: "dsh-v0.4.0-rc.1", version: "0.4.0-rc.1", sha: "a".repeat(40) };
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
const tags = parseDshTagRefs(
  [candidate, old].map((entry) => `${entry.sha}\trefs/tags/${entry.tag}`).join("\n"),
  "dsh-v"
);
test("mirror selection is independent of the already upgraded product pin", () => {
  const baseline = { version: candidate.version, commit_sha: candidate.sha };
  const result = assessDshCandidates(policy, baseline, tags);
  assert.equal(result[0]?.status, "BASELINE");
  assert.equal(selectDshMirrorCandidate(policy, result)?.commit_sha, candidate.sha);
  const moved = assessDshCandidates(policy, baseline, tags, [{ tag: candidate.tag, commit_sha: old.sha }]);
  assert.equal(selectDshMirrorCandidate(policy, moved), undefined);
});
test("central mirror dispatch is idempotent and guarded by existing active run", async () => {
  let calls = 0;
  const reader = { get: async (path: string) => path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : snapshot() };
  const upstreamReader = { get: async (path: string) => {
    const sha = path.split("/").at(-1);
    return { sha, commit: { tree: { sha: sha === candidate.sha ? newTree : oldTree } } };
  } };
  const actions = { get: async () => ({ workflow_runs: [{ status: "completed" }] }) };
  const dispatch = async () => { calls += 1; };
  assert.equal(await reconcileDshMirror(candidate, reader, upstreamReader, actions, dispatch), "DISPATCHED");
  assert.equal(calls, 1);
  assert.equal(await reconcileDshMirror(candidate, reader, upstreamReader,
    { get: async () => ({ workflow_runs: [{ status: "in_progress" }] }) }, dispatch), "PENDING");
  const latest = { get: async (path: string) => path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : snapshot(candidate, newTree) };
  assert.equal(await reconcileDshMirror(candidate, latest, upstreamReader, actions, dispatch), "NO_CHANGE");
  await assert.rejects(reconcileDshMirror(old, latest, upstreamReader, actions, dispatch), /regress/);
  assert.equal(calls, 1);
});
test("mirror rejects nonroot and malformed source tree", async () => {
  assert.throws(() => parseMirrorSnapshot({ ...snapshot(), parents: [{ sha: old.sha }] }), /parentless/);
  const bad = snapshot();
  bad.commit.tree.sha = newTree;
  assert.throws(() => parseMirrorSnapshot(bad), /tree/);
});

test("new HEAD snapshots are exact, parentless, and cannot be replaced by legacy tag dispatch", async () => {
  const head = snapshot(candidate, newTree);
  head.commit.message = [
    "Delta DSH engine snapshot", "", "Snapshot-Format: delta-dsh-engine-v2",
    "Upstream-Repository: deepseek-ai/deepseek-harness",
    "Upstream-Ref: refs/heads/master", `Upstream-Commit: ${candidate.sha}`, `Upstream-Tree: ${newTree}`,
  ].join("\n");
  assert.deepEqual(parseMirrorSnapshot(head), { ref: "refs/heads/master", sha: candidate.sha, tree: newTree });
  for (const ref of ["refs/tags/fake", "refs/heads/../master", "refs/heads/master.lock", "refs/heads/master\nUpstream-Tag: fake"]) {
    assert.throws(() => parseMirrorSnapshot({ ...head, commit: { ...head.commit, message: head.commit.message.replace("refs/heads/master", ref) } }), /mapping/);
  }
  assert.throws(() => parseMirrorSnapshot({ ...head, parents: [{ sha: old.sha }] }), /parentless/);
  const reader = { get: async (path: string) => path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : head };
  const upstreamReader = { get: async (path: string) => {
    const sha = path.split("/").at(-1);
    return { sha, commit: { tree: { sha: sha === candidate.sha ? newTree : oldTree } } };
  } };
  assert.equal(await reconcileDshMirror(old, reader, upstreamReader,
    { get: async () => assert.fail("must not inspect dispatch runs") },
    async () => assert.fail("must not dispatch legacy tag")), "HEAD_MANAGED");
});

test("hourly recovery uses freshly persisted observations and existing actions scope", () => {
  const workflow = readFileSync(".github/workflows/intake.yml", "utf8");
  const step = workflow.slice(workflow.indexOf("      - name: Reconcile pure DSH engine mirror"), workflow.indexOf("      - name: Reconcile changed Delta engine status"));
  assert.match(step, /steps\.dsh_discovery\.outcome == 'success'/);
  assert.match(step, /steps\.dsh_actions_app\.outputs\.token/);
  assert.match(step, /steps\.dsh_target_app\.outputs\.token/);
  assert.match(step, /steps\.dsh_discovery\.outputs\.mirror_sha/);
  assert.doesNotMatch(step, /AW_DSH_TARGET_WRITE_TOKEN|secrets\./);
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
    return path.endsWith(nextHead) ? { ...snapshot(candidate, newTree), sha: nextHead } : snapshot();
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
  const wrong = { get: async (path: string) => path.includes("/git/ref/") ? { object: { sha: mirrorHead } } : snapshot(candidate, oldTree) };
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
