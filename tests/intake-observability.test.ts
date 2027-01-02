import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  observedRunHistory, readScheduleHistory, oldestObservedAge, privatePollerObservation,
  observedWeeklyCi, readWeeklyControllerCi, reportScheduleHistory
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

function ciRun(id: number, age: number, head: string, overrides: object = {}) {
  return run(id, age, true, {
    path: ".github/workflows/validate-ci.yml", event: "pull_request", head_sha: head,
    updated_at: new Date(now - age * hour + 60_000).toISOString(), ...overrides,
  });
}

test("weekly observations distinguish source-head repeats from verified duplicate runs", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  const sample = [ciRun(1, 5, a, { conclusion: "failure" }), ciRun(2, 4, a),
    ciRun(3, 3, b, { run_attempt: 2 }), ciRun(4, 2, c),
    ciRun(5, 1, "d".repeat(40), { status: "in_progress", conclusion: null })];
  const result = observedWeeklyCi(sample, repository, now, true)!;
  assert.equal(result.coverage, "COMPLETE");
  assert.equal(result.observed_pr_runs, 5);
  assert.equal(result.observed_source_heads, 4);
  assert.deepEqual(result.first_observed_head_attempt1, { passed: 1, eligible: 2, unknown: 2, percentage: 50 });
  assert.equal(result.additional_runs_same_head, 1);
  assert.equal(result.exact_duplicate_rate, null);
  assert.equal(result.actual_pr_first_pass_rate, null);
  assert.equal(result.observed_rerun_attempts, 1);
  assert.equal(result.average_completed_attempt1_ms, 59000);
  assert.equal(result.duration_sample_size, 3);
  assert.equal(result.ai_tokens, null);
  assert.equal(observedWeeklyCi([sample[0], sample[0]], repository, now, true)?.coverage, "PARTIAL");
  assert.equal(observedWeeklyCi([sample[0], { ...sample[0], conclusion: "success" }], repository, now, true), null);
  assert.equal(observedWeeklyCi([ciRun(6, 170, a)], repository, now, true)?.coverage, "PARTIAL");
});

test("weekly read paginates real run inventory, never counts missing pages as full coverage", async () => {
  const runs = Array.from({ length: 101 }, (_, i) => ciRun(i + 1, 3, "a".repeat(40)));
  const paths: string[] = [];
  const result = await readWeeklyControllerCi({ async get(path) {
    paths.push(path);
    if (path === `repos/${repository}`) return { full_name: repository, size: 1234 };
    return { total_count: 101, workflow_runs: path.endsWith("page=1") ? runs.slice(0, 100) : runs.slice(100) };
  } }, repository, now);
  assert.equal(result?.coverage, "COMPLETE");
  assert.equal(result?.observed_pr_runs, 101);
  assert.equal(result?.github_repository_size_kib, 1234);
  assert.equal(paths.length, 3);
  assert.match(paths[0]!, /validate-ci\.yml\/runs\?event=pull_request&created=.*&per_page=100&page=1$/);
  const partial = await readWeeklyControllerCi({ async get(path) {
    if (path.endsWith("page=1")) return { total_count: 101, workflow_runs: runs.slice(0, 100) };
    throw new Error("unavailable");
  } }, repository, now);
  assert.equal(partial?.coverage, "PARTIAL");
  assert.equal(partial?.observed_pr_runs, 100);
  assert.equal(partial?.github_repository_size_kib, null);
  assert.equal(await readWeeklyControllerCi({ async get() { assert.fail("invalid scope"); } }, "../private", now), null);
  let pages = 0;
  const capped = await readWeeklyControllerCi({ async get(path) {
    if (path === `repos/${repository}`) return { full_name: repository, size: 1234 };
    const start = pages++ * 100;
    return { total_count: 1000, workflow_runs: Array.from({ length: 100 }, (_, i) => ciRun(start + i + 1, 3, "a".repeat(40))) };
  } }, repository, now);
  assert.equal(pages, 10);
  assert.equal(capped?.coverage, "PARTIAL"); // The filtered API search cap may hide additional runs.
});

test("weekly observation uses the existing scheduled intake and read token only on its weekly cron", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "ci-weekly-observation-"));
  const event = join(folder, "event.json");
  const summary = join(folder, "summary.md");
  const controller = "fongap-labs/action-worker";
  const keys = ["GITHUB_EVENT_NAME", "GITHUB_EVENT_PATH", "GITHUB_RUN_ID", "GITHUB_STEP_SUMMARY"] as const;
  const prior = keys.map((key) => process.env[key]);
  const paths: string[] = [];
  const timestamp = new Date(Date.now() - hour).toISOString();
  const observed = { id: 42, repository: { full_name: controller }, created_at: timestamp,
    run_started_at: timestamp, updated_at: timestamp, run_attempt: 1, status: "completed", conclusion: "success" };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    paths.push(url);
    if (url.includes("/workflows/intake.yml/runs")) return Response.json({ workflow_runs: [
      { ...observed, event: "schedule", path: ".github/workflows/intake.yml" },
    ] });
    if (url.includes("/workflows/validate-ci.yml/runs")) return Response.json({ total_count: 1, workflow_runs: [
      { ...observed, event: "pull_request", path: ".github/workflows/validate-ci.yml", head_sha: "a".repeat(40) },
    ] });
    return Response.json({ full_name: controller, size: 1234 });
  });
  try {
    process.env.GITHUB_EVENT_NAME = "schedule";
    process.env.GITHUB_EVENT_PATH = event;
    process.env.GITHUB_RUN_ID = "42";
    process.env.GITHUB_STEP_SUMMARY = summary;
    writeFileSync(event, JSON.stringify({ schedule: "17 * * * *" }));
    await reportScheduleHistory("intake.yml", controller, "https://api.github.com", "test-token");
    assert.equal(paths.length, 1);
    assert.doesNotMatch(readFileSync(summary, "utf8"), /trailing seven-day observation/);
    writeFileSync(event, JSON.stringify({ schedule: "17 3 * * 1" }));
    await reportScheduleHistory("intake.yml", controller, "https://api.github.com", "test-token");
    assert.equal(paths.length, 4);
    const result = readFileSync(summary, "utf8");
    assert.match(result, /First observed head, attempt 1: 1\/1 passed/);
    assert.match(result, /GitHub repository size: 1234 KiB/);
    assert.match(result, /not verified duplicates/);
  } finally {
    for (const [index, key] of keys.entries()) {
      if (prior[index] === undefined) delete process.env[key];
      else process.env[key] = prior[index];
    }
    rmSync(folder, { recursive: true, force: true });
  }
});
