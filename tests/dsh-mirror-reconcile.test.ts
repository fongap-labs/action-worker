import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assessDshCandidates, parseDshTagRefs, selectDshMirrorCandidate } from "../scripts/dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "../scripts/dsh-upstream-validation.ts";
import { reconcileDshMirror, parseMirrorSnapshot } from "../scripts/dsh-mirror-reconcile.ts";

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

test("hourly recovery uses freshly persisted observations and existing actions scope", () => {
  const workflow = readFileSync(".github/workflows/intake.yml", "utf8");
  const step = workflow.slice(workflow.indexOf("      - name: Reconcile pure DSH engine mirror"), workflow.indexOf("      - name: Reconcile changed Delta engine status"));
  assert.match(step, /steps\.dsh_discovery\.outcome == 'success'/);
  assert.match(step, /steps\.dsh_actions_app\.outputs\.token/);
  assert.match(step, /steps\.dsh_target_app\.outputs\.token/);
  assert.match(step, /steps\.dsh_discovery\.outputs\.mirror_sha/);
  assert.doesNotMatch(step, /AW_DSH_TARGET_WRITE_TOKEN|secrets\./);
});
