import {
  type GovernanceEvent,
  recoverGovernanceLedger,
  reconcileGovernanceEvent,
  type ReconcileResult,
  type RecoverySummary,
} from "./governance-reconcile.ts";
import { isJsonRecord, GithubReader } from "./github-api.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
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
    ((command === "recover-all" || command === "reconcile-event") && args.length === 1) ||
    (singleShard && Boolean(shard) && args.length === 2);
  if (!valid) {
    throw new CliError(
      "Usage: governance-ledger-cli.ts <reconcile|recover> <shard> | reconcile-event | recover-all | capacity [--history]",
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

  if (command === "capacity") {
    const entries = await store.listEntries();
    const snapshotBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    const archiveEntries = entries.filter((entry) =>
      entry.path.endsWith(`${STATE_LEDGER_ARCHIVE_SUFFIX}.json`)
    );
    const archiveBytes = archiveEntries.reduce((sum, entry) => sum + entry.size, 0);
    const shards = await store.listShards();
    const details: unknown[] = [];
    for (const shardName of shards) {
      const loaded = await store.read(shardName);
      if (!loaded) continue;
      const capacity = measureStateLedgerCapacity(loaded.document);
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
      results.push({
        shard: shardName,
        written: updated.written,
        retries: updated.retries,
        expired_leases: result.expired_leases,
        requeued_tasks: result.requeued_tasks,
        due_tasks: result.due_tasks.length,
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
    console.log(JSON.stringify({ shards: shards.length, results }));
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
