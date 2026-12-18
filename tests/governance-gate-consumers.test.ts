import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { governedBranches } from "../scripts/branch-publication-policy.ts";
import { loadGateContract, requiredGateContexts } from "../scripts/governance-gate-contract.ts";

test("PR gate consumers read display names from the declared contract", () => {
  const contract = loadGateContract();
  const contexts = [
    ...new Set(
      governedBranches().flatMap((record) =>
        requiredGateContexts(contract, record.repository, record.branch)
      )
    ),
  ];
  assert.ok(contexts.length > 0);
  for (const file of [
    "scripts/set-pr-status.ts",
    "scripts/auto-merge-pr.ts",
    ]) {
    const source = readFileSync(file, "utf8");
    for (const context of contexts) {
      assert.equal(
        source.includes(`"${context}"`),
        false,
        `${file} embeds a configured status context`
      );
    }
  }
});
