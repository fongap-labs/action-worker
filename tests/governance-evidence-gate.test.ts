import assert from "node:assert";
import { describe, test } from "node:test";
import { evaluateGate } from "../scripts/governance-evidence-gate.ts";
import { parseGateContract } from "../scripts/governance-gate-contract.ts";

const contract = parseGateContract({
  schema_version: 1,
  status_contexts: {
    pr_governance: "PR Governance",
    ci_evidence: "CI Evidence",
    merge_validation: "validate-merge",
  },
  dev_status_contexts: {
    pr_governance: "Dev PR Governance",
    ci_evidence: "Dev CI Evidence",
    merge_validation: "validate-merge-dev",
  },
  next_status_contexts: {
    pr_governance: "Next PR Governance",
    ci_evidence: "Next CI Evidence",
    merge_validation: "validate-merge-next",
  },
  trusted_workflows: {
    ci_evidence: [".github/workflows/validate-ci.yml"],
    ci_failure: [".github/workflows/central-ci-dispatch.yml"],
    pr_governance: [".github/workflows/handle-pr-dispatch.yml"],
    main_write_guard: [".github/workflows/main-write-guard.yml"],
  },
  advisory: { merge_blocked_label: "merge-blocked" },
});

const reader = {
  async get() {
    return {
      state: "success",
      statuses: [],
    };
  },
};

describe("Governance Evidence Gate", () => {
  test("evaluateGate fails closed without CI evidence", async () => {
    const result = await evaluateGate(contract, reader, {
      repository: "o/a",
      source_sha: "a".repeat(40),
      target_branch: "main",
      operation: "merge",
    });
    assert.strictEqual(result.allowed, false);
    assert.ok(result.reason.includes("Missing or invalid CI evidence"));
  });
});
