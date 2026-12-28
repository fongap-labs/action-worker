import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { resolveCompletedMergeNoop } from "../scripts/auto-merge-pr.ts";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";

const repository = "fongap-labs/delta";
const branch = repositoryBranches(repository).find((entry) => entry.ciOnly);
assert.ok(branch);
const targetBranch = branch.branch;
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const mergeSha = "c".repeat(40);
const treeSha = "d".repeat(40);
const laterSha = "e".repeat(40);
const number = 563;
const governanceRunUrl = "https://github.com/fongap-labs/action-worker/actions/runs/52337345408";
const identity = { repository, targetBranch, headSha, baseSha, prNumber: number, governanceRunUrl };

function mergedPull() {
  return {
    number,
    state: "closed",
    merged: true,
    merged_at: "2026-12-28T16:31:27Z",
    merge_commit_sha: mergeSha,
    base: { sha: baseSha, ref: targetBranch, repo: { full_name: repository } },
    head: { sha: headSha, ref: "fix/candidate", repo: { full_name: repository } },
  };
}

function snapshot(branchSha = mergeSha) {
  const prefix = `repos/${repository}`;
  const mergePath = `${prefix}/git/commits/${mergeSha}`;
  const headPath = `${prefix}/git/commits/${headSha}`;
  const branchPath = `${prefix}/branches/${encodeURIComponent(targetBranch)}`;
  const comparePath = `${prefix}/compare/${mergeSha}...${branchSha}`;
  const facts = new Map<string, unknown>([
    [mergePath, { sha: mergeSha, tree: { sha: treeSha }, parents: [{ sha: baseSha }] }],
    [headPath, { sha: headSha, tree: { sha: treeSha } }],
    [branchPath, { name: targetBranch, commit: { sha: branchSha } }],
    [comparePath, { status: "ahead", base_commit: { sha: mergeSha }, merge_base_commit: { sha: mergeSha } }],
  ]);
  const reads: string[] = [];
  return {
    facts, reads, mergePath, headPath, branchPath, comparePath,
    reader: {
      async get(path: string) {
        reads.push(path);
        assert.ok(facts.has(path), `unexpected read: ${path}`);
        return facts.get(path);
      },
    },
  };
}

test("exact already-squashed CI-only PR returns a read-only skip, not a fresh approval", async () => {
  const view = snapshot();
  assert.equal(await resolveCompletedMergeNoop(view.reader, mergedPull(), identity), "SKIPPED_ALREADY_MERGED");
  assert.deepEqual(view.reads, [view.mergePath, view.headPath, view.branchPath]);
  // The actual operational caller returns before status lookup and every merge/write path.
  const source = readFileSync(new URL("../scripts/auto-merge-pr.ts", import.meta.url), "utf8");
  const main = source.slice(source.indexOf("async function main()"));
  assert.match(main, /if \(completedNoop\) \{[\s\S]*?return;\s*\}\s*const statuses = await getGithubJson/);
});

test("strict no-op accepts a later target only if its history includes the exact merge", async () => {
  const view = snapshot(laterSha);
  assert.equal(await resolveCompletedMergeNoop(view.reader, mergedPull(), identity), "SKIPPED_ALREADY_MERGED");
  assert.equal(view.reads.at(-1), view.comparePath);
  view.facts.set(view.comparePath, {
    status: "diverged", base_commit: { sha: mergeSha }, merge_base_commit: { sha: baseSha },
  });
  assert.equal(await resolveCompletedMergeNoop(view.reader, mergedPull(), identity), undefined);
});

test("open, unmerged, mismatched and reserved identities remain on the original fail-closed gate", async () => {
  const original = mergedPull();
  const invalid = [
    { ...original, state: "open" },
    { ...original, merged: false },
    { ...original, merged_at: null },
    { ...original, number: number + 1 },
    { ...original, merge_commit_sha: null },
    { ...original, merge_commit_sha: baseSha },
    { ...original, head: { ...original.head, sha: laterSha } },
    { ...original, head: { ...original.head, ref: "aw-transfer/fake" } },
    { ...original, head: { ...original.head, repo: { full_name: "other/repo" } } },
    { ...original, base: { ...original.base, sha: laterSha } },
    { ...original, base: { ...original.base, ref: "elsewhere" } },
    { ...original, base: { ...original.base, repo: { full_name: "other/repo" } } },
  ];
  for (const candidate of invalid) {
    const view = snapshot();
    assert.equal(await resolveCompletedMergeNoop(view.reader, candidate, identity), undefined);
    assert.deepEqual(view.reads, []);
  }
});

test("unrelated squash parent, tree or branch cannot convert a failure to a skip", async () => {
  for (const mutation of [
    (view: ReturnType<typeof snapshot>) => view.facts.set(view.mergePath, { sha: mergeSha, tree: { sha: treeSha }, parents: [{ sha: laterSha }] }),
    (view: ReturnType<typeof snapshot>) => view.facts.set(view.mergePath, { sha: laterSha, tree: { sha: treeSha }, parents: [{ sha: baseSha }] }),
    (view: ReturnType<typeof snapshot>) => view.facts.set(view.headPath, { sha: headSha, tree: { sha: laterSha } }),
    (view: ReturnType<typeof snapshot>) => view.facts.set(view.branchPath, { name: "unrelated", commit: { sha: mergeSha } }),
  ]) {
    const view = snapshot();
    mutation(view);
    assert.equal(await resolveCompletedMergeNoop(view.reader, mergedPull(), identity), undefined);
  }
  await assert.rejects(() => resolveCompletedMergeNoop({ get: async () => { throw new Error("read failed"); } }, mergedPull(), identity), /read failed/);
});
