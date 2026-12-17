import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeQueueIntakeAfterEnqueue } from "../scripts/merge-queue-execution.ts";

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
