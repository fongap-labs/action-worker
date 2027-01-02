// Advisory observations only: never authorization, an acceptance verdict, or a scheduler.
import { readFile } from "node:fs/promises";
import { getJsonString, GithubReader, isJsonRecord } from "./github-api.ts";
import { appendLines } from "./runtime-command.ts";

type ObservedRun = { id: number; created: number; started: number | null; successful: boolean };
type Reader = { get(path: string): Promise<unknown> };

export function observedRunHistory(
  value: unknown, repository: string, workflow: string, currentRun: number, now: number
) {
  if (!isJsonRecord(value) || !Array.isArray(value.workflow_runs) || !Number.isFinite(now)) return null;
  const runs = new Map<number, ObservedRun>();
  for (const item of value.workflow_runs.slice(0, 100)) {
    if (!isJsonRecord(item) || item.path !== `.github/workflows/${workflow}` ||
        item.event !== "schedule" || getJsonString(item.repository, "full_name") !== repository ||
        !Number.isSafeInteger(item.id) || Number(item.id) <= 0) continue;
    const id = Number(item.id);
    const created = Date.parse(getJsonString(item, "created_at"));
    const started = Date.parse(getJsonString(item, "run_started_at"));
    if (!Number.isFinite(created) || created > now) continue;
    const observed = {
      id, created,
      started: item.run_attempt === 1 && Number.isFinite(started) && started >= created && started <= now ? started : null,
      successful: item.status === "completed" && item.conclusion === "success",
    };
    // Duplicate IDs with conflicting facts invalidate the sample.
    if (runs.has(id) && JSON.stringify(runs.get(id)) !== JSON.stringify(observed)) return null;
    runs.set(id, observed);
  }
  const ordered = [...runs.values()].sort((a, b) => a.created - b.created);
  const current = runs.get(currentRun);
  const previous = current ? ordered.filter((run) => run.created < current.created).at(-1) : undefined;
  const gaps = ordered.slice(1).map((run, index) => run.created - ordered[index]!.created).sort((a,b) => a-b);
  const middle = Math.floor(gaps.length / 2);
  const successful = ordered.filter((run) => run.id !== currentRun && run.successful && (!current || run.created < current.created)).at(-1);
  return {
    observed_runs: ordered.length,
    // This is a bounded sample of actual creation times, not an inferred scheduled timestamp.
    current_run_created_at: current ? new Date(current.created).toISOString() : null,
    current_queue_ms: current?.started != null ? current.started - current.created : null,
    previous_creation_gap_ms: current && previous ? current.created - previous.created : null,
    median_creation_gap_ms: gaps.length ? (gaps.length % 2 ? gaps[middle]! : (gaps[middle-1]! + gaps[middle]!) / 2) : null,
    max_creation_gap_ms: gaps.at(-1) ?? null,
    last_successful_run_created_at: successful ? new Date(successful.created).toISOString() : null,
    last_successful_run_age_ms: successful ? now - successful.created : null,
  };
}

export async function readScheduleHistory(
  reader: Reader, repository: string, workflow: string, currentRun: number, now: number
) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      !/^[a-z0-9-]+\.yml$/.test(workflow) || !Number.isSafeInteger(currentRun) || currentRun < 1) return null;
  try {
    const response = await reader.get(`repos/${repository}/actions/workflows/${workflow}/runs?event=schedule&per_page=100`);
    return observedRunHistory(response, repository, workflow, currentRun, now);
  } catch {
    return null;
  }
}

const weekMs = 7 * 24 * 60 * 60 * 1000;
const weeklyPageLimit = 10; // GitHub filtered workflow-run listings cap at 1,000.

type WeeklyRun = {
  id: number; head: string; created: number; started: number; updated: number;
  attempt: number; status: string; conclusion: string;
};

/** Advisory PR-run observations, not merge evidence. The run listing does not
 * consistently identify the base/merge snapshot or even the PR number. */
export function observedWeeklyCi(runs: unknown[], repository: string, now: number, complete: boolean) {
  if (!Number.isFinite(now)) return null;
  const byId = new Map<number, WeeklyRun>();
  let valid = complete;
  for (const item of runs) {
    if (!isJsonRecord(item) || item.path !== ".github/workflows/validate-ci.yml" ||
        item.event !== "pull_request" || getJsonString(item.repository, "full_name") !== repository ||
        !Number.isSafeInteger(item.id) || Number(item.id) < 1 ||
        !Number.isSafeInteger(item.run_attempt) || Number(item.run_attempt) < 1 ||
        !/^[0-9a-f]{40}$/.test(getJsonString(item, "head_sha"))) {
      valid = false;
      continue;
    }
    const created = Date.parse(getJsonString(item, "created_at"));
    if (!Number.isFinite(created) || created < now - weekMs || created > now) {
      valid = false;
      continue;
    }
    const observed = {
      id: Number(item.id), head: getJsonString(item, "head_sha"), created,
      started: Date.parse(getJsonString(item, "run_started_at")),
      updated: Date.parse(getJsonString(item, "updated_at")), attempt: Number(item.run_attempt),
      status: getJsonString(item, "status"), conclusion: getJsonString(item, "conclusion"),
    };
    if (!observed.status || (observed.status === "completed" && !observed.conclusion)) {
      valid = false;
      continue;
    }
    if (byId.has(observed.id)) {
      if (JSON.stringify(byId.get(observed.id)) !== JSON.stringify(observed)) return null;
      valid = false; // Repeated pages cannot prove full coverage.
    }
    byId.set(observed.id, observed);
  }
  const ordered = [...byId.values()].sort((a, b) => a.created - b.created || a.id - b.id);
  const firstByHead = new Map<string, WeeklyRun>();
  for (const run of ordered) if (!firstByHead.has(run.head)) firstByHead.set(run.head, run);
  const terminal = (run: WeeklyRun) => run.attempt === 1 && run.status === "completed" &&
      (run.conclusion === "success" || run.conclusion === "failure");
  const firstObserved = [...firstByHead.values()].filter(terminal);
  const durations = ordered.filter((run) => terminal(run) && Number.isFinite(run.started) &&
      Number.isFinite(run.updated) && run.started >= run.created && run.updated >= run.started && run.updated <= now)
    .map((run) => run.updated - run.started);
  const passed = firstObserved.filter((run) => run.conclusion === "success").length;
  return {
    window_start: new Date(now - weekMs).toISOString(), window_end: new Date(now).toISOString(),
    coverage: valid ? "COMPLETE" : "PARTIAL", observed_pr_runs: ordered.length,
    observed_source_heads: firstByHead.size,
    first_observed_head_attempt1: { passed, eligible: firstObserved.length,
      unknown: firstByHead.size - firstObserved.length,
      percentage: firstObserved.length ? 100 * passed / firstObserved.length : null },
    additional_runs_same_head: ordered.length - firstByHead.size,
    observed_rerun_attempts: ordered.reduce((total, run) => total + run.attempt - 1, 0),
    average_completed_attempt1_ms: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
    duration_sample_size: durations.length,
    // A same-head run can legitimately use a changed base or execution plan.
    exact_duplicate_rate: null, actual_pr_first_pass_rate: null, automatic_repair_success_rate: null,
    billed_runner_minutes: null, ai_tokens: null, false_positive_rate: null, missing_evidence_rate: null,
  };
}

export async function readWeeklyControllerCi(reader: Reader, repository: string, now: number) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !Number.isFinite(now)) return null;
  const window = encodeURIComponent(`${new Date(now - weekMs).toISOString()}..${new Date(now).toISOString()}`);
  const runs: unknown[] = [];
  let expected: number | undefined;
  let stable = true;
  try {
    for (let page = 1; page <= weeklyPageLimit; page++) {
      const data = await reader.get(`repos/${repository}/actions/workflows/validate-ci.yml/runs?event=pull_request&created=${window}&per_page=100&page=${page}`);
      if (!isJsonRecord(data) || !Array.isArray(data.workflow_runs) || data.workflow_runs.length > 100 ||
          !Number.isSafeInteger(data.total_count) || Number(data.total_count) < 0) return null;
      const total = Number(data.total_count);
      if (expected !== undefined && expected !== total) stable = false;
      expected ??= total;
      runs.push(...data.workflow_runs);
      if (data.workflow_runs.length < 100 || runs.length >= expected) break;
    }
  } catch { stable = false; }
  if (expected === undefined) return null;
  const metrics = observedWeeklyCi(runs, repository, now, stable && runs.length === expected && expected < 1000);
  if (!metrics) return null;
  let repositorySizeKiB: number | null = null;
  try {
    const info = await reader.get(`repos/${repository}`);
    if (isJsonRecord(info) && info.full_name === repository && Number.isSafeInteger(info.size) && Number(info.size) >= 0) {
      repositorySizeKiB = Number(info.size);
    }
  } catch { /* Size is unavailable; never infer it from source or cache. */ }
  return { ...metrics, github_repository_size_kib: repositorySizeKiB };
}

// The event payload identifies the cron expression, but does not identify the
// intended firing time. Several expressions may share a workflow.
export async function reportScheduleHistory(workflow: string, repository: string, apiUrl: string, token: string) {
  if (process.env.GITHUB_EVENT_NAME !== "schedule") return;
  let schedule: string | null = null;
  try {
    const payload: unknown = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
    const expression = getJsonString(payload, "schedule");
    // Cron syntax only: no raw event payload or private identifiers are printed.
    if (/^[0-9*/,-]+(?: [0-9*/,-]+){4}$/.test(expression)) schedule = expression;
  } catch { /* Missing event metadata is unknown, never a guessed timestamp. */ }
  const reader = token ? new GithubReader(apiUrl, token, { credential: "native", attemptLimit: 1, timeoutMs: 5000 }) : null;
  const now = Date.now();
  const history = reader ? await readScheduleHistory(reader, repository, workflow, Number(process.env.GITHUB_RUN_ID), now) : null;
  const observation = {
    planned_cron: schedule,
    history_scope: "up to 100 scheduled workflow runs across all cron expressions",
    status: history?.current_run_created_at ? "OBSERVED" : "UNKNOWN",
    intended_slot_at: null,
    ...history,
  };
  console.log(JSON.stringify({ scheduler_observation: observation }));
  try {
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "### Scheduler timing (advisory; GitHub cron is best effort)",
      `Plan: ${schedule ?? "UNKNOWN"}; actual history: ${observation.status} (up to 100 scheduled runs, all cron expressions).`,
      `Previous creation gap: ${history?.previous_creation_gap_ms ?? "UNKNOWN"} ms; median: ${history?.median_creation_gap_ms ?? "UNKNOWN"} ms; maximum: ${history?.max_creation_gap_ms ?? "UNKNOWN"} ms.`,
      `Last previously successful workflow run creation age: ${history?.last_successful_run_age_ms ?? "UNKNOWN"} ms. Workflow success is not business acceptance.`,
      "The intended individual cron slot is UNKNOWN. No actual firing delay or guaranteed cadence is inferred.",
    ]);
  } catch { console.warn("::notice::Scheduler summary unavailable; existing task verdicts unchanged."); }
  if (workflow === "intake.yml" && repository === "fongap-labs/action-worker" && schedule === "17 3 * * 1") {
    const weekly = reader ? await readWeeklyControllerCi(reader, repository, now) : null;
    console.log(JSON.stringify({ controller_ci_weekly_metrics: weekly }));
    try {
      await appendLines(process.env.GITHUB_STEP_SUMMARY, [
        "### Action Worker CI: trailing seven-day observation (advisory)",
        `Coverage: ${weekly?.coverage ?? "UNKNOWN"}; PR workflow runs: ${weekly?.observed_pr_runs ?? "N/A"}; distinct source heads: ${weekly?.observed_source_heads ?? "N/A"}.`,
        `First observed head, attempt 1: ${weekly?.first_observed_head_attempt1.passed ?? "N/A"}/${weekly?.first_observed_head_attempt1.eligible ?? "N/A"} passed; unknown: ${weekly?.first_observed_head_attempt1.unknown ?? "N/A"}. Not the first-ever PR attempt.`,
        `Additional same-head runs: ${weekly?.additional_runs_same_head ?? "N/A"} (not verified duplicates); rerun attempts: ${weekly?.observed_rerun_attempts ?? "N/A"}.`,
        `Average completed first-attempt runtime: ${weekly?.average_completed_attempt1_ms ?? "N/A"} ms; sample: ${weekly?.duration_sample_size ?? "N/A"}; GitHub repository size: ${weekly?.github_repository_size_kib ?? "N/A"} KiB.`,
        "Exact PR first-pass, duplicate rate, automatic repair success, billed runner minutes, AI tokens, false-positive and missing-evidence rates: N/A. No persistent state or gate is written.",
      ]);
    } catch { console.warn("::notice::Weekly CI observation unavailable; existing task verdicts unchanged."); }
  }
}

export function oldestObservedAge(timestamps: readonly (string | null | undefined)[], now: number) {
  const ages = timestamps.map((timestamp) => now - Date.parse(timestamp ?? ""))
    .filter((age) => Number.isFinite(age) && age >= 0);
  return { oldest_age_ms: ages.length ? ages.reduce((oldest, age) => Math.max(oldest, age), 0) : null, unknown: timestamps.length - ages.length };
}

export function privatePollerObservation(total: number, selected: number, states: Record<string, number>,
  dispatched: number, operationErrors: number, skipped: number, authorizationBlocked = 0) {
  const observed = (states.pending ?? 0) + (states.running ?? 0) + (states.passed ?? 0) +
    (states.failed ?? 0) + (states.stale ?? 0);
  return {
    execution_health: operationErrors ? "ERROR" : "OK",
    candidates: total, selected, unselected: total - selected,
    source_candidates_skipped: skipped + authorizationBlocked,
    authorization_blocked: authorizationBlocked,
    unobserved_selected: selected - observed,
    observed_states: {
      pending: states.pending ?? 0, running: states.running ?? 0,
      passed: states.passed ?? 0, failed: states.failed ?? 0, stale: states.stale ?? 0,
    },
    dispatched, operation_errors: operationErrors,
    // Bounded polling offers no guarantee about unselected/missing candidates.
    coverage: selected === observed && selected === total && skipped === 0 && authorizationBlocked === 0 ? "COMPLETE" : "PARTIAL",
  };
}
