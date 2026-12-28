import assert from "node:assert/strict";
import test from "node:test";
import { observeOperationInventory } from "../scripts/global-operation-inventory.ts";

const repo = "fongap-labs/ai-gateway";
const privateRepo = "fongap-labs/app-private";
const head = "a".repeat(40), base = "b".repeat(40);
const pull = { number: 11, state: "open", node_id: "PR_11",
  head: { sha: head }, base: { sha: base, ref: "main", repo: { full_name: repo } } };
const queued = { id: 89, run_attempt: 1, status: "queued", head_sha: head, path: ".github/workflows/release-app.yml" };
const empty = { queueEntryId: null, autoMergeEnabledAt: null, stackAutoMerge: false };
const policy = { [repo]: ["pr"], [privateRepo]: ["pr"] };

function fixture(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const reader = { get: async (path: string) => {
    calls.push(path);
    if (Object.hasOwn(overrides, path)) {
      const result = overrides[path];
      if (result instanceof Error) throw result;
      return result;
    }
    if (path.includes("/actions/runs?")) return { total_count: 0, workflow_runs: [] };
    if (path === `repos/${repo}`) return { full_name: repo, private: false, archived: false };
    if (path === `repos/${privateRepo}`) return { full_name: privateRepo, private: true, archived: false };
    if (path.includes("/pulls?") && path.startsWith(`repos/${repo}/`)) return [pull];
    throw Error("unexpected access");
  } };
  return { reader, calls };
}

test("read-only inventory exposes observed empty, never reads private contents", async () => {
  const f = fixture();
  const result = await observeOperationInventory(policy, f.reader, async scope => {
    assert.deepEqual(scope, { repository: repo, prNumber: 11, nodeId: "PR_11", headSha: head, baseSha: base, targetBranch: "main" });
    return empty;
  });
  assert.equal(result.outcome, "OBSERVED_EMPTY");
  assert.equal(result.skipped_private, 1);
  assert.equal(f.calls.some(x => x.startsWith(`repos/${privateRepo}/`)), false);
});

test("in-flight stale run and accepted native PR are observable, not drained", async () => {
  const f = fixture({ "repos/fongap-labs/action-worker/actions/runs?status=queued&per_page=100&page=1": {
    total_count: 1, workflow_runs: [queued],
  } });
  const result = await observeOperationInventory(policy, f.reader, async () => ({
    ...empty, queueEntryId: "Q_11",
  }));
  assert.equal(result.outcome, "ACTIVE");
  assert.deepEqual(result.active_runs, [{ id: 89, attempt: 1, status: "queued", head_sha: head, path: queued.path }]);
  assert.equal(result.accepted_native[0]?.snapshot.queueEntryId, "Q_11");
});

test("incomplete run count or native denial cannot become empty", async () => {
  const f = fixture({ "repos/fongap-labs/action-worker/actions/runs?status=queued&per_page=100&page=1": {
    total_count: 2, workflow_runs: [queued],
  } });
  const result = await observeOperationInventory(policy, f.reader, async () => { throw Error("denied"); });
  assert.equal(result.outcome, "BLOCKED");
  assert.ok(result.unresolved.includes("central:active-runs:queued"));
  assert.ok(result.unresolved.includes(`public-pr-native:${repo}#11`));
  assert.equal(result.active_runs.length, 1);
});

test("unregistered target branch is unresolved, not silently discarded", async () => {
  const f = fixture({ [`repos/${repo}/pulls?state=open&per_page=100&page=1`]: [
    { ...pull, base: { ...pull.base, ref: "not-governed" } },
  ] });
  const result = await observeOperationInventory(policy, f.reader, async () => { throw Error("must not inspect"); });
  assert.equal(result.outcome, "BLOCKED");
  assert.ok(result.unresolved.includes(`public-pr-unregistered:${repo}#11`));
});
