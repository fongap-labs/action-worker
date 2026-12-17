import {
  type GovernanceEvent,
  recoverGovernanceLedger,
  reconcileGovernanceEvent,
  type ReconcileResult,
  type RecoverySummary,
} from "./governance-reconcile.ts";
import { isJsonRecord } from "./github-api.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import {
  createEmptyLedger,
  createGithubContentsTransport,
  deriveStateLedgerKeyFromStatusKeyring,
  parseStateLedgerKey,
  STATE_LEDGER_BRANCH,
  StateLedgerStore,
  stateShardForRepository,
  validateApiBudgetPool,
  validateTaskIdentity,
  type ApiPriority,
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let command = args[0] ?? "";
  let shard = args[1] ?? "";
  const singleShard = command === "reconcile" || command === "recover";
  const valid =
    command === "recover-all" || command === "reconcile-event"
      ? args.length === 1
      : singleShard && Boolean(shard) && args.length === 2;
  if (!valid) {
    throw new CliError(
      "Usage: governance-ledger-cli.ts <reconcile|recover> <shard> | reconcile-event | recover-all",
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
  if (!readToken || !writeToken) {
    throw new CliError(
      "State ledger read and write tokens are required (AW_STATE_*_TOKEN or control tokens).",
      77
    );
  }
  const transport = createGithubContentsTransport({
    repository: namespace,
    branch: process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH,
    readToken,
    writeToken,
  });
  const store = new StateLedgerStore({
    key: parseStateKey(),
    namespace,
    transport,
  });

  if (command === "recover-all") {
    const shards = await store.listShards();
    const results: unknown[] = [];
    for (const shardName of shards) {
      const loaded = await store.read(shardName);
      if (!loaded) continue;
      const preview = recoverGovernanceLedger(loaded.document, { now_ms: Date.now() });
      if (JSON.stringify(preview.document) === JSON.stringify(loaded.document)) {
        results.push({
          shard: shardName,
          skipped: true,
          expired_leases: [],
          requeued_tasks: [],
          due_tasks: preview.due_tasks.length,
          awaiting_merge: preview.awaiting_merge.length,
        });
        continue;
      }
      let summary: RecoverySummary | null = null;
      const updated = await store.update(
        shardName,
        (current, now) => {
          const ledger = current ?? createEmptyLedger(shardName, now.toISOString());
          const result = recoverGovernanceLedger(ledger, { now_ms: now.getTime() });
          summary = result;
          return result.document;
        },
        "Recover Action Worker governance tasks"
      );
      if (!summary) throw new CliError("State ledger recovery produced no summary.", 65);
      const result = summary as RecoverySummary;
      results.push({
        shard: shardName,
        skipped: false,
        expired_leases: result.expired_leases,
        requeued_tasks: result.requeued_tasks,
        due_tasks: result.due_tasks.length,
        awaiting_merge: result.awaiting_merge.length,
        revision: updated.document.revision,
      });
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
        return result.document;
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
      })
    );
    return;
  }

  let summary: RecoverySummary | null = null;
  const updated = await store.update(
    shard,
    (current, now) => {
      const ledger = current ?? createEmptyLedger(shard, now.toISOString());
      const result = recoverGovernanceLedger(ledger, { now_ms: now.getTime() });
      summary = result;
      return result.document;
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
    })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
