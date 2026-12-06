import assert from "node:assert";
import { describe, test } from "node:test";
import {
  analyzeFailure,
  buildRecoveryPlan,
  diagnoseFailure,
} from "../scripts/governance-failure-recovery.ts";

describe("Governance Failure Recovery", () => {
  test("Extracts error signatures", () => {
    const fingerprint = analyzeFailure("line1\nError: something went wrong\nline3\nFail: bad\n");
    assert.ok(fingerprint.error_signature.includes("Error:"));
    assert.ok(fingerprint.error_signature.includes("Fail:"));
    assert.strictEqual(fingerprint.occurrence_count, 1);
  });

  test("Matches known failures", () => {
    const permission = diagnoseFailure({
      workflow: "",
      job: "",
      step: "",
      error_signature: "Permission denied",
      occurrence_count: 1,
    })[0];
    assert.strictEqual(permission?.type, "fix_permission");
  });

  test("Limits recovery retries", () => {
    const fingerprint = {
      workflow: "",
      job: "",
      step: "",
      error_signature: "timeout",
      occurrence_count: 1,
    };
    const plan = buildRecoveryPlan(fingerprint);
    assert.strictEqual(plan.max_retries, 3);
    assert.strictEqual(plan.backoff_base_ms, 30_000);
    assert.strictEqual(plan.actions.length, 1);
  });
});
