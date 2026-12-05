import { describe, test } from "node:test";
import assert from "node:assert";
import {
  analyzeFailure,
  diagnoseFailure,
  buildRecoveryPlan,
} from "../scripts/governance-failure-recovery.ts";

describe("Governance Failure Recovery", () => {
  test("analyzeFailure extracts error signature", () => {
    const fingerprint = analyzeFailure("line1\nError: something went wrong\nline3\nFail: bad\n");
    assert.ok(fingerprint.error_signature.includes("Error:"));
    assert.ok(fingerprint.error_signature.includes("Fail:"));
    assert.strictEqual(fingerprint.occurrence_count, 1);
  });

  test("diagnoseFailure matches known patterns", () => {
    assert.strictEqual(diagnoseFailure({ workflow: "", job: "", step: "", error_signature: "npm ERR! code E404", occurrence_count: 1 }).length, 1);
    assert.strictEqual(diagnoseFailure({ workflow: "", job: "", step: "", error_signature: "Permission denied", occurrence_count: 1 })[0].type, "fix_permission");
    assert.strictEqual(diagnoseFailure({ workflow: "", job: "", step: "", error_signature: "Operation timeout", occurrence_count: 1 })[0].type, "retry");
    assert.strictEqual(diagnoseFailure({ workflow: "", job: "", step: "", error_signature: "ENOENT: no such file", occurrence_count: 1 })[0].type, "fix_dependency");
  });

  test("buildRecoveryPlan limits retries", () => {
    const fingerprint = { workflow: "", job: "", step: "", error_signature: "timeout", occurrence_count: 1 };
    const plan = buildRecoveryPlan(fingerprint);
    assert.strictEqual(plan.max_retries, 3);
    assert.strictEqual(plan.backoff_base_ms, 30_000);
    assert.strictEqual(plan.actions.length, 1);
  });
});