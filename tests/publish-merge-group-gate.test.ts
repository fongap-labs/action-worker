import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseQueueGateIdentity,
  publishMergeGroupGate,
} from "../scripts/publish-merge-group-gate.ts";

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
        repository: "fongap-labs/plugins",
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
          repository: "fongap-labs/plugins",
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
