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
  const history = token ? await readScheduleHistory(
    new GithubReader(apiUrl, token, { credential: "native", attemptLimit: 1, timeoutMs: 5000 }),
    repository, workflow, Number(process.env.GITHUB_RUN_ID), Date.now()
  ) : null;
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
