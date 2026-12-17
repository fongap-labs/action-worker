import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completeQueuedMerge,
  queuePollDelayMs,
  queueValidationAttempts,
  queueValidationDelayMs,
} from "../scripts/merge-queue-execution.ts";

test("public queue polling starts quickly and backs off", () => {
  assert.deepEqual([0, 1, 2, 3, 30].map((attempt) => queuePollDelayMs(false, attempt, false)),
    [5_000, 10_000, 20_000, 60_000, 60_000]);
  assert.equal(queuePollDelayMs(true, 0, false), queueValidationDelayMs);
  assert.equal(queuePollDelayMs(true, 20, true), 5_000);
  // Even with the initial fast checks and a post-approval check, the window covers 30 minutes.
  assert.ok((queueValidationAttempts - 2) * queueValidationDelayMs + 5_000 >= 30 * 60_000);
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
