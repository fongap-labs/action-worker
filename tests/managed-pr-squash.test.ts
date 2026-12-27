import assert from "node:assert/strict";
import { test } from "node:test";
import {
  drainManagedNativeMerge,
  executeNativeMergeDrain,
  squashManagedPull,
  type NativeDrainAuthorization,
  type NativeMergeScope,
  type NativeMergeSnapshot,
} from "../scripts/managed-pr-squash.ts";
import { defaultBranch } from "../scripts/branch-publication-policy.ts";

const repository = "fongap-labs/example";
const head = "a".repeat(40);
const write = "b".repeat(40);
const token = "scoped-test-token";

test("shared squash transport uses exact head and ordinary protected PR API", async () => {
  let calls = 0;
  const result = await squashManagedPull(repository, 7, head, token, async (args, credential) => {
    calls++;
    assert.equal(credential, token);
    assert.deepEqual(args, [
      "api",
      "--method",
      "PUT",
      `repos/${repository}/pulls/7/merge`,
      "-f",
      `sha=${head}`,
      "-f",
      "merge_method=squash",
    ]);
    return JSON.stringify({ merged: true, sha: write });
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { merged: true, sha: write });
});

test("invalid merge identity and missing token fail before any write", async () => {
  const rejectWrite = async (): Promise<string> => assert.fail("unexpected write");
  for (const [repo, number, sha] of [
    ["invalid", 7, head],
    [repository, 0, head],
    [repository, 1.5, head],
    [repository, 7, "main"],
  ] as const) {
    await assert.rejects(squashManagedPull(repo, number, sha, token, rejectWrite));
  }
  await assert.rejects(squashManagedPull(repository, 7, head, "", rejectWrite));
});

test("a rejected or unconfirmed merge never yields a successful receipt", async () => {
  for (const response of [
    { merged: false, sha: write },
    { merged: true, sha: "" },
    { merged: true, sha: "dev" },
    null,
  ]) {
    await assert.rejects(
      squashManagedPull(repository, 7, head, token, async () => JSON.stringify(response)),
      /did not confirm/
    );
  }
  await assert.rejects(
    squashManagedPull(repository, 7, head, token, async () => {
      throw new Error("protected branch rejected");
    }),
    /protected branch rejected/
  );
});

const drainRepository = "fongap-labs/ai-gateway";
const scope: NativeMergeScope = {
  repository: drainRepository,
  nodeId: "PR_exact",
  prNumber: 7,
  headSha: head,
  baseSha: write,
  targetBranch: defaultBranch(drainRepository),
};
const initial: NativeMergeSnapshot = {
  queueEntryId: "MQE_exact",
  autoMergeEnabledAt: "2026-12-28T00:01:00Z",
  stackAutoMerge: false,
};
const empty = { queueEntryId: null, autoMergeEnabledAt: null, stackAutoMerge: false };
const authorize: NativeDrainAuthorization = async (identity, operation, snapshot) => ({
  mode: "draining", generation: 8, decisionRef: "approved/drain-8",
  scope: identity, operation, snapshot,
});

function fixture() {
  const repo = { nameWithOwner: scope.repository, visibility: "PUBLIC", isArchived: false };
  const pull: Record<string, unknown> = {
    id: scope.nodeId, number: scope.prNumber, headRefOid: scope.headSha,
    baseRefOid: scope.baseSha, baseRefName: scope.targetBranch,
    state: "OPEN", merged: false, repository: repo,
    mergeQueueEntry: { id: initial.queueEntryId },
    autoMergeRequest: { enabledAt: initial.autoMergeEnabledAt, pullRequest: { id: scope.nodeId } },
    stackAutoMerge: null,
  };
  let beforeRead: (() => void) | undefined;
  let afterMutation: ((operation: string) => void) | undefined;
  let invalidReceipt = false;
  const calls: string[] = [];
  return {
    repo, pull, calls,
    beforeRead: (f: () => void) => { beforeRead = f; },
    afterMutation: (f: (operation: string) => void) => { afterMutation = f; },
    invalidateReceipt: () => { invalidReceipt = true; },
    async transport(query: string, vars: Record<string, string>): Promise<unknown> {
      if (query.includes("pullRequest(number:")) {
        calls.push("read-pr");
        assert.match(query, /pullRequest\(number: 7\)/);
        assert.deepEqual(vars, { owner: "fongap-labs", name: "ai-gateway" });
        beforeRead?.();
        return { repository: { ...repo, pullRequest: { ...pull } } };
      }
      if (query.includes("query(")) {
        calls.push("read-repo");
        return { repository: { ...repo } };
      }
      assert.deepEqual(vars, { id: scope.nodeId });
      if (query.includes("disablePullRequestAutoMerge(")) {
        calls.push("disable");
        assert.match(query, /pullRequestId: \$id, includeStack: false/);
        pull.autoMergeRequest = null;
        afterMutation?.("disable");
        return { disablePullRequestAutoMerge: { pullRequest: { id: invalidReceipt ? "other" : scope.nodeId } } };
      }
      assert.match(query, /dequeuePullRequest\(input: \{id: \$id\}\)/);
      calls.push("dequeue");
      pull.mergeQueueEntry = null;
      afterMutation?.("dequeue");
      return { dequeuePullRequest: { mergeQueueEntry: { id: invalidReceipt ? "other" : initial.queueEntryId } } };
    },
  };
}

test("native drain disables single auto-merge before dequeue and confirms both gone by independent reads", async () => {
  const f = fixture();
  const result = await executeNativeMergeDrain(scope, initial, authorize, f.transport);
  assert.deepEqual(result, empty);
  assert.deepEqual(f.calls.filter(x => x === "disable" || x === "dequeue"), ["disable", "dequeue"]);
  for (const action of ["disable", "dequeue"]) {
    const index = f.calls.indexOf(action);
    assert.equal(f.calls[index - 1], "read-pr");
    assert.equal(f.calls[index + 1], "read-repo");
    assert.equal(f.calls[index + 2], "read-pr");
  }
  assert.equal(f.calls.at(-1), "read-pr");
});

test("already-empty native queue is verified without mutations", async () => {
  const f = fixture();
  f.pull.mergeQueueEntry = f.pull.autoMergeRequest = null;
  assert.deepEqual(await executeNativeMergeDrain(scope, empty, authorize, f.transport), empty);
  assert.equal(f.calls.includes("disable") || f.calls.includes("dequeue"), false);
});

test("native drain rejects private, archived, identity, closed, merged and incomplete observations", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.repo.visibility = "PRIVATE"; },
    (f: ReturnType<typeof fixture>) => { f.repo.isArchived = true; },
    (f: ReturnType<typeof fixture>) => { f.pull.headRefOid = "c".repeat(40); },
    (f: ReturnType<typeof fixture>) => { f.pull.baseRefOid = "c".repeat(40); },
    (f: ReturnType<typeof fixture>) => { f.pull.number = 8; },
    (f: ReturnType<typeof fixture>) => { f.pull.id = "other"; },
    (f: ReturnType<typeof fixture>) => { f.pull.state = "MERGED"; f.pull.merged = true; },
    (f: ReturnType<typeof fixture>) => { f.pull.mergeQueueEntry = undefined; },
    (f: ReturnType<typeof fixture>) => { f.pull.autoMergeRequest = undefined; },
    (f: ReturnType<typeof fixture>) => { f.pull.stackAutoMerge = undefined; },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(executeNativeMergeDrain(scope, initial, authorize, f.transport));
    assert.equal(f.calls.includes("disable") || f.calls.includes("dequeue"), false);
    if (f.repo.visibility !== "PUBLIC" || f.repo.isArchived) assert.deepEqual(f.calls, ["read-repo"]);
  }
});

test("native drain refuses stack-wide and changed accepted snapshots", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.pull.stackAutoMerge = { pullRequest: { id: "another-pr" } }; },
    (f: ReturnType<typeof fixture>) => { f.pull.mergeQueueEntry = { id: "replacement-entry" }; },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(executeNativeMergeDrain(scope, initial, authorize, f.transport), /snapshot changed|stack/);
    assert.equal(f.calls.includes("disable") || f.calls.includes("dequeue"), false);
  }
});

test("native drain detects concurrent change in immediate pre-mutation read", async () => {
  const f = fixture();
  let reads = 0;
  f.beforeRead(() => { if (++reads === 2) f.pull.mergeQueueEntry = { id: "rearmed" }; });
  await assert.rejects(executeNativeMergeDrain(scope, initial, authorize, f.transport), /changed during drain/);
  assert.equal(f.calls.includes("disable") || f.calls.includes("dequeue"), false);
});

test("native drain refuses a no-op, wrong generation or wrong scope authorization", async () => {
  for (const auth of [
    async () => undefined,
    async (...args: Parameters<NativeDrainAuthorization>) => ({ ...await authorize(...args), mode: "running" }),
    async (...args: Parameters<NativeDrainAuthorization>) => ({
      ...await authorize(...args), scope: { ...scope, headSha: "c".repeat(40) },
    }),
    async (...args: Parameters<NativeDrainAuthorization>) => ({
      ...await authorize(...args), generation: args[1] === "inspect" ? 8 : 9,
    }),
  ]) {
    const f = fixture();
    await assert.rejects(
      executeNativeMergeDrain(scope, initial, auth as NativeDrainAuthorization, f.transport),
      /authorization missing, changed/
    );
    assert.equal(f.calls.includes("disable") || f.calls.includes("dequeue"), false);
  }
});

test("native drain does not continue after a merged or changed PR or ambiguous mutation receipt", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.afterMutation(() => { f.pull.merged = true; f.pull.state = "MERGED"; }); },
    (f: ReturnType<typeof fixture>) => { f.afterMutation(() => { f.pull.headRefOid = "c".repeat(40); }); },
    (f: ReturnType<typeof fixture>) => { f.invalidateReceipt(); },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(executeNativeMergeDrain(scope, initial, authorize, f.transport));
    assert.equal(f.calls.includes("disable"), true);
    assert.equal(f.calls.includes("dequeue"), false);
  }
});

test("native mutation transport failure independently re-reads and never retries", async () => {
  const f = fixture();
  f.afterMutation(() => { throw new Error("timeout after acceptance"); });
  await assert.rejects(executeNativeMergeDrain(scope, initial, authorize, f.transport), /transport unconfirmed/);
  assert.equal(f.calls.filter(x => x === "disable").length, 1);
  assert.equal(f.calls.at(-1), "read-pr");
  assert.equal(f.calls.includes("dequeue"), false);
});

test("native drain never claims success when queue reappears or auto-merge is rearmed after dequeue", async () => {
  const f = fixture();
  f.afterMutation(action => {
    if (action === "dequeue") f.pull.mergeQueueEntry = { id: "rearmed" };
  });
  await assert.rejects(executeNativeMergeDrain(scope, initial, authorize, f.transport), /queue remained/);
});

test("native production transport remains unconditionally blocked under staged policy", async () => {
  await assert.rejects(
    drainManagedNativeMerge(scope, initial, token, async () => assert.fail("must not invoke authorization or remote transport")),
    /staged/
  );
});
