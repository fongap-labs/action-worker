import { describe, test } from "node:test";
import assert from "node:assert";
import {
  buildSchedulerInput,
  scheduleOperation,
} from "../scripts/governance-operation-scheduler.ts";

describe("Governance Operation Scheduler", () => {
  test("schedules CI operation", () => {
    const input = buildSchedulerInput({ request_id: "r1", repository: "o/a", operation: "ci", source_sha: "a".repeat(40) });
    const output = scheduleOperation(input);
    assert.strictEqual(output.request_id, "r1");
    assert.strictEqual(output.jobs.length, 1);
    assert.strictEqual(output.jobs[0].runner_profile, "ubuntu-24.04");
    assert.strictEqual(output.concurrency_group, "governance-o/a-ci");
    assert.ok(output.deduplication_key.includes("o/a"));
  });

  test("schedules deploy with production environment", () => {
    const input = buildSchedulerInput({ request_id: "r2", repository: "o/b", operation: "deploy", source_sha: "b".repeat(40), priority: "high" });
    const output = scheduleOperation(input);
    assert.strictEqual(output.jobs[0].environment, "production");
    assert.strictEqual(output.jobs[0].timeout_minutes, 60);
  });
});