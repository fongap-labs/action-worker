import assert from "node:assert/strict";
import test from "node:test";
import {
  isProtectedBranch,
  mergedDevReceipt,
  parseBranchPruneManifest,
} from "../scripts/prune-stale-branches.ts";

test("branch pruner always preserves managed, default and legacy branches", () => {
  assert.equal(isProtectedBranch("main", "main"), true);
  assert.equal(isProtectedBranch("dev", "main"), true);
  assert.equal(isProtectedBranch("next", "main"), true);
  assert.equal(isProtectedBranch("gh-readonly-queue/main/pr-7-example", "main"), true);
  assert.equal(isProtectedBranch("aw-transfer/dev/103/42", "main"), true);
  assert.equal(isProtectedBranch("main", "dev"), true);
  assert.equal(isProtectedBranch("legacy/v1.0.0", "main"), true);
  assert.equal(isProtectedBranch("legacy/v0.2.x", "main"), true);
  assert.equal(isProtectedBranch("fix/example", "main"), false);
});

test("branch prune manifest is exact and cannot target protected branches", () => {
  assert.deepEqual(
    parseBranchPruneManifest(
      JSON.stringify({
        schema_version: "1",
        superseded_branches: ["refactor/old-path"],
      }),
      "main"
    ),
    {
      schema_version: "1",
      superseded_branches: ["refactor/old-path"],
    }
  );
  assert.throws(() =>
    parseBranchPruneManifest(
      JSON.stringify({
        schema_version: "1",
        superseded_branches: ["main"],
      }),
      "main"
    )
  );
  assert.throws(() =>
    parseBranchPruneManifest(
      JSON.stringify({
        schema_version: "1",
        superseded_branches: ["legacy/v1.0.0"],
      }),
      "main"
    )
  );
});

test("a source manifest cannot supersede dev even when it is identical to main", () => {
  assert.throws(() =>
    parseBranchPruneManifest(
      JSON.stringify({ schema_version: "1", superseded_branches: ["dev"] }),
      "main"
    )
  );
});

test("dev pruning requires a merged PR for the exact repository and branch head", () => {
  const repository = "example/repo";
  const branch = "chore/example";
  const headSha = "a".repeat(40);
  const mergeSha = "b".repeat(40);
  const pull = {
    head: { ref: branch, sha: headSha, repo: { full_name: repository } },
    base: { ref: "dev", repo: { full_name: repository } },
    merged_at: "2026-12-01T00:00:00Z",
    merge_commit_sha: mergeSha,
  };
  assert.equal(mergedDevReceipt([pull], repository, branch, headSha), mergeSha);
  assert.equal(mergedDevReceipt([pull], repository, branch, "c".repeat(40)), undefined);
  assert.equal(
    mergedDevReceipt([{ ...pull, merged_at: null }], repository, branch, headSha),
    undefined
  );
  assert.equal(
    mergedDevReceipt(
      [{ ...pull, base: { ...pull.base, ref: "main" } }],
      repository,
      branch,
      headSha
    ),
    undefined
  );
  assert.equal(
    mergedDevReceipt(
      [{ ...pull, head: { ...pull.head, repo: { full_name: "other/repo" } } }],
      repository,
      branch,
      headSha
    ),
    undefined
  );
});
