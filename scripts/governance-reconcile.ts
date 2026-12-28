import { CliError } from "./runtime-command.ts";
import { getJsonString, getJsonNumber, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { latestAttestedStatus, originalStatusDescription, statusRunAttempt } from "./status-attestation.ts";
import {
  acquireDocumentLease,
  appendRecovery,
  budgetAllows,
  createTaskRecord,
  leaseIsActive,
  lookupDedupe,
  normalizeApiBudgetPool,
  recordDedupe,
  releaseDocumentLease,
  StateLeaseError,
  supersedeOlderTasks,
  taskIdForIdentity,
  transitionTaskRecord,
  upsertTask,
  validateStateLedgerDocument,
  validateTaskIdentity,
  validateTaskRecord,
  type ApiBudgetPool,
  type ApiPriority,
  type StateLedgerDocument,
  type TaskIdentity,
  type TaskRecord,
} from "./state-ledger.ts";

/**
 * Single control-plane decision over the durable state ledger. One event is
 * reconciled into exactly one action: reuse a valid verdict, report an
 * in-flight task, defer on budget/backoff, or acquire a lease and dispatch.
 * Callers persist the returned document with StateLedgerStore.update.
 */

export const governanceEventKinds = [
  "pr-event",
  "ci-completed",
  "merge-group",
  "manual-retry",
  "recovery",
] as const;
export type GovernanceEventKind = (typeof governanceEventKinds)[number];

export type GovernanceEvent = {
  request_id: string;
  kind: GovernanceEventKind;
  identity: TaskIdentity;
  observed_at: string;
  valid_input_changed?: boolean;
  priority?: ApiPriority;
};

export type ReconcileAction =
  | "dispatch"
  | "in-flight"
  | "reuse-evidence"
  | "already-merged"
  | "superseded"
  | "duplicate"
  | "deferred-budget"
  | "deferred-retry"
  | "blocked-failed";

export type ReconcileResult = {
  document: StateLedgerDocument;
  action: ReconcileAction;
  task_id: string;
  lease_id?: string;
  resume_at?: string | null;
  reason?: string;
};

export type ReconcileOptions = {
  owner: string;
  lease_ttl_ms: number;
  now_ms: number;
  budget?: ApiBudgetPool;
  priority?: ApiPriority;
  dedupe_ttl_ms?: number;
  new_lease_id?: () => string;
};

const shaTime = (ms: number): string => new Date(ms).toISOString();

function requireText(value: unknown, label: string, max = 256): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw new CliError(`Governance reconciliation ${label} is invalid.`, 65);
  }
  return value;
}

function validateEvent(event: GovernanceEvent): void {
  requireText(event.request_id, "request id", 256);
  if (!governanceEventKinds.includes(event.kind)) {
    throw new CliError("Governance reconciliation event kind is invalid.", 65);
  }
  validateTaskIdentity(event.identity);
  if (
    typeof event.observed_at !== "string" ||
    !Number.isFinite(Date.parse(event.observed_at))
  ) {
    throw new CliError("Governance reconciliation observed time is invalid.", 65);
  }
}

function taskFor(ledger: StateLedgerDocument, taskId: string): TaskRecord {
  const task = ledger.tasks[taskId];
  if (!task) throw new CliError("Governance reconciliation task is missing.", 65);
  return task;
}

export function reconcileGovernanceEvent(
  document: StateLedgerDocument,
  event: GovernanceEvent,
  options: ReconcileOptions
): ReconcileResult {
  validateEvent(event);
  requireText(options.owner, "owner", 256);
  if (!Number.isSafeInteger(options.lease_ttl_ms) || options.lease_ttl_ms <= 0) {
    throw new CliError("Governance reconciliation lease duration is invalid.", 65);
  }
  if (!Number.isFinite(options.now_ms)) {
    throw new CliError("Governance reconciliation time is invalid.", 65);
  }
  const dedupeTtl = options.dedupe_ttl_ms ?? 10 * 60 * 1000;
  if (!Number.isSafeInteger(dedupeTtl) || dedupeTtl <= 0) {
    throw new CliError("Governance reconciliation dedupe duration is invalid.", 65);
  }
  let ledger = validateStateLedgerDocument(document);
  const identity = validateTaskIdentity(event.identity);
  const taskId = taskIdForIdentity(identity);
  const nowIso = shaTime(options.now_ms);

  if (event.kind !== "recovery") {
    const duplicate = lookupDedupe(ledger, event.request_id, options.now_ms);
    if (duplicate) {
      return {
        document: ledger,
        action: "duplicate",
        task_id: duplicate.task_id,
        reason: "request already dispatched",
      };
    }
  }

  let terminalHandled = false;
  const terminal = ledger.terminal[taskId];
  if (terminal) {
    if (terminal.state === "Merged") {
      return { document: ledger, action: "already-merged", task_id: taskId };
    }
    if (terminal.state === "Superseded") {
      return { document: ledger, action: "superseded", task_id: taskId };
    }
    if (event.valid_input_changed !== true) {
      return {
        document: ledger,
        action: "blocked-failed",
        task_id: taskId,
        reason: terminal.reason ?? "deterministic failure",
      };
    }
    const summaries = { ...ledger.terminal };
    delete summaries[taskId];
    ledger = validateStateLedgerDocument({ ...ledger, terminal: summaries });
    terminalHandled = true;
  }

  let task = ledger.tasks[taskId];
  if (!task) {
    if (!terminalHandled && event.kind !== "recovery") {
      // A newer head for the same pull request or merge group retires older
      // attempts so recovery stops re-queueing work nobody will consume. This
      // only runs for a genuinely new identity: a late replay of an old event
      // can never supersede the current head.
      ledger = supersedeOlderTasks(ledger, identity, options.now_ms).document;
    }
    ledger = upsertTask(ledger, createTaskRecord(identity, nowIso));
    task = taskFor(ledger, taskId);
  }

  if (task.state === "Merged") {
    return { document: ledger, action: "already-merged", task_id: taskId };
  }
  if (task.state === "Superseded") {
    return { document: ledger, action: "superseded", task_id: taskId };
  }
  if (task.state === "Passed" || task.state === "Queued") {
    return { document: ledger, action: "reuse-evidence", task_id: taskId };
  }
  if (task.state === "Failed") {
    if (event.valid_input_changed !== true) {
      return {
        document: ledger,
        action: "blocked-failed",
        task_id: taskId,
        reason: task.last_error ?? "deterministic failure",
      };
    }
    ledger = upsertTask(
      ledger,
      transitionTaskRecord(task, "Pending", {
        now: nowIso,
        validInputChanged: true,
      })
    );
    task = taskFor(ledger, taskId);
  } else if (task.state === "Retryable") {
    if (task.resume_at !== null && Date.parse(task.resume_at) > options.now_ms) {
      return {
        document: ledger,
        action: "deferred-retry",
        task_id: taskId,
        resume_at: task.resume_at,
        reason: task.last_error ?? "retry backoff",
      };
    }
    ledger = upsertTask(ledger, transitionTaskRecord(task, "Pending", { now: nowIso }));
    task = taskFor(ledger, taskId);
  } else if (task.state === "Running") {
    const lease = ledger.leases[taskId];
    if (lease && leaseIsActive(lease, options.now_ms)) {
      return {
        document: ledger,
        action: "in-flight",
        task_id: taskId,
        lease_id: lease.lease_id,
      };
    }
    if (lease) {
      ledger = releaseDocumentLease(ledger, taskId, lease.lease_id, lease.owner);
    }
    const retryable = transitionTaskRecord(task, "Retryable", {
      now: nowIso,
      failureClass: "infrastructure",
      lastError: "lease expired before the task completed",
      resumeAt: nowIso,
    });
    ledger = appendRecovery(ledger, taskId, "lease-expired", nowIso);
    ledger = upsertTask(ledger, retryable);
    ledger = upsertTask(
      ledger,
      transitionTaskRecord(retryable, "Pending", { now: nowIso })
    );
    task = taskFor(ledger, taskId);
  }

  if (task.state !== "Pending") {
    throw new CliError("Governance reconciliation reached an unexpected task state.", 65);
  }
  if (task.resume_at !== null && Date.parse(task.resume_at) > options.now_ms) {
    return {
      document: ledger,
      action: "deferred-retry",
      task_id: taskId,
      resume_at: task.resume_at,
      reason: "task resume time has not arrived",
    };
  }
  const existingLease = ledger.leases[taskId];
  if (existingLease && leaseIsActive(existingLease, options.now_ms)) {
    return {
      document: ledger,
      action: "in-flight",
      task_id: taskId,
      lease_id: existingLease.lease_id,
    };
  }
  const priority = options.priority ?? "P2";
  if (options.budget && !budgetAllows(options.budget, priority, options.now_ms)) {
    const normalized = normalizeApiBudgetPool(options.budget, options.now_ms);
    const resumeAt = normalized.paused_until ?? normalized.window_resets_at;
    ledger = upsertTask(ledger, {
      ...task,
      resume_at: resumeAt,
      updated_at: nowIso,
    });
    return {
      document: ledger,
      action: "deferred-budget",
      task_id: taskId,
      resume_at: resumeAt,
      reason: normalized.paused_until ? "api budget paused" : "api budget reserve",
    };
  }
  let acquired: ReturnType<typeof acquireDocumentLease>;
  try {
    acquired = acquireDocumentLease(
      ledger,
      taskId,
      options.owner,
      options.lease_ttl_ms,
      options.now_ms,
      options.new_lease_id
    );
  } catch (error) {
    if (error instanceof StateLeaseError) {
      const lease = ledger.leases[taskId];
      return {
        document: ledger,
        action: "in-flight",
        task_id: taskId,
        ...(lease ? { lease_id: lease.lease_id } : {}),
      };
    }
    throw error;
  }
  ledger = acquired.document;
  ledger = upsertTask(
    ledger,
    transitionTaskRecord(taskFor(ledger, taskId), "Running", { now: nowIso })
  );
  if (event.kind !== "recovery") {
    ledger = recordDedupe(
      ledger,
      event.request_id,
      taskId,
      shaTime(options.now_ms + dedupeTtl),
      options.now_ms
    );
  }
  return {
    document: ledger,
    action: "dispatch",
    task_id: taskId,
    lease_id: acquired.lease.lease_id,
  };
}

export type RecoveryTask = {
  task_id: string;
  state: "Pending";
  resume_at: string | null;
};

export type RecoverySummary = {
  document: StateLedgerDocument;
  expired_leases: string[];
  requeued_tasks: string[];
  due_tasks: RecoveryTask[];
  awaiting_merge: string[];
  events: { task_id: string; event: string }[];
};

/**
 * Incremental recovery sweep for the low-frequency fallback path. It only
 * inspects persisted tasks: expired leases are removed, orphaned Running tasks
 * and due Retryable tasks return to Pending, and ready-to-merge tasks are
 * reported without touching their evidence.
 */
export function recoverGovernanceLedger(
  document: StateLedgerDocument,
  options: { now_ms: number }
): RecoverySummary {
  if (!Number.isFinite(options.now_ms)) {
    throw new CliError("Governance recovery time is invalid.", 65);
  }
  const nowIso = shaTime(options.now_ms);
  let ledger = validateStateLedgerDocument(document);
  const expiredLeases: string[] = [];
  for (const [key, lease] of Object.entries(ledger.leases)) {
    if (!leaseIsActive(lease, options.now_ms)) expiredLeases.push(key);
  }
  for (const key of expiredLeases) {
    const lease = ledger.leases[key];
    if (lease) ledger = releaseDocumentLease(ledger, key, lease.lease_id, lease.owner);
  }
  const requeued: string[] = [];
  const awaitingMerge: string[] = [];
  const events: { task_id: string; event: string }[] = [];
  const taskIds = Object.keys(ledger.tasks).sort();
  for (const taskId of taskIds) {
    const task = taskFor(ledger, taskId);
    if (task.state === "Running") {
      const lease = ledger.leases[taskId];
      if (lease && leaseIsActive(lease, options.now_ms)) continue;
      let recovered = transitionTaskRecord(task, "Retryable", {
        now: nowIso,
        failureClass: "infrastructure",
        lastError: "runner or controller interrupted before completion",
        resumeAt: nowIso,
      });
      ledger = appendRecovery(ledger, taskId, "orphaned-running", nowIso);
      recovered = transitionTaskRecord(recovered, "Pending", { now: nowIso });
      ledger = upsertTask(ledger, recovered);
      requeued.push(taskId);
      events.push({ task_id: taskId, event: "orphaned-running" });
    } else if (task.state === "Retryable") {
      if (task.resume_at !== null && Date.parse(task.resume_at) > options.now_ms) {
        continue;
      }
      ledger = upsertTask(
        ledger,
        transitionTaskRecord(task, "Pending", { now: nowIso })
      );
      ledger = appendRecovery(ledger, taskId, "retry-due", nowIso);
      requeued.push(taskId);
      events.push({ task_id: taskId, event: "retry-due" });
    } else if (task.state === "Passed" || task.state === "Queued") {
      awaitingMerge.push(taskId);
    }
  }
  const dueTasks: RecoveryTask[] = [];
  for (const taskId of Object.keys(ledger.tasks).sort()) {
    const task = taskFor(ledger, taskId);
    if (task.state !== "Pending") continue;
    if (task.resume_at !== null && Date.parse(task.resume_at) > options.now_ms) continue;
    dueTasks.push({ task_id: taskId, state: "Pending", resume_at: task.resume_at });
  }
  return {
    document: ledger,
    expired_leases: expiredLeases.sort(),
    requeued_tasks: requeued,
    due_tasks: dueTasks,
    awaiting_merge: awaitingMerge,
    events,
  };
}


// PR dispatch is already serialized by GitHub and authorized by signed gates.
// These operations only project observed outcomes into the existing ledger;
// they must never be consulted as a replacement merge or execution gate.
export type PrObservationOutcome =
  | { kind: "verified"; state: "success" | "failure"; observedAt: string; merged: boolean }
  | { kind: "awaiting-ci" | "interrupted" };

export async function readVerifiedPrObservation(
  reader: { get(path: string): Promise<unknown> },
  input: { repository: string; repositoryId: number; prNumber: number; branch: string;
    headSha: string; baseSha: string; titleFingerprint: string; runUrl: string; runAttempt: number }
): Promise<PrObservationOutcome> {
  const pull = await reader.get(`repos/${input.repository}/pulls/${input.prNumber}`);
  if (!isJsonRecord(pull) || getJsonNumber(pull, "number") !== input.prNumber ||
      !isJsonRecord(pull.base) || !isJsonRecord(pull.base.repo) || !isJsonRecord(pull.head) ||
      getJsonNumber(pull.base.repo, "id") !== input.repositoryId ||
      getJsonString(pull.base.repo, "full_name") !== input.repository ||
      pull.base.ref !== input.branch || pull.head.sha !== input.headSha ||
      prTitleFingerprint(getJsonString(pull, "title").replace(/[\r\n]/g, " ")) !== input.titleFingerprint ||
      (pull.state === "open" && pull.base.sha !== input.baseSha) ||
      (pull.state !== "open" && !(pull.state === "closed" && pull.merged === true))) {
    return { kind: "interrupted" };
  }
  const statuses = await reader.get(`repos/${input.repository}/commits/${input.headSha}/status`);
  const contexts = gateContextsForBranch(loadGateContract(), input.repository, input.branch);
  const get = (context: string) => latestAttestedStatus(statuses, {
    repository: input.repository, sha: input.headSha, context,
  });
  const governance = get(contexts.pr_governance);
  const merge = get(contexts.merge_validation);
  if (!governance || !merge || governance.state !== merge.state ||
      (governance.state !== "success" && governance.state !== "failure") ||
      governance.target_url !== input.runUrl || merge.target_url !== input.runUrl ||
      statusRunAttempt(governance) !== input.runAttempt || statusRunAttempt(merge) !== input.runAttempt) {
    return { kind: "interrupted" };
  }
  const expectedTitle = `title-sha256=${input.titleFingerprint} `;
  if ([governance, merge].some((status) => {
    const description = originalStatusDescription(status);
    return (status.state === "success" || description.startsWith("title-sha256=")) && !description.startsWith(expectedTitle);
  })) return { kind: "interrupted" };
  const time = Math.min(Date.parse(getJsonString(governance, "created_at")), Date.parse(getJsonString(merge, "created_at")));
  if (!Number.isFinite(time)) return { kind: "interrupted" };
  return { kind: "verified", state: governance.state, observedAt: shaTime(time), merged: pull.merged === true };
}

export function completePrObservation(
  document: StateLedgerDocument,
  taskId: string,
  owner: string,
  leaseId: string,
  outcome: PrObservationOutcome,
  nowMs: number
): { document: StateLedgerDocument; recorded: boolean } {
  let ledger = validateStateLedgerDocument(document);
  const task = ledger.tasks[taskId];
  if (!task || !task.identity.execution_scope.startsWith("pr-governance") || task.state === "Merged") {
    return { document: ledger, recorded: false };
  }
  const lateMergedProof = task.state === "Superseded" &&
    task.last_error === "PR closed; no matching observed signed pass" &&
    outcome.kind === "verified" && outcome.state === "success" && outcome.merged;
  if (task.state === "Superseded" && !lateMergedProof) return { document: ledger, recorded: false };
  const lease = ledger.leases[taskId];
  const owns = lease !== undefined && lease.owner === owner && lease.lease_id === leaseId;
  const now = shaTime(nowMs);
  if (outcome.kind !== "verified") {
    // An ordinary CI hand-off is not a failed source test. Release only the
    // originating observation; an expired or superseded run cannot release a
    // newer observer's lease. A CI completion event can take a fresh lease.
    if (!owns || !lease || task.state !== "Running") return { document: ledger, recorded: false };
    ledger = releaseDocumentLease(ledger, taskId, lease.lease_id, lease.owner);
    ledger = upsertTask(ledger, validateTaskRecord({
      ...task, state: "Pending", failure_class: null, last_error: null,
      resume_at: null, updated_at: now,
    }));
    return { document: appendRecovery(ledger, taskId, `pr-observed-${outcome.kind}`, now), recorded: true };
  }
  const observed = Date.parse(outcome.observedAt);
  if (!Number.isFinite(observed) || observed > nowMs + 60_000) return { document: ledger, recorded: false };
  // The verified signed result can be newer than the originally observed
  // lease even when reconcile-event returned duplicate/in-flight. Never
  // displace a newer observation or an outcome already finalized after it.
  if (!owns && !lateMergedProof && (observed < Date.parse(task.updated_at) ||
      (lease && observed < Date.parse(lease.acquired_at)))) return { document: ledger, recorded: false };
  const state = outcome.state === "failure" ? "Failed" : outcome.merged ? "Merged" : "Passed";
  if (!lease && task.state === state) return { document: ledger, recorded: false };
  if (lease) ledger = releaseDocumentLease(ledger, taskId, lease.lease_id, lease.owner);
  // "code" is the existing non-retryable failure category, not a diagnosis
  // that product code was defective. The signed gate result is a rejection.
  ledger = upsertTask(ledger, validateTaskRecord({
    ...task, state, failure_class: state === "Failed" ? "code" : null,
    last_error: state === "Failed" ? "Signed PR gate rejected; see authoritative gate evidence" : null,
    resume_at: null, updated_at: now,
  }));
  return { document: appendRecovery(ledger, taskId, `pr-observed-${state.toLowerCase()}:${owner}`.slice(0, 128), now), recorded: true };
}

export type ClosedPrObservation = {
  repository_id: number;
  target_ref: string;
  pr_number: number;
  head_sha: string;
  merged: boolean;
  title_fingerprint?: string;
};

/** Closing a PR is an operational fact, not a gate verdict. Only a previously
 * observed signed pass on that exact head can become Merged. */
export function closePrObservations(
  document: StateLedgerDocument,
  closed: ClosedPrObservation,
  nowMs: number,
  observedAtMs = nowMs
): { document: StateLedgerDocument; closed: number } {
  let ledger = validateStateLedgerDocument(document);
  const now = shaTime(nowMs);
  let count = 0;
  for (const task of Object.values(ledger.tasks)) {
    const i = task.identity;
    if (!i.execution_scope.startsWith("pr-governance") || i.repository_id !== closed.repository_id ||
        i.target_ref !== closed.target_ref || i.pr_number !== closed.pr_number ||
        Date.parse(task.updated_at) > observedAtMs || task.state === "Merged" || task.state === "Superseded") continue;
    const lease = ledger.leases[task.task_id];
    // On a merge, leave the exact in-flight gate to publish its own signed
    // verdict first. A closed-unmerged PR cannot authorize a new attempt.
    if (closed.merged && i.head_sha === closed.head_sha && task.state === "Running" &&
        lease && leaseIsActive(lease, nowMs)) continue;
    const title = /^pr-governance:[0-9a-f]{40}:([0-9a-f]{64})$/.exec(i.execution_scope)?.[1];
    const merged = closed.merged && i.head_sha === closed.head_sha &&
      (closed.title_fingerprint === undefined || title === closed.title_fingerprint) &&
      (task.state === "Passed" || task.state === "Queued");
    if (lease) ledger = releaseDocumentLease(ledger, task.task_id, lease.lease_id, lease.owner);
    ledger = upsertTask(ledger, validateTaskRecord({
      ...task, state: merged ? "Merged" : "Superseded", failure_class: null,
      last_error: merged ? null : closed.merged ? "PR closed; no matching observed signed pass" : "PR closed without merge",
      resume_at: null, updated_at: now,
    }));
    ledger = appendRecovery(ledger, task.task_id, merged ? "pr-observed-merged" : "pr-observed-closed", now);
    count++;
  }
  return { document: ledger, closed: count };
}

export type PrLifecycleFacts = {
  repositoryId: number;
  prNumber: number;
  branch: string;
  headSha: string;
  baseSha: string;
  titleFingerprint: string;
  state: "open" | "closed";
  merged: boolean;
  observedAt: number;
};

export function parsePrLifecycleFacts(
  raw: unknown, repository: string, repositoryId: number, prNumber: number, observedAt: number
): PrLifecycleFacts | undefined {
  if (!isJsonRecord(raw) || raw.number !== prNumber || !Number.isFinite(observedAt) ||
      (raw.state !== "open" && raw.state !== "closed") || typeof raw.merged !== "boolean" ||
      !isJsonRecord(raw.base) || !isJsonRecord(raw.base.repo) || !isJsonRecord(raw.head) ||
      raw.base.repo.id !== repositoryId || raw.base.repo.full_name !== repository ||
      typeof raw.base.ref !== "string" || !raw.base.ref || typeof raw.title !== "string" ||
      !/^[0-9a-f]{40}$/.test(getJsonString(raw.head, "sha")) ||
      !/^[0-9a-f]{40}$/.test(getJsonString(raw.base, "sha")) ||
      (raw.state === "open" && raw.merged)) return undefined;
  return {
    repositoryId, prNumber, observedAt, branch: raw.base.ref,
    headSha: getJsonString(raw.head, "sha"), baseSha: getJsonString(raw.base, "sha"),
    titleFingerprint: prTitleFingerprint(raw.title.replace(/[\r\n]/g, " ")),
    state: raw.state, merged: raw.merged,
  };
}

function prInputObsolete(task: TaskRecord, facts: Pick<PrLifecycleFacts, "branch" | "headSha" | "baseSha" | "titleFingerprint">): boolean {
  const i = task.identity;
  if (i.target_ref !== `refs/heads/${facts.branch}` || i.head_sha !== facts.headSha) return true;
  const scope = /^pr-governance:([0-9a-f]{40}):([0-9a-f]{64})$/.exec(i.execution_scope);
  return scope !== null && (scope[1] !== facts.baseSha || scope[2] !== facts.titleFingerprint);
}

type PrReadHint = Pick<PrLifecycleFacts, "branch" | "headSha" | "baseSha" | "titleFingerprint">;

/** Plan only a bounded set of potentially stale observations. Open PR list
 * data is a hint, never closure proof. An unavailable exact read backs off. */
export function planHistoricalPrReads(
  document: StateLedgerDocument, repositoryId: number, open: ReadonlyMap<number, PrReadHint>, nowMs: number, limit: number
): { prNumber: number; taskId: string }[] {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 12) throw new CliError("PR observation read budget is invalid.", 65);
  const chosen = new Map<number, { prNumber: number; taskId: string }>();
  const recentUnverified = new Set(document.recovery.filter(r => r.event === "pr-history-unverified" &&
    nowMs - Date.parse(r.at) < 24 * 60 * 60_000).map(r => document.tasks[r.task_id]?.identity.pr_number));
  const tasks = Object.values(document.tasks).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  for (const task of tasks) {
    const i = task.identity;
    if (chosen.size >= limit) break;
    if (i.repository_id !== repositoryId || i.pr_number === null || !i.execution_scope.startsWith("pr-governance") ||
        ["Merged", "Superseded"].includes(task.state) || chosen.has(i.pr_number) || recentUnverified.has(i.pr_number)) continue;
    const lease = document.leases[task.task_id];
    if (lease && leaseIsActive(lease, nowMs)) continue;
    const current = open.get(i.pr_number);
    if (current && !prInputObsolete(task, current)) continue;
    chosen.set(i.pr_number, { prNumber: i.pr_number, taskId: task.task_id });
  }
  return [...chosen.values()];
}

/** Project only independently fetched lifecycle facts. Never synthesize a
 * historical gate result: an old record without a signed pass stays unverified
 * on closure. A changed head/base/title/branch retires only inactive records. */
export function reconcileHistoricalPrObservation(
  document: StateLedgerDocument, facts: PrLifecycleFacts, nowMs: number
): { document: StateLedgerDocument; retired: number } {
  let ledger = validateStateLedgerDocument(document);
  let count = 0;
  if (facts.state === "closed") {
    const closed = closePrObservations(ledger, {
      repository_id: facts.repositoryId, pr_number: facts.prNumber, target_ref: `refs/heads/${facts.branch}`,
      head_sha: facts.headSha, merged: facts.merged, title_fingerprint: facts.titleFingerprint,
    }, nowMs, facts.observedAt);
    ledger = closed.document;
    count += closed.closed;
  }
  const now = shaTime(nowMs);
  for (const task of Object.values(ledger.tasks)) {
    const i = task.identity;
    if (!i.execution_scope.startsWith("pr-governance") || i.repository_id !== facts.repositoryId ||
        i.pr_number !== facts.prNumber || ["Merged", "Superseded"].includes(task.state) ||
        Date.parse(task.updated_at) > facts.observedAt || !prInputObsolete(task, facts)) continue;
    // If a PR merged, its exact matching in-flight observation still owns its
    // chance to record the result. Unrelated active work is not overwritten.
    const lease = ledger.leases[task.task_id];
    if (lease && leaseIsActive(lease, nowMs)) continue;
    if (lease) ledger = releaseDocumentLease(ledger, task.task_id, lease.lease_id, lease.owner);
    ledger = upsertTask(ledger, validateTaskRecord({ ...task, state: "Superseded",
      failure_class: null, resume_at: null, last_error: "Observed PR input moved; no historical pass inferred", updated_at: now }));
    ledger = appendRecovery(ledger, task.task_id, "pr-history-obsolete", now);
    count++;
  }
  return { document: ledger, retired: count };
}
