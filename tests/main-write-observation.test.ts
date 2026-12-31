import assert from "node:assert/strict";
import test from "node:test";
import { auditObservation, publicAuditSummary } from "../scripts/audit-main-writes.ts";

test("repository rejection remains visible when orchestration succeeds without leaking identities", () => {
  const results = [
    { repository: "private/example", main_sha: "a".repeat(40), state: "failure" as const, detail: "private diagnostic" },
    { repository: "public/example", main_sha: "b".repeat(40), state: "success" as const, detail: "verified" },
  ];
  const observation = auditObservation(results);
  assert.deepEqual(observation, { verified: 1, rejected: 1, pending: 0, status: "FAIL" });
  assert.doesNotMatch(JSON.stringify(observation), /private|diagnostic|aaaa/);
  assert.match(publicAuditSummary(results, new Set(["public/example"])).join("\n"), /Repository audit status: FAIL/);
});

test("pending evidence blocks the audit verdict and an empty scope does not pass", () => {
  assert.equal(auditObservation([]).status, "BLOCKED");
  assert.equal(auditObservation([{ repository: "r", main_sha: "", state: "pending", detail: "" }]).status, "BLOCKED");
  assert.equal(auditObservation([{ repository: "r", main_sha: "", state: "success", detail: "" }]).status, "PASS");
});
