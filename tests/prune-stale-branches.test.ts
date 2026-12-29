import assert from "node:assert/strict";
import test from "node:test";
import {
  isProtectedBranch,
  explicitlySupersededHead,
  mergedManagedReceipt,
  parseBranchPruneManifest,
} from "../scripts/prune-stale-branches.ts";

test("branch pruner always preserves managed, default and legacy branches", () => {
  assert.equal(isProtectedBranch("main", "main"), true);
  assert.equal(isProtectedBranch("dev", "main"), false);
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

test("a source manifest cannot supersede a managed branch", () => {
  assert.throws(() =>
    parseBranchPruneManifest(
      JSON.stringify({ schema_version: "1", superseded_branches: ["next"] }),
      "main"
    )
  );
});

test("source pruning requires a merged PR for the exact repository and branch head", () => {
  const repository = "fongap-labs/action-worker";
  const branch = "chore/example";
  const headSha = "a".repeat(40);
  const mergeSha = "b".repeat(40);
  const pull = {
    head: { ref: branch, sha: headSha, repo: { full_name: repository } },
    base: { ref: "main", repo: { full_name: repository } },
    merged_at: "2026-12-01T00:00:00Z",
    merge_commit_sha: mergeSha,
  };
  assert.equal(mergedManagedReceipt([pull], repository, branch, headSha), mergeSha);
  assert.equal(mergedManagedReceipt([pull], repository, branch, "c".repeat(40)), undefined);
  assert.equal(
    mergedManagedReceipt([{ ...pull, merged_at: null }], repository, branch, headSha),
    undefined
  );
  assert.equal(
    mergedManagedReceipt(
      [{ ...pull, base: { ...pull.base, ref: "next" } }],
      repository,
      branch,
      headSha
    ),
    undefined
  );
  assert.equal(
    mergedManagedReceipt(
      [{ ...pull, head: { ...pull.head, repo: { full_name: "other/repo" } } }],
      repository,
      branch,
      headSha
    ),
    undefined
  );
});


test("exact superseded branch approvals preserve new heads and protect runtime state",()=>{
  const branch="fix/obsolete";
  const head="a".repeat(40);
  const manifest=parseBranchPruneManifest(JSON.stringify({schema_version:"2",superseded_branches:[{branch,head_sha:head}]}),"main");
  assert.equal(explicitlySupersededHead(manifest,branch,head),"approved");
  assert.equal(explicitlySupersededHead(manifest,branch,"b".repeat(40)),"changed");
  assert.equal(explicitlySupersededHead(manifest,"fix/other",head),"absent");
  for(const forbidden of ["main","aw-state","engine/dsh","legacy/v0.1.0"]){
    assert.throws(()=>parseBranchPruneManifest(JSON.stringify({schema_version:"2",superseded_branches:[{branch:forbidden,head_sha:head}]}),"main"));
  }
  assert.throws(()=>parseBranchPruneManifest(JSON.stringify({schema_version:"2",superseded_branches:[{branch,head_sha:"bad"}]}),"main"));
  assert.throws(()=>parseBranchPruneManifest(JSON.stringify({schema_version:"2",superseded_branches:[{branch,head_sha:head},{branch,head_sha:head}]}),"main"));
});
