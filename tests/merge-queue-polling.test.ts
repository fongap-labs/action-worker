import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completeQueuedMerge,
  queuePollDelayMs,
  queueValidationAttempts,
  queueValidationDelayMs,
  wakeQueueIntakeAfterEnqueue,
} from "../scripts/merge-queue-execution.ts";

test("public queue polling starts quickly and backs off", () => {
  assert.deepEqual([0, 1, 2, 3, 30].map((attempt) => queuePollDelayMs(false, attempt, false)),
    [5_000, 10_000, 20_000, 60_000, 60_000]);
  assert.equal(queuePollDelayMs(true, 0, false), queueValidationDelayMs);
  assert.equal(queuePollDelayMs(true, 20, true), 5_000);
  // Even with the initial fast checks and a post-approval check, the window covers 30 minutes.
  assert.ok((queueValidationAttempts - 2) * queueValidationDelayMs + 5_000 >= 30 * 60_000);
});

test("enqueue wake-up is bounded and only notifies once the queue ref exists", async () => {
  let reads = 0;
  let wakes = 0;
  const waits: number[] = [];
  const found = await wakeQueueIntakeAfterEnqueue(
    async () => {
      reads += 1;
      return reads < 3 ? [] : [{ headRef: "refs/heads/gh-readonly-queue/main/pr-1-abc" }];
    },
    async () => {
      wakes += 1;
    },
    async (delay) => {
      waits.push(delay);
    },
    5,
    3_000
  );
  assert.equal(found, true);
  assert.equal(reads, 3);
  assert.equal(wakes, 1);
  assert.deepEqual(waits, [3_000, 3_000]);

  let missingWakes = 0;
  const never = await wakeQueueIntakeAfterEnqueue(
    async () => [],
    async () => {
      missingWakes += 1;
    },
    async () => {},
    3,
    1_000
  );
  assert.equal(never, false);
  assert.equal(missingWakes, 0);
});

test("only a newly approved queue entry gets the fast merge check", async () => {
  const waits: [number, boolean][] = [];
  let entry = "first";
  let merged = false;
  const result = await completeQueuedMerge({
    entry: async () => entry,
    enqueue: async () => { throw new Error("already queued"); },
    runs: async () => [entry],
    approve: async (run) => run === entry && entry === "second",
    result: async () => merged ? { merged: true, sha: "merged" } : undefined,
    wait: async (attempt, justApproved) => {
      waits.push([attempt, justApproved]);
      if (attempt === 0) entry = "second";
      if (attempt === 2) merged = true;
    },
  }, 4);
  assert.equal(result.sha, "merged");
  assert.deepEqual(waits, [[0, false], [1, true], [2, false]]);
});
