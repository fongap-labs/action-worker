import { describe, test } from "node:test";
import assert from "node:assert";
import { evaluateGate } from "../scripts/governance-gate.ts";

describe("Governance Gate", () => {
  test("evaluateGate returns scaffold result", () => {
    const result = evaluateGate({ repository: "o/a", source_sha: "a".repeat(40), target_branch: "main", operation: "merge", required_checks: [] });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes("Gate evaluation requires CI evidence"));
  });
});
