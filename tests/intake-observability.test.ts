import assert from "node:assert/strict";
import { test } from "node:test";
import {
  observedRunHistory, readScheduleHistory, oldestObservedAge, privatePollerObservation
} from "../scripts/intake-observability.ts";

const repository = "example/control";
const workflow = "intake.yml";
const now = Date.parse("2026-12-29T02:00:00Z");
const hour = 3600000;

function run(id: number, age: number, successful = true, overrides: object = {}) {
  return {
    id,
    created_at: new Date(now - age * hour).toISOString(),
    run_started_at: new Date(now - age * hour + 1000).toISOString(),
    run_attempt: 1,
    path: `.github/workflows/${workflow}`,
    event: "schedule",
    repository: { full_name: repository },
    status: successful ? "completed" : "in_progress",
    conclusion: successful ? "success" : null,
    ...overrides,
  };
}

test("a healthy poll with four failed CI verdicts reports both facts, not zero CI failures", () => {
  const result = privatePollerObservation(4, 4, { failed: 4 }, 0, 0, 0);
  assert.equal(result.execution_health, "OK");
  assert.equal(result.operation_errors, 0);
  assert.equal(result.observed_states.failed, 4);
  assert.equal(result.coverage, "COMPLETE");
});

test("a dispatch exception differs from unknown evidence and unselected work", () => {
  const result = privatePollerObservation(8, 4, { pending: 1, failed: 1, passed: 1 }, 0, 2, 1);
  assert.equal(result.execution_health, "ERROR");
  assert.equal(result.unselected, 4);
  assert.equal(result.unobserved_selected, 1);
  assert.equal(result.source_candidates_skipped, 1);
  assert.equal(result.observed_states.failed, 1);
  assert.equal(result.coverage, "PARTIAL");
});

test("authorization blocks remain visible without manufacturing a CI verdict", () => {
  const result = privatePollerObservation(2, 2, { pending: 2 }, 2, 0, 1, 4);
  assert.equal(result.execution_health, "OK");
  assert.equal(result.source_candidates_skipped, 5);
  assert.equal(result.authorization_blocked, 4);
  assert.equal(result.observed_states.failed, 0);
  assert.equal(result.observed_states.passed, 0);
  assert.equal(result.coverage, "PARTIAL");
});

test("schedule history measures actual creation gaps, excluding unrelated workflows and non-scheduled events", () => {
  const result = observedRunHistory({ workflow_runs: [
    run(4, 0.5, false), run(3, 7),
    run(2, 10, true, { event: "push" }), run(1, 15),
    run(7, 2, true, { path: ".github/workflows/other.yml" }),
    run(8, 3, true, { repository: { full_name: "example/other" } }),
    run(9, -1),
    run(3, 7), // repeated evidence has no extra weight
  ] }, repository, workflow, 4, now);
  assert.equal(result?.observed_runs, 3);
  assert.equal(result?.previous_creation_gap_ms, 6.5 * hour);
  assert.equal(result?.median_creation_gap_ms, 7.25 * hour);
  assert.equal(result?.max_creation_gap_ms, 8 * hour);
  assert.equal(result?.last_successful_run_age_ms, 7 * hour);
  assert.equal(result?.current_queue_ms, 1000);
  assert.equal(Object.hasOwn(result!, "intended_slot_at"), false);
});

test("missing current run and rerun timestamps remain unknown rather than zero-delay proof", () => {
  const history = { workflow_runs: [run(1, 8), run(2, 1, false, { run_attempt: 2 })] };
  const missing = observedRunHistory(history, repository, workflow, 3, now);
  assert.equal(missing?.current_run_created_at, null);
  assert.equal(missing?.previous_creation_gap_ms, null);
  assert.equal(observedRunHistory(history, repository, workflow, 2, now)?.current_queue_ms, null);
  assert.equal(observedRunHistory({ workflow_runs: [run(1, 1), run(1, 2)] }, repository, workflow, 1, now), null);
});

test("bounded single workflow read does not invoke a dispatcher or retry unavailable data", async () => {
  const calls: string[] = [];
  const history = await readScheduleHistory({ async get(path) { calls.push(path); throw new Error("unavailable"); } }, repository, workflow, 4, now);
  assert.equal(history, null);
  assert.deepEqual(calls, ["repos/example/control/actions/workflows/intake.yml/runs?event=schedule&per_page=100"]);
  assert.equal(await readScheduleHistory({ async get() { assert.fail("invalid scope"); } }, repository, "../secret.yml", 4, now), null);
});

test("oldest persisted last-update age never fabricates creation time or an empty queue proof", () => {
  assert.deepEqual(oldestObservedAge([null, "invalid", new Date(now - 8 * hour).toISOString(), new Date(now - hour).toISOString(), new Date(now + hour).toISOString()], now),
    { oldest_age_ms: 8 * hour, unknown: 3 });
  assert.deepEqual(oldestObservedAge([], now), { oldest_age_ms: null, unknown: 0 });
});
