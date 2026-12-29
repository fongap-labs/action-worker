import {
  type GovernanceEvent,
  closePrObservations,
  completePrObservation,
  readVerifiedPrObservation,
  type ClosedPrObservation,
  type PrObservationOutcome,
  recoverGovernanceLedger,
  reconcileGovernanceEvent,
  type ReconcileResult,
  type RecoverySummary,
} from "./governance-reconcile.ts";
import { oldestObservedAge } from "./intake-observability.ts";
import { isJsonRecord, GithubReader } from "./github-api.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import {
  createEmptyLedger,
  createGithubContentsTransport,
  deriveStateLedgerKeyFromStatusKeyring,
  maintainStateLedger,
  measureStateLedgerCapacity,
  parseStateLedgerKey,
  STATE_LEDGER_ARCHIVE_SUFFIX,
  STATE_LEDGER_BRANCH,
  STATE_LEDGER_REPOSITORY_GOVERNANCE_BYTES,
  STATE_LEDGER_REPOSITORY_WARNING_BYTES,
  STATE_LEDGER_SNAPSHOT_WARNING_BYTES,
  StateLedgerStore,
  stateShardForRepository,
  validateApiBudgetPool,
  validateTaskIdentity,
  type ApiPriority,
  type StateLedgerDocument,
  type StateMaintenanceSummary,
} from "./state-ledger.ts";

const priorities: readonly ApiPriority[] = ["P0", "P1", "P2", "P3", "P4"];
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new CliError(`${name} must be a positive integer.`, 64);
  }
  return Number(raw);
}

function parseStateKey(): Buffer {
  const raw = process.env.AW_STATE_LEDGER_KEY;
  if (raw) return parseStateLedgerKey(raw);
  return deriveStateLedgerKeyFromStatusKeyring(process.env.AW_STATUS_KEYRING ?? "");
}

function parseEvent(raw: string): GovernanceEvent {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliError("AW_STATE_EVENT_JSON must be valid JSON.", 65);
  }
  if (!isJsonRecord(value)) {
    throw new CliError("AW_STATE_EVENT_JSON must be a JSON object.", 65);
  }
  return value as unknown as GovernanceEvent;
}

function parseBudget(): ReturnType<typeof validateApiBudgetPool> | undefined {
  const raw = process.env.AW_STATE_BUDGET_POOL;
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliError("AW_STATE_BUDGET_POOL must be valid JSON.", 65);
  }
  return validateApiBudgetPool(value);
}

function parsePriority(): ApiPriority {
  const raw = process.env.AW_STATE_PRIORITY;
  if (raw === undefined || raw === "") return "P2";
  if (!priorities.includes(raw as ApiPriority)) {
    throw new CliError("AW_STATE_PRIORITY must be one of P0, P1, P2, P3, P4.", 64);
  }
  return raw as ApiPriority;
}

/**
 * Pruning is housekeeping: a failure here must not discard the reconciled or
 * recovered document, so the caller keeps the primary result and reports why
 * the sweep was skipped.
 */
function maintainSafely(
  document: StateLedgerDocument,
  now: Date
): { document: StateLedgerDocument; outcome: { summary: StateMaintenanceSummary | null; warning: string | null } } {
  try {
    const summary = maintainStateLedger(document, { now_ms: now.getTime() });
    return { document: summary.document, outcome: { summary, warning: null } };
  } catch (error) {
    return {
      document,
      outcome: {
        summary: null,
        warning: `state maintenance skipped: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let command = args[0] ?? "";
  let shard = args[1] ?? "";
  const singleShard = command === "reconcile" || command === "recover";
  const valid =
    (command === "capacity" &&
      (args.length === 1 || (args.length === 2 && args[1] === "--history"))) ||
    ((command === "recover-all" || command === "reconcile-event" || command === "complete-pr-observation" || command === "close-pr-observations") && args.length === 1) ||
    (singleShard && Boolean(shard) && args.length === 2);
  if (!valid) {
    throw new CliError(
      "Usage: governance-ledger-cli.ts <reconcile|recover> <shard> | reconcile-event | recover-all | capacity [--history] | complete-pr-observation | close-pr-observations",
      64
    );
  }
  let providedEvent: GovernanceEvent | null = null;
  if (command === "reconcile-event") {
    providedEvent = parseEvent(process.env.AW_STATE_EVENT_JSON ?? "");
    const identity = validateTaskIdentity(
      (providedEvent as unknown as { identity?: unknown }).identity
    );
    shard = stateShardForRepository(identity.repository_id);
    command = "reconcile";
  }
  if (command === "complete-pr-observation" || command === "close-pr-observations") {
    const id = Number(process.env.AW_STATE_REPOSITORY_ID);
    if (!Number.isSafeInteger(id) || id < 1) throw new CliError("PR observation repository identity is invalid.", 65);
    shard = stateShardForRepository(id);
  }
  const namespace = process.env.AW_STATE_NAMESPACE || process.env.GITHUB_REPOSITORY || "";
  if (!REPOSITORY.test(namespace)) {
    throw new CliError("AW_STATE_NAMESPACE must be owner/repository.", 64);
  }
  const readToken = process.env.AW_STATE_READ_TOKEN || process.env.AW_CONTROL_TOKEN || "";
  const writeToken = process.env.AW_STATE_WRITE_TOKEN || process.env.AW_DISPATCH_API_TOKEN || "";
  if (!readToken) {
    throw new CliError("State ledger read token is required (AW_STATE_READ_TOKEN or control token).", 77);
  }
  if (command !== "capacity" && !writeToken) {
    throw new CliError("State ledger write token is required (AW_STATE_WRITE_TOKEN or dispatch token).", 77);
  }
  const branch = process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH;
  const transport = createGithubContentsTransport({
    repository: namespace,
    branch,
    readToken,
    // The capacity report only reads; a read token fills the unused write slot.
    writeToken: writeToken || readToken,
  });
  const store = new StateLedgerStore({
    key: parseStateKey(),
    namespace,
    transport,
  });

  if (command === "complete-pr-observation" || command === "close-pr-observations") {
    // Do not materialize empty shards for events that had no observed task.
    if (!(await store.read(shard))) {
      console.log("PR observation not present; no ledger write.");
      return;
    }
    const repositoryId = Number(process.env.AW_STATE_REPOSITORY_ID);
    const prNumber = Number(process.env.AW_STATE_PR_NUMBER);
    const branch = process.env.AW_STATE_TARGET_BRANCH ?? "";
    const headSha = process.env.AW_STATE_HEAD_SHA ?? "";
    if (!Number.isSafeInteger(prNumber) || prNumber < 1 ||
        !branch || !/^[0-9a-f]{40}$/.test(headSha)) throw new CliError("PR observation snapshot is invalid.", 65);
    if (command === "close-pr-observations") {
      const merged = process.env.AW_STATE_PR_MERGED;
      if (merged !== "true" && merged !== "false") throw new CliError("Closed PR observation is invalid.", 65);
      const observedAt = Date.parse(process.env.AW_STATE_PR_OBSERVED_AT ?? "");
      const titleFingerprint = process.env.AW_STATE_TITLE_FINGERPRINT ?? "";
      if (!Number.isFinite(observedAt) || !/^[0-9a-f]{64}$/.test(titleFingerprint)) throw new CliError("Closed PR observation time or title is invalid.", 65);
      const closed: ClosedPrObservation = { repository_id: repositoryId, target_ref: `refs/heads/${branch}`, pr_number: prNumber, head_sha: headSha, merged: merged === "true", title_fingerprint: titleFingerprint };
      let count = 0;
      const result = await store.update(shard, (current, now) => {
        if (!current) throw new CliError("PR observation shard disappeared.", 75);
        const next = closePrObservations(current, closed, now.getTime(), observedAt);
        count = next.closed;
        return next.document;
      }, "Record observed PR closure");
      console.log(JSON.stringify({ observed_closed: count, written: result.written }));
      return;
    }
    const taskId = process.env.AW_STATE_TASK_ID ?? "";
    const leaseId = process.env.AW_STATE_LEASE_ID ?? "";
    const owner = process.env.AW_STATE_OWNER ?? "";
    const kind = process.env.AW_STATE_RESULT_KIND;
    if (!/^task-[0-9a-f]{64}$/.test(taskId) || !/^run-[1-9][0-9]*-[1-9][0-9]*$/.test(owner) ||
        !["terminal", "awaiting-ci", "interrupted"].includes(kind ?? "")) {
      throw new CliError("PR observation completion identity is invalid.", 65);
    }
    let outcome: PrObservationOutcome = { kind: kind === "awaiting-ci" ? "awaiting-ci" : "interrupted" };
    if (kind === "terminal") {
      const repository = process.env.AW_STATE_TARGET_REPOSITORY ?? "";
      const token = process.env.AW_STATE_TARGET_READ_TOKEN ?? "";
      const baseSha = process.env.AW_STATE_BASE_SHA ?? "";
      const titleFingerprint = process.env.AW_STATE_TITLE_FINGERPRINT ?? "";
      const runId = process.env.GITHUB_RUN_ID ?? "";
      const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT);
      if (!REPOSITORY.test(repository) || !token || !/^[0-9a-f]{40}$/.test(baseSha) ||
          !/^[0-9a-f]{64}$/.test(titleFingerprint) || !/^[1-9][0-9]*$/.test(runId) ||
          !Number.isSafeInteger(runAttempt) || runAttempt < 1 || owner !== `run-${runId}-${runAttempt}`) {
        throw new CliError("PR final observation scope is invalid.", 65);
      }
      const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
      try {
        outcome = await readVerifiedPrObservation(reader, { repository, repositoryId, prNumber, branch,
          headSha, baseSha, titleFingerprint, runUrl: `https://github.com/${namespace}/actions/runs/${runId}`, runAttempt });
      } catch {
        // Unavailable read-back remains an unresolved observation, not a
        // failed product or a successful gate. Avoid leaking private API paths.
        console.warn("PR signed outcome could not be read back; observation remains unresolved.");
      }
    }
    let recorded = false;
    const result = await store.update(shard, (current, now) => {
      if (!current) throw new CliError("PR observation shard disappeared.", 75);
      const observed = current.tasks[taskId];
      if (!observed || observed.identity.repository_id !== repositoryId ||
          observed.identity.pr_number !== prNumber || observed.identity.target_ref !== `refs/heads/${branch}` ||
          observed.identity.head_sha !== headSha) return current;
      const next = completePrObservation(current, taskId, owner, leaseId, outcome, now.getTime());
      recorded = next.recorded;
      return next.document;
    }, "Record observed PR governance result");
    console.log(JSON.stringify({ observed: outcome.kind, ...(outcome.kind === "verified" ? { verdict: outcome.state, merged: outcome.merged } : {}),
      recorded, written: result.written }));
    return;
  }

  if (command === "capacity") {
    const entries = await store.listEntries();
    const snapshotBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    const archiveEntries = entries.filter((entry) =>
      entry.path.endsWith(`${STATE_LEDGER_ARCHIVE_SUFFIX}.json`)
    );
    const archiveBytes = archiveEntries.reduce((sum, entry) => sum + entry.size, 0);
    const shards = await store.listShards();
    const details: unknown[] = [];
    const prObservationStates: Record<string, number> = {};
    for (const shardName of shards) {
      const loaded = await store.read(shardName);
      if (!loaded) continue;
      const capacity = measureStateLedgerCapacity(loaded.document);
      for (const task of Object.values(loaded.document.tasks)) {
        if (!task.identity.execution_scope.startsWith("pr-governance")) continue;
        prObservationStates[task.state] = (prObservationStates[task.state] ?? 0) + 1;
      }
      const encrypted = entries.find((entry) => entry.path === loaded.path)?.size ?? null;
      const archivePath = `${loaded.path.slice(0, -".json".length)}${STATE_LEDGER_ARCHIVE_SUFFIX}.json`;
      const archiveEncrypted =
        archiveEntries.find((entry) => entry.path === archivePath)?.size ?? null;
      details.push({
        ...capacity,
        encrypted_bytes: encrypted,
        archive_encrypted_bytes: archiveEncrypted,
      });
      if (capacity.level !== "ok") {
        console.log(
          `::warning::State shard ${shardName} plaintext is ${capacity.plaintext_bytes}/${capacity.max_plaintext_bytes} bytes (${Math.round(capacity.ratio * 100)}%).`
        );
      }
    }
    if (snapshotBytes >= STATE_LEDGER_SNAPSHOT_WARNING_BYTES) {
      console.log(
        `::warning::aw-state snapshot is ${snapshotBytes} bytes, above the ${STATE_LEDGER_SNAPSHOT_WARNING_BYTES} byte warning line.`
      );
    }
    const reader = new GithubReader(
      process.env.GITHUB_API_URL ?? "https://api.github.com",
      readToken
    );
    let repository: unknown = null;
    try {
      const info: unknown = await reader.get(`repos/${namespace}`);
      const sizeKib =
        isJsonRecord(info) && typeof info.size === "number" ? info.size : undefined;
      if (sizeKib !== undefined) {
        const bytes = sizeKib * 1024;
        repository = {
          whole_repository_bytes: bytes,
          warning_line_bytes: STATE_LEDGER_REPOSITORY_WARNING_BYTES,
          governance_line_bytes: STATE_LEDGER_REPOSITORY_GOVERNANCE_BYTES,
          level:
            bytes >= STATE_LEDGER_REPOSITORY_GOVERNANCE_BYTES
              ? "governance"
              : bytes >= STATE_LEDGER_REPOSITORY_WARNING_BYTES
                ? "warning"
                : "ok",
          note: "Whole repository size includes main and every other ref; it is an upper bound, not aw-state's share.",
        };
      }
    } catch (error) {
      repository = {
        error: `repository size unavailable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    let history: unknown = null;
    if (args.includes("--history")) {
      try {
        const comparison: unknown = await reader.get(
          `repos/${namespace}/compare/${encodeURIComponent("main")}...${encodeURIComponent(branch)}`
        );
        const total =
          isJsonRecord(comparison) && typeof comparison.total_commits === "number"
            ? comparison.total_commits
            : undefined;
        history = {
          aw_state_commits_ahead_of_main: total ?? null,
          note: "GitHub does not expose per-ref object storage; commit count is the cheap growth proxy.",
        };
      } catch (error) {
        history = {
          error: `history comparison unavailable: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    console.log(
      JSON.stringify(
        {
          branch,
          shards: shards.length,
          archive_shards: archiveEntries.length,
          snapshot_bytes: snapshotBytes,
          archive_bytes: archiveBytes,
          snapshot_warning_bytes: STATE_LEDGER_SNAPSHOT_WARNING_BYTES,
          repository,
          history,
        pr_observation_states: prObservationStates,
        shards_detail: details,
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "recover-all") {
    const shards = await store.listShards();
    const results: unknown[] = [];
    const dueUpdates: string[] = [];
    const observationUpdates: string[] = [];
    let failedShards = 0;
    for (const shardName of shards) {
      let summary: RecoverySummary | null = null;
      let maintenance: { summary: StateMaintenanceSummary | null; warning: string | null } = {
        summary: null,
        warning: null,
      };
      let updated: Awaited<ReturnType<StateLedgerStore["update"]>>;
      try {
        updated = await store.update(
          shardName,
          (current, now) => {
            const ledger = current ?? createEmptyLedger(shardName, now.toISOString());
            const result = recoverGovernanceLedger(ledger, { now_ms: now.getTime() });
            summary = result;
            const maintained = maintainSafely(result.document, now);
            maintenance = maintained.outcome;
            return maintained.document;
          },
          "Recover Action Worker governance tasks"
        );
      } catch (error) {
        // One exhausted shard must not stop recovery of the others.
        failedShards += 1;
        results.push({
          shard: shardName,
          written: false,
          error: error instanceof Error ? error.message : String(error),
        });
        console.log(
          `::warning::State shard ${shardName} could not be updated; continuing with the remaining shards.`
        );
        continue;
      }
      if (!summary) throw new CliError("State ledger recovery produced no summary.", 65);
      const result = summary as RecoverySummary;
      const sweep = maintenance.summary;
      for (const entry of result.due_tasks) {
        const task = result.document.tasks[entry.task_id];
        if (!task) continue;
        (task.identity.execution_scope.startsWith("pr-governance") ? observationUpdates : dueUpdates).push(task.updated_at);
      }
      results.push({
        shard: shardName,
        written: updated.written,
        retries: updated.retries,
        expired_leases: result.expired_leases,
        requeued_tasks: result.requeued_tasks,
        due_tasks: result.due_tasks.filter((entry) => !result.document.tasks[entry.task_id]?.identity.execution_scope.startsWith("pr-governance")).length,
        pending_pr_observations: result.due_tasks.filter((entry) => result.document.tasks[entry.task_id]?.identity.execution_scope.startsWith("pr-governance")).length,
        dispatch_authority: "signed intake evidence; ledger recovery does not dispatch",
        awaiting_merge: result.awaiting_merge.length,
        revision: updated.document.revision,
        plaintext_bytes: sweep?.capacity.plaintext_bytes ?? null,
        capacity_level: sweep?.capacity.level ?? null,
        archived_tasks: sweep?.archived_tasks.length ?? 0,
        pruned_dedupe: sweep?.pruned_dedupe.length ?? 0,
        warning: maintenance.warning,
      });
      if (sweep && sweep.capacity.level !== "ok") {
        console.log(
          `::warning::State shard ${shardName} plaintext is ${sweep.capacity.plaintext_bytes}/${sweep.capacity.max_plaintext_bytes} bytes; prune or rebalance before the next write.`
        );
      }
    }
    const now = Date.now();
    const observation = {
      recovery_execution: failedShards ? "PARTIAL" : "OK",
      failed_shards: failedShards,
      task_due: dueUpdates.length,
      oldest_due_last_update: oldestObservedAge(dueUpdates, now),
      pending_pr_observations: observationUpdates.length,
      oldest_pr_observation_last_update: oldestObservedAge(observationUpdates, now),
    };
    console.log(JSON.stringify({ shards: shards.length, results, recovery_observation: observation }));
    try {
      await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "### Persisted recovery observation (not dispatch authority)",
      `Recovery: ${observation.recovery_execution}; failed shards: ${failedShards}; observed due tasks: ${observation.task_due}; pending PR observations: ${observation.pending_pr_observations}.`,
      `Oldest observed due task last-update age: ${observation.oldest_due_last_update.oldest_age_ms ?? "UNKNOWN"} ms; oldest PR observation last-update age: ${observation.oldest_pr_observation_last_update.oldest_age_ms ?? "UNKNOWN"} ms.`,
      "Age is measured from the stored last update, not task creation time. PR observations are not dispatchable tasks. Failed shards leave coverage incomplete.",
      ]);
    } catch { console.warn("::notice::Recovery summary unavailable; existing task records unchanged."); }
    return;
  }

  if (command === "reconcile") {
    const event = providedEvent ?? parseEvent(process.env.AW_STATE_EVENT_JSON ?? "");
    const owner =
      process.env.AW_STATE_OWNER ||
      `run-${process.env.GITHUB_RUN_ID ?? "local"}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`;
    const leaseTtl = positiveIntEnv("AW_STATE_LEASE_TTL_MS", 10 * 60 * 1000);
    const dedupeTtl = process.env.AW_STATE_DEDUPE_TTL_MS
      ? positiveIntEnv("AW_STATE_DEDUPE_TTL_MS", 10 * 60 * 1000)
      : undefined;
    const priority = parsePriority();
    const budget = parseBudget();
    let outcome: ReconcileResult | null = null;
    let maintenance: { summary: StateMaintenanceSummary | null; warning: string | null } = {
      summary: null,
      warning: null,
    };
    const updated = await store.update(
      shard,
      (current, now) => {
        const ledger = current ?? createEmptyLedger(shard, now.toISOString());
        const result = reconcileGovernanceEvent(ledger, event, {
          owner,
          lease_ttl_ms: leaseTtl,
          now_ms: now.getTime(),
          ...(budget ? { budget } : {}),
          priority,
          ...(dedupeTtl ? { dedupe_ttl_ms: dedupeTtl } : {}),
        });
        outcome = result;
        const maintained = maintainSafely(result.document, now);
        maintenance = maintained.outcome;
        return maintained.document;
      },
      "Reconcile Action Worker governance event"
    );
    if (!outcome) throw new CliError("State ledger reconciliation produced no outcome.", 65);
    const result = outcome as ReconcileResult;
    await appendLines(process.env.GITHUB_OUTPUT, [
      `task_id=${result.task_id}`,
      `lease_id=${result.action === "dispatch" ? result.lease_id ?? "" : ""}`,
    ]);
    console.log(
      JSON.stringify({
        action: result.action,
        task_id: result.task_id,
        lease_id: result.lease_id ?? null,
        resume_at: result.resume_at ?? null,
        reason: result.reason ?? null,
        revision: updated.document.revision,
        written: updated.written,
        retries: updated.retries,
        warning: maintenance.warning,
      })
    );
    return;
  }

  let summary: RecoverySummary | null = null;
  let maintenance: { summary: StateMaintenanceSummary | null; warning: string | null } = {
    summary: null,
    warning: null,
  };
  const updated = await store.update(
    shard,
    (current, now) => {
      const ledger = current ?? createEmptyLedger(shard, now.toISOString());
      const result = recoverGovernanceLedger(ledger, { now_ms: now.getTime() });
      summary = result;
      const maintained = maintainSafely(result.document, now);
      maintenance = maintained.outcome;
      return maintained.document;
    },
    "Recover Action Worker governance tasks"
  );
  if (!summary) throw new CliError("State ledger recovery produced no summary.", 65);
  const result = summary as RecoverySummary;
  console.log(
    JSON.stringify({
      expired_leases: result.expired_leases,
      requeued_tasks: result.requeued_tasks,
      due_tasks: result.due_tasks,
      awaiting_merge: result.awaiting_merge,
      revision: updated.document.revision,
      written: updated.written,
      retries: updated.retries,
      plaintext_bytes: maintenance.summary?.capacity.plaintext_bytes ?? null,
      capacity_level: maintenance.summary?.capacity.level ?? null,
      warning: maintenance.warning,
    })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
