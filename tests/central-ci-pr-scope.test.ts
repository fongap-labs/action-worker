import assert from "node:assert/strict";
import { test } from "node:test";
import { isCurrentCentralCiPrScope } from "../scripts/central-ci-pr-scope.ts";

const headSha = "a".repeat(40);
const managedBranches = ["main", "dev", "next"];

function pullRequest(overrides: Record<string, unknown> = {}) {
  return {
    state: "open",
    base: { ref: "main" },
    head: { ref: "codex/bridge-sync", sha: headSha },
    ...overrides,
  };
}

test("current CI scope accepts an unmanaged PR head targeting a managed branch", () => {
  assert.equal(
    isCurrentCentralCiPrScope(
      pullRequest(),
      headSha,
      "main",
      managedBranches
    ),
    true
  );
});

test("current CI scope rejects stale, closed, malformed, and managed PR heads", () => {
  assert.equal(
    isCurrentCentralCiPrScope(pullRequest({ state: "closed" }), headSha, "main", managedBranches),
    false
  );
  assert.equal(
    isCurrentCentralCiPrScope(
      pullRequest({ base: { ref: "dev" } }),
      headSha,
      "main",
      managedBranches
    ),
    false
  );
  assert.equal(
    isCurrentCentralCiPrScope(
      pullRequest({ head: { ref: "codex/bridge-sync", sha: "b".repeat(40) } }),
      headSha,
      "main",
      managedBranches
    ),
    false
  );
  assert.equal(
    isCurrentCentralCiPrScope(
      pullRequest({ head: { ref: "dev", sha: headSha } }),
      headSha,
      "main",
      managedBranches
    ),
    false
  );
  assert.equal(
    isCurrentCentralCiPrScope(
      pullRequest({ head: { ref: "", sha: headSha } }),
      headSha,
      "main",
      managedBranches
    ),
    false
  );
});
