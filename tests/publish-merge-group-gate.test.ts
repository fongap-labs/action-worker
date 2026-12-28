import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultBranch } from "../scripts/branch-publication-policy.ts";
import { mergeGroupCiScopeDescription } from "../scripts/ci-scope-receipt.ts";
import { prTitleFingerprint } from "../scripts/pr-title-fingerprint.ts";
import {
  parseQueueGateIdentity,
  publishMergeGroupGate,
} from "../scripts/publish-merge-group-gate.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const prHead = "a".repeat(40);
const base = "b".repeat(40);

test("merge group queue identity binds branch, PR number and immutable suffix", () => {
  assert.deepEqual(
    parseQueueGateIdentity(`refs/heads/gh-readonly-queue/main/pr-318-${prHead}`),
    { targetBranch: "main", prNumber: 318 }
  );
  for (const invalid of [
    `refs/heads/main/pr-318-${prHead}`,
    `refs/heads/gh-readonly-queue/main/pr-0-${prHead}`,
    `refs/heads/gh-readonly-queue/main/pr-318-${prHead.slice(1)}`,
    "refs/heads/gh-readonly-queue/a/b/pr-2-" + prHead,
  ]) {
    assert.throws(() => parseQueueGateIdentity(invalid), /queue identity is invalid/);
  }
});

test("merge group gate rejects a mismatched branch or missing PR scope before writing", async () => {
  const writes: unknown[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      throw new Error(`unexpected read: ${path}`);
    },
  };
  await assert.rejects(
    () =>
      publishMergeGroupGate(reader, {
        repository: "fongap-labs/ai-gateway",
        headSha: prHead,
        baseSha: base,
        targetBranch: "next",
        mergeGroupRef: `refs/heads/gh-readonly-queue/main/pr-1-${prHead}`,
        statusToken: "token",
        publish: async (status) => {
          writes.push(status);
        },
      }),
    /does not match CI scope/
  );
  assert.equal(writes.length, 0);
  await assert.rejects(
    () =>
      publishMergeGroupGate(
        {
          async get(path: string): Promise<unknown> {
            if (path.includes("/pulls/")) return { state: "closed" };
            throw new Error(`unexpected read: ${path}`);
          },
        },
        {
          repository: "fongap-labs/ai-gateway",
          headSha: prHead,
          baseSha: base,
          targetBranch: "main",
          mergeGroupRef: `refs/heads/gh-readonly-queue/main/pr-1-${prHead}`,
          statusToken: "token",
          publish: async (status) => {
            writes.push(status);
          },
        }
      ),
    /head SHA is invalid|no longer matches|admitted pull request/
  );
  assert.equal(writes.length, 0);
});

test("non-reusable queue gate trusts the live rebuilt group and active signed queue evidence", async () => {
  const repository = "fongap-labs/ai-gateway";
  const controlRepository = "fongap-labs/action-worker";
  const mainBranch = defaultBranch(repository);
  const prHead = "1".repeat(40);
  const oldBase = "2".repeat(40);
  const base = "3".repeat(40);
  const queueHead = "4".repeat(40);
  const oldMerge = "5".repeat(40);
  const mergeGroupRef = `refs/heads/gh-readonly-queue/${mainBranch}/pr-1-${base}`;
  const runUrl = `https://github.com/${controlRepository}/actions/runs/777`;
  const queueScope = {
    repository,
    targetBranch: mainBranch,
    headRef: mergeGroupRef,
    baseSha: base,
    headSha: queueHead,
  };
  const statuses = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "CI Evidence",
          state: "success",
          description: mergeGroupCiScopeDescription(queueScope),
          target_url: runUrl,
          created_at: "2026-10-02T13:11:43Z",
        },
      ],
    },
    repository,
    queueHead
  );
  const prefix = `repos/${repository}`;
  const pull = {
    number: 1,
    state: "open",
    merged: false,
    draft: false,
    title: "Fix queue gate",
    head: { sha: prHead, ref: "feature/queue", repo: { full_name: repository } },
    base: { sha: oldBase, ref: mainBranch, repo: { full_name: repository } },
  };
  const responses = new Map<string, unknown>([
    [`${prefix}/pulls/1`, pull],
    [`${prefix}/branches/${mainBranch}`, { commit: { sha: base } }],
    [`${prefix}/git/ref/pull/1/merge`, { object: { sha: oldMerge } }],
    [`${prefix}/git/commits/${oldMerge}`, { sha: oldMerge, parents: [{ sha: oldBase }, { sha: prHead }] }],
    [
      `${prefix}/git/ref/${mergeGroupRef.slice("refs/".length)}`,
      { ref: mergeGroupRef, object: { type: "commit", sha: queueHead } },
    ],
    [`${prefix}/git/ref/heads/${mainBranch}`, { ref: `refs/heads/${mainBranch}`, object: { type: "commit", sha: base } }],
    [`${prefix}/git/commits/${queueHead}`, { sha: queueHead, parents: [{ sha: base }, { sha: prHead }] }],
    [`${prefix}/commits/${queueHead}/status`, statuses],
    [
      `repos/${controlRepository}/actions/runs/777`,
      {
        id: 777,
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        head_branch: mainBranch,
        status: "in_progress",
        conclusion: null,
        run_started_at: "2026-10-02T13:10:15Z",
        updated_at: "2026-10-02T13:12:00Z",
      },
    ],
  ]);
  const reader = {
    async get(path: string): Promise<unknown> {
      if (!responses.has(path)) throw new Error(`unexpected read: ${path}`);
      return responses.get(path);
    },
  };
  const writes: Array<Record<string, unknown>> = [];
  const options = {
    repository,
    headSha: queueHead,
    baseSha: base,
    targetBranch: mainBranch,
    mergeGroupRef,
    controlRepository,
    activeControlRunUrl: runUrl,
    statusToken: "token",
    publish: async (status: unknown) => {
      writes.push(status as Record<string, unknown>);
    },
  };
  assert.equal(await publishMergeGroupGate(reader, options), "published");
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.sha, queueHead);
  assert.equal(writes[0]!.description, `title-sha256=${prTitleFingerprint(pull.title)} `);
  assert.equal(writes[0]!.targetUrl, runUrl);
  // A previously published PR-tree shortcut is not evidence that queue CI
  // published this gate. Only the exact queue-run receipt is idempotent.
  const gateStatus = {
    context: "validate-merge", state: "success",
    description: `title-sha256=${prTitleFingerprint(pull.title)}`,
    target_url: runUrl, created_at: "2026-10-02T13:11:45Z",
  };
  responses.set(`${prefix}/commits/${queueHead}/status`, attestFixtureStatuses({
    statuses: [...statuses.statuses, { ...gateStatus, target_url: `https://github.com/${controlRepository}/actions/runs/999` }],
  }, repository, queueHead));
  assert.equal(await publishMergeGroupGate(reader, options), "published");
  assert.equal(writes.length, 2);
  responses.set(`${prefix}/commits/${queueHead}/status`, attestFixtureStatuses({
    statuses: [...statuses.statuses, gateStatus],
  }, repository, queueHead));
  assert.equal(await publishMergeGroupGate(reader, options), "already-present");
  assert.equal(writes.length, 2);
  responses.set(`${prefix}/commits/${queueHead}/status`, { statuses: [] });
  await assert.rejects(() => publishMergeGroupGate(reader, options), /does not cover the queued commit/);
  assert.equal(writes.length, 2);
  responses.set(`${prefix}/commits/${queueHead}/status`, statuses);

  await assert.rejects(
    () =>
      publishMergeGroupGate(reader, {
        ...options,
        activeControlRunUrl: undefined,
        publish: async () => {
          throw new Error("must not publish");
        },
      }),
    /does not cover the queued commit/
  );
});
