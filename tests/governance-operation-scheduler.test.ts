import assert from "node:assert";
import { describe, test } from "node:test";
import type { ExecutionJob } from "../scripts/execution-contract.ts";
import {
  buildSchedulerInput,
  scheduleOperation,
} from "../scripts/governance-operation-scheduler.ts";

const manifest = {
  schema_version: "1",
  operations: {
    ci: {
      jobs: [
        {
          id: "linux",
          runner_profile: "linux-standard",
          command: ["node", "{target_root}/scripts/ci.mjs"],
          timeout_minutes: 30,
          capability_requests: ["source.read"],
        },
      ],
    },
    deploy: {
      jobs: [
        {
          id: "deploy",
          runner_profile: "linux-standard",
          command: ["node", "{target_root}/scripts/deploy.mjs"],
          timeout_minutes: 60,
          capability_requests: ["deploy.production"],
        },
      ],
    },
  },
};

function job(output: { jobs: ExecutionJob[] }, index = 0): ExecutionJob {
  const selected = output.jobs[index];
  if (!selected) throw new Error("Test fixture did not declare a job.");
  return selected;
}

describe("Governance Operation Scheduler", () => {
  test("schedules CI operation", () => {
    const input = buildSchedulerInput({
      request_id: "r1",
      repository: "o/a",
      operation: "ci",
      source_sha: "a".repeat(40),
      schema_version: "1",
    });
    const output = scheduleOperation(input, manifest);
    assert.strictEqual(output.request_id, "r1");
    assert.strictEqual(output.jobs.length, 1);
    assert.strictEqual(job(output).runner_profile, "linux-standard");
    assert.match(output.concurrency_group, /^governance-[a-f0-9]{32}$/);
    assert.match(output.deduplication_key, /^[a-f0-9]{64}$/);
  });

  test("schedules deploy from the manifest", () => {
    const input = buildSchedulerInput({
      request_id: "r2",
      repository: "o/b",
      operation: "deploy",
      source_sha: "b".repeat(40),
      priority: "high",
      schema_version: "1",
    });
    const output = scheduleOperation(input, manifest);
    assert.strictEqual(job(output).timeout_minutes, 60);
    assert.deepStrictEqual(job(output).capability_requests, ["deploy.production"]);
  });
});
