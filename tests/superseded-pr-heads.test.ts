import assert from "node:assert/strict";
import { test } from "node:test";
import { supersededHeadShas } from "../scripts/superseded-pr-heads.ts";

const CONTROL = "fongap-labs/action-worker";
const OLD_HEAD = "a".repeat(40);
const BASE_PARENT = "b".repeat(40);
const TIP = "c".repeat(40);
const HEAD = "d".repeat(40);
const status = {
  context: "custom CI Evidence",
  state: "pending",
  target_url: `https://github.com/${CONTROL}/actions/runs/42`,
};

function discover({
  commits = [OLD_HEAD, HEAD],
  statuses = [status] as unknown,
  relation = "diverged",
  signed = true,
  calls = [] as string[],
} = {}) {
  return supersededHeadShas({
    commits,
    headSha: HEAD,
    repository: "org/product",
    targetBranch: "custom",
    ciContext: status.context,
    controlRepository: CONTROL,
    attest: (_item, sha, context) =>
      signed && commits.includes(sha) && context === status.context,
    reader: {
      async get(path) {
        calls.push(path);
        if (path.endsWith("/status")) return { statuses };
        if (path.endsWith("/branches/custom")) return { commit: { sha: TIP } };
        if (path.endsWith(`/compare/${TIP}...${BASE_PARENT}`)) return { status: "behind" };
        assert.equal(path, `repos/org/product/compare/${TIP}...${OLD_HEAD}`);
        return { status: relation };
      },
    },
  });
}

test("only signed pending CI on PR-only commits can cancel, once per head", async () => {
  for (const relation of ["ahead", "diverged"]) {
    const calls: string[] = [];
    assert.deepEqual(await discover({
      commits: [BASE_PARENT, OLD_HEAD, OLD_HEAD, TIP, HEAD], relation, calls,
    }), [OLD_HEAD]);
    assert.equal(calls.filter((path) => path.endsWith("/status")).length, 3);
  }
  for (const relation of ["behind", "identical", ""]) {
    assert.deepEqual(await discover({ relation }), []);
  }
});

test("terminal CI and unrelated pending gates need no branch or comparison requests", async () => {
  for (const state of ["success", "failure", "error", ""]) {
    const calls: string[] = [];
    const statuses = [
      { ...status, state },
      ...["PR Governance", "custom PR Governance", "custom validate-merge", "main CI Evidence"]
        .map((context) => ({ ...status, context })),
    ];
    assert.deepEqual(await discover({ statuses, calls }), []);
    assert.deepEqual(calls, [`repos/org/product/commits/${OLD_HEAD}/status`]);
  }
});

test("untrusted or malformed statuses cannot schedule cancellation", async () => {
  assert.deepEqual(await discover({ signed: false }), []);
  for (const target_url of [
    "https://example.com/actions/runs/42",
    "https://github.com/fongap-labs/other/actions/runs/42",
    `https://github.com/${CONTROL}/actions/runs/not-a-number`,
    "",
  ]) {
    assert.deepEqual(await discover({ statuses: [{ ...status, target_url }] }), []);
  }
  for (const statuses of [[], "invalid", [null]]) assert.deepEqual(await discover({ statuses }), []);
});

test("stale or truncated PR commit lists cannot cancel newer work", async () => {
  const calls: string[] = [];
  for (const commits of [[HEAD, OLD_HEAD], [OLD_HEAD], [], [HEAD]]) {
    assert.deepEqual(await discover({ commits, calls }), []);
  }
  assert.deepEqual(calls, []);
});
