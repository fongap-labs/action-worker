import assert from "node:assert/strict";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";
import { prTitleFingerprint } from "../scripts/pr-title-fingerprint.ts";
import { test } from "node:test";
import {
  recoverGovernanceLedger,
  completePrObservation,
  closePrObservations,
  readVerifiedPrObservation,
  parsePrLifecycleFacts,
  planHistoricalPrReads,
  reconcileHistoricalPrObservation,
  reconcileGovernanceEvent,
  type GovernanceEvent,
} from "../scripts/governance-reconcile.ts";
import {
  acquireDocumentLease,
  appendRecovery,
  createEmptyLedger,
  createTaskRecord,
  maintainStateLedger,
  measureStateLedgerCapacity,
  StateLedgerConflictError,
  StateLedgerStore,
  stateShardForRepository,
  taskIdForIdentity,
  transitionTaskRecord,
  upsertTask,
  validateApiBudgetPool,
  validateTaskIdentity,
  type StateLedgerDocument,
  type StateLedgerTransport,
} from "../scripts/state-ledger.ts";

const nowIso = "2026-12-17T00:00:00.000Z";
const nowMs = Date.parse(nowIso);
const headSha = "a".repeat(40);
const mergeSha = "b".repeat(40);
const shard = stateShardForRepository(1810);

function identity(prNumber = 1, overrides: Record<string, unknown> = {}) {
  return validateTaskIdentity({
    repository_id: 1810,
    target_ref: "refs/heads/main",
    pr_number: prNumber,
    merge_group_id: null,
    head_sha: headSha,
    effective_merge_sha: mergeSha,
    workflow_version: "v1",
    policy_digest: "sha256:policy",
    execution_scope: "ci",
    ...overrides,
  });
}

function event(overrides: Partial<GovernanceEvent> = {}): GovernanceEvent {
  return {
    request_id: "request-1",
    kind: "pr-event",
    identity: identity(),
    observed_at: nowIso,
    ...overrides,
  };
}

function baseDocument(): StateLedgerDocument {
  return createEmptyLedger(shard, nowIso);
}

test("reconcile dispatches once, records dedupe, and reports in-flight work", () => {
  const first = reconcileGovernanceEvent(baseDocument(), event(), {
    owner: "controller-a",
    lease_ttl_ms: 60_000,
    now_ms: nowMs,
    new_lease_id: () => "lease-1",
  });
  assert.equal(first.action, "dispatch");
  assert.equal(first.lease_id, "lease-1");
  const taskId = taskIdForIdentity(identity());
  assert.equal(first.task_id, taskId);
  assert.equal(first.document.tasks[taskId]?.state, "Running");
  assert.equal(first.document.tasks[taskId]?.attempts, 1);
  assert.equal(first.document.leases[taskId]?.owner, "controller-a");

  const duplicate = reconcileGovernanceEvent(first.document, event(), {
    owner: "controller-a",
    lease_ttl_ms: 60_000,
    now_ms: nowMs + 1000,
  });
  assert.equal(duplicate.action, "duplicate");
  assert.equal(duplicate.task_id, taskId);
  assert.deepEqual(duplicate.document, first.document);

  const concurrent = reconcileGovernanceEvent(
    first.document,
    event({ request_id: "request-2" }),
    { owner: "controller-b", lease_ttl_ms: 60_000, now_ms: nowMs + 1000 }
  );
  assert.equal(concurrent.action, "in-flight");
  assert.equal(concurrent.lease_id, "lease-1");
  assert.equal(concurrent.document.tasks[taskId]?.attempts, 1);
});

test("budget pause and reserve defer without losing the task", () => {
  const at = nowMs;
  const pool = validateApiBudgetPool({
    pool_id: "app-installation-core",
    limit: 1000,
    window_seconds: 3600,
    window_resets_at: new Date(at + 3_600_000).toISOString(),
    used: 750,
    requests: { P0: 0, P1: 0, P2: 0, P3: 750, P4: 0 },
    paused_until: null,
    paused_reason: null,
  });
  const deferred = reconcileGovernanceEvent(
    baseDocument(),
    event({ priority: "P3" }),
    { owner: "controller", lease_ttl_ms: 60_000, now_ms: at, budget: pool }
  );
  assert.equal(deferred.action, "deferred-budget");
  const taskId = taskIdForIdentity(identity());
  assert.equal(deferred.resume_at, pool.window_resets_at);
  assert.equal(deferred.document.tasks[taskId]?.state, "Pending");
  assert.equal(deferred.document.tasks[taskId]?.resume_at, pool.window_resets_at);
  assert.equal(deferred.document.leases[taskId], undefined);
  assert.equal(Object.keys(deferred.document.dedupe).length, 0);

  const paused = validateApiBudgetPool({
    ...pool,
    pool_id: "app-secondary",
    paused_until: new Date(at + 60_000).toISOString(),
    paused_reason: "secondary rate limit",
  });
  const pausedResult = reconcileGovernanceEvent(
    baseDocument(),
    event({ priority: "P0" }),
    { owner: "controller", lease_ttl_ms: 60_000, now_ms: at, budget: paused }
  );
  assert.equal(pausedResult.action, "deferred-budget");
  assert.equal(pausedResult.resume_at, new Date(at + 60_000).toISOString());

  // Once the budget window resets, the same event is dispatched; the
  // deferred request was never recorded as processed.
  const resetMs = Date.parse(pool.window_resets_at) + 1;
  const dispatched = reconcileGovernanceEvent(
    deferred.document,
    event({ priority: "P3" }),
    {
      owner: "controller",
      lease_ttl_ms: 60_000,
      now_ms: resetMs,
      budget: pool,
      new_lease_id: () => "lease-after-reset",
    }
  );
  assert.equal(dispatched.action, "dispatch");
  assert.equal(dispatched.lease_id, "lease-after-reset");
  assert.equal(dispatched.document.tasks[taskId]?.state, "Running");
  assert.equal(dispatched.document.tasks[taskId]?.attempts, 1);
});

test("retryable tasks wait for resume time and deterministic failures need new input", () => {
  let document = baseDocument();
  const task = createTaskRecord(identity(), nowIso);
  const taskId = task.task_id;
  const running = transitionTaskRecord(task, "Running", { now: nowIso });
  const retryable = transitionTaskRecord(running, "Retryable", {
    now: nowIso,
    failureClass: "infrastructure",
    lastError: "secondary rate limit",
    resumeAt: new Date(nowMs + 5000).toISOString(),
  });
  document = upsertTask(document, retryable);
  const waiting = reconcileGovernanceEvent(document, event({ request_id: "r1" }), {
    owner: "controller",
    lease_ttl_ms: 60_000,
    now_ms: nowMs + 1000,
  });
  assert.equal(waiting.action, "deferred-retry");
  assert.equal(waiting.resume_at, new Date(nowMs + 5000).toISOString());
  const resumed = reconcileGovernanceEvent(document, event({ request_id: "r2" }), {
    owner: "controller",
    lease_ttl_ms: 60_000,
    now_ms: nowMs + 5000,
    new_lease_id: () => "lease-resumed",
  });
  assert.equal(resumed.action, "dispatch");
  assert.equal(resumed.document.tasks[taskId]?.attempts, 2);

  let failedDoc = baseDocument();
  const failedTask = createTaskRecord(identity(2), nowIso);
  const failedId = failedTask.task_id;
  const failed = transitionTaskRecord(
    transitionTaskRecord(failedTask, "Running", { now: nowIso }),
    "Failed",
    { now: nowIso, failureClass: "code", lastError: "compile error" }
  );
  failedDoc = upsertTask(failedDoc, failed);
  const blocked = reconcileGovernanceEvent(
    failedDoc,
    event({ identity: identity(2), request_id: "f1" }),
    { owner: "controller", lease_ttl_ms: 60_000, now_ms: nowMs }
  );
  assert.equal(blocked.action, "blocked-failed");
  assert.equal(blocked.reason, "compile error");
  const retried = reconcileGovernanceEvent(
    failedDoc,
    event({ identity: identity(2), request_id: "f2", valid_input_changed: true }),
    { owner: "controller", lease_ttl_ms: 60_000, now_ms: nowMs }
  );
  assert.equal(retried.action, "dispatch");
  assert.equal(retried.document.tasks[failedId]?.state, "Running");
  assert.equal(retried.document.tasks[failedId]?.attempts, 2);
});

test("terminal verdicts are reused and orphaned running tasks recover with a new lease", () => {
  const tasks: StateLedgerDocument = baseDocument();
  const create = (prNumber: number, state: "Passed" | "Queued" | "Merged" | "Superseded") => {
    let record = createTaskRecord(identity(prNumber), nowIso);
    if (state === "Superseded") {
      record = transitionTaskRecord(record, "Superseded", { now: nowIso });
    } else {
      record = transitionTaskRecord(record, "Passed", {
        now: nowIso,
      });
    }
    return record;
  };
  // Passed/Queued/Merged require the legal chain; build each explicitly.
  let passed = createTaskRecord(identity(3), nowIso);
  passed = transitionTaskRecord(passed, "Running", { now: nowIso });
  passed = transitionTaskRecord(passed, "Passed", { now: nowIso });
  let queued = createTaskRecord(identity(4), nowIso);
  queued = transitionTaskRecord(queued, "Running", { now: nowIso });
  queued = transitionTaskRecord(queued, "Passed", { now: nowIso });
  queued = transitionTaskRecord(queued, "Queued", { now: nowIso });
  let merged = createTaskRecord(identity(5), nowIso);
  merged = transitionTaskRecord(merged, "Running", { now: nowIso });
  merged = transitionTaskRecord(merged, "Passed", { now: nowIso });
  merged = transitionTaskRecord(merged, "Queued", { now: nowIso });
  merged = transitionTaskRecord(merged, "Merged", { now: nowIso });
  const superseded = create(6, "Superseded");
  const ledger = upsertTask(
    upsertTask(upsertTask(upsertTask(upsertTask(tasks, passed), queued), merged), superseded),
    transitionTaskRecord(
      transitionTaskRecord(createTaskRecord(identity(7), nowIso), "Running", { now: nowIso }),
      "Failed",
      { now: nowIso, failureClass: "merge", lastError: "merge operation failed" }
    )
  );
  assert.equal(
    reconcileGovernanceEvent(ledger, event({ identity: identity(3), request_id: "p" }), {
      owner: "c",
      lease_ttl_ms: 1000,
      now_ms: nowMs,
    }).action,
    "reuse-evidence"
  );
  assert.equal(
    reconcileGovernanceEvent(ledger, event({ identity: identity(4), request_id: "q" }), {
      owner: "c",
      lease_ttl_ms: 1000,
      now_ms: nowMs,
    }).action,
    "reuse-evidence"
  );
  assert.equal(
    reconcileGovernanceEvent(ledger, event({ identity: identity(5), request_id: "m" }), {
      owner: "c",
      lease_ttl_ms: 1000,
      now_ms: nowMs,
    }).action,
    "already-merged"
  );
  assert.equal(
    reconcileGovernanceEvent(ledger, event({ identity: identity(6), request_id: "s" }), {
      owner: "c",
      lease_ttl_ms: 1000,
      now_ms: nowMs,
    }).action,
    "superseded"
  );

  // Running task with an expired lease is recovered before dispatch.
  let orphanDoc = baseDocument();
  const orphan = createTaskRecord(identity(8), nowIso);
  const orphanId = orphan.task_id;
  orphanDoc = upsertTask(
    orphanDoc,
    transitionTaskRecord(orphan, "Running", { now: nowIso })
  );
  orphanDoc = acquireDocumentLease(
    orphanDoc,
    orphanId,
    "controller-old",
    1000,
    nowMs,
    () => "old-lease"
  ).document;
  const recovered = reconcileGovernanceEvent(
    orphanDoc,
    event({ identity: identity(8), request_id: "o1" }),
    {
      owner: "controller-new",
      lease_ttl_ms: 60_000,
      now_ms: nowMs + 2000,
      new_lease_id: () => "new-lease",
    }
  );
  assert.equal(recovered.action, "dispatch");
  assert.equal(recovered.lease_id, "new-lease");
  assert.equal(recovered.document.tasks[orphanId]?.attempts, 2);
  assert.equal(recovered.document.leases[orphanId]?.owner, "controller-new");
  assert.ok(
    recovered.document.recovery.some(
      (entry) => entry.task_id === orphanId && entry.event === "lease-expired"
    )
  );
  assert.equal(ledger.tasks[taskIdForIdentity(identity(7))]?.state, "Failed");
});

test("recovery sweep requeues orphaned and due tasks without touching active work", () => {
  let document = baseDocument();
  const addRunning = (prNumber: number, atMs: number, ttl: number, leaseId: string) => {
    const task = createTaskRecord(identity(prNumber), nowIso);
    const id = task.task_id;
    document = upsertTask(document, transitionTaskRecord(task, "Running", { now: nowIso }));
    document = acquireDocumentLease(document, id, "controller", ttl, atMs, () => leaseId).document;
    return id;
  };
  const expiredTask = addRunning(20, nowMs - 10_000, 1000, "expired-lease");
  const activeTask = addRunning(21, nowMs, 60_000, "active-lease");
  document = acquireDocumentLease(document, "other-key", "controller", 1000, nowMs - 10_000, () => "other-lease").document;

  const dueRetry = createTaskRecord(identity(22), nowIso);
  const dueRetryId = dueRetry.task_id;
  let retry = transitionTaskRecord(dueRetry, "Running", { now: nowIso });
  retry = transitionTaskRecord(retry, "Retryable", {
    now: nowIso,
    failureClass: "infrastructure",
    resumeAt: new Date(nowMs - 1000).toISOString(),
  });
  document = upsertTask(document, retry);
  const futureRetry = createTaskRecord(identity(23), nowIso);
  const futureRetryId = futureRetry.task_id;
  let future = transitionTaskRecord(futureRetry, "Running", { now: nowIso });
  future = transitionTaskRecord(future, "Retryable", {
    now: nowIso,
    failureClass: "merge",
    resumeAt: new Date(nowMs + 60_000).toISOString(),
  });
  document = upsertTask(document, future);

  const duePending = createTaskRecord(identity(24), nowIso);
  const duePendingId = duePending.task_id;
  document = upsertTask(document, duePending);
  const futurePending = createTaskRecord(identity(25), nowIso);
  const futurePendingId = futurePending.task_id;
  document = upsertTask(document, {
    ...futurePending,
    resume_at: new Date(nowMs + 60_000).toISOString(),
  });

  const passed = transitionTaskRecord(
    transitionTaskRecord(createTaskRecord(identity(26), nowIso), "Running", { now: nowIso }),
    "Passed",
    { now: nowIso }
  );
  const passedId = passed.task_id;
  document = upsertTask(document, passed);
  let queued = createTaskRecord(identity(27), nowIso);
  queued = transitionTaskRecord(queued, "Running", { now: nowIso });
  queued = transitionTaskRecord(queued, "Passed", { now: nowIso });
  queued = transitionTaskRecord(queued, "Queued", { now: nowIso });
  const queuedId = queued.task_id;
  document = upsertTask(document, queued);

  const summary = recoverGovernanceLedger(document, { now_ms: nowMs });
  assert.deepEqual(summary.expired_leases.sort(), ["other-key", expiredTask].sort());
  assert.deepEqual(summary.requeued_tasks.sort(), [expiredTask, dueRetryId].sort());
  assert.deepEqual(
    summary.due_tasks.map((entry) => entry.task_id).sort(),
    [expiredTask, dueRetryId, duePendingId].sort()
  );
  assert.deepEqual(summary.awaiting_merge.sort(), [passedId, queuedId].sort());
  assert.equal(summary.document.tasks[expiredTask]?.state, "Pending");
  assert.equal(summary.document.tasks[activeTask]?.state, "Running");
  assert.equal(summary.document.leases[activeTask]?.lease_id, "active-lease");
  assert.equal(summary.document.tasks[dueRetryId]?.state, "Pending");
  assert.equal(summary.document.tasks[futureRetryId]?.state, "Retryable");
  assert.equal(summary.document.tasks[futurePendingId]?.state, "Pending");
  assert.equal(summary.document.tasks[futurePendingId]?.resume_at, new Date(nowMs + 60_000).toISOString());
  assert.equal(summary.document.leases[expiredTask], undefined);
  assert.equal(summary.document.leases["other-key"], undefined);
  assert.ok(
    summary.document.recovery.some(
      (entry) => entry.task_id === expiredTask && entry.event === "orphaned-running"
    )
  );
  assert.ok(
    summary.document.recovery.some(
      (entry) => entry.task_id === dueRetryId && entry.event === "retry-due"
    )
  );
});

test("T04/T05: a new head retires older attempts and terminal summaries block replays", () => {
  const oldIdentity = identity(30, {
    head_sha: "c".repeat(40),
    effective_merge_sha: "c".repeat(40),
  });
  const newIdentity = identity(30, {
    head_sha: "d".repeat(40),
    effective_merge_sha: "d".repeat(40),
  });
  const first = reconcileGovernanceEvent(
    baseDocument(),
    event({ identity: oldIdentity, request_id: "old-1" }),
    { owner: "a", lease_ttl_ms: 60_000, now_ms: nowMs, new_lease_id: () => "lease-old" }
  );
  assert.equal(first.action, "dispatch");
  const oldId = taskIdForIdentity(oldIdentity);
  const second = reconcileGovernanceEvent(
    first.document,
    event({ identity: newIdentity, request_id: "new-1" }),
    {
      owner: "b",
      lease_ttl_ms: 60_000,
      now_ms: nowMs + 120_000,
      new_lease_id: () => "lease-new",
    }
  );
  assert.equal(second.action, "dispatch");
  assert.equal(second.document.tasks[oldId]?.state, "Superseded");
  const newId = taskIdForIdentity(newIdentity);

  // A late replay of the old event must not supersede the current running head.
  const replay = reconcileGovernanceEvent(
    second.document,
    event({ identity: oldIdentity, request_id: "old-replay" }),
    { owner: "c", lease_ttl_ms: 60_000, now_ms: nowMs + 180_000 }
  );
  assert.equal(replay.action, "superseded");
  assert.equal(replay.document.tasks[newId]?.state, "Running");

  const maintained = maintainStateLedger(replay.document, {
    now_ms: nowMs + 8 * 24 * 60 * 60 * 1000,
  });
  assert.equal(maintained.document.tasks[oldId], undefined);
  assert.equal(maintained.document.terminal[oldId]?.state, "Superseded");
  const afterRetention = reconcileGovernanceEvent(
    maintained.document,
    event({ identity: oldIdentity, request_id: "old-replay-2" }),
    { owner: "d", lease_ttl_ms: 60_000, now_ms: nowMs + 9 * 24 * 60 * 60 * 1000 }
  );
  assert.equal(afterRetention.action, "superseded");
  assert.equal(afterRetention.document.tasks[newId]?.state, "Running");

  let failedDoc = baseDocument();
  const failedIdentity = identity(31);
  const failedId = taskIdForIdentity(failedIdentity);
  failedDoc = upsertTask(
    failedDoc,
    transitionTaskRecord(
      transitionTaskRecord(createTaskRecord(failedIdentity, nowIso), "Running", { now: nowIso }),
      "Failed",
      { now: nowIso, failureClass: "code", lastError: "compile error" }
    )
  );
  const failedMaintained = maintainStateLedger(failedDoc, {
    now_ms: nowMs + 31 * 24 * 60 * 60 * 1000,
  });
  assert.equal(failedMaintained.document.tasks[failedId], undefined);
  assert.equal(failedMaintained.document.terminal[failedId]?.state, "Failed");
  const blocked = reconcileGovernanceEvent(
    failedMaintained.document,
    event({ identity: failedIdentity, request_id: "failed-replay" }),
    { owner: "e", lease_ttl_ms: 60_000, now_ms: nowMs + 31 * 24 * 60 * 60 * 1000 }
  );
  assert.equal(blocked.action, "blocked-failed");
  assert.equal(blocked.reason, "compile error");
  const retried = reconcileGovernanceEvent(
    failedMaintained.document,
    event({ identity: failedIdentity, request_id: "failed-retry", valid_input_changed: true }),
    {
      owner: "e",
      lease_ttl_ms: 60_000,
      now_ms: nowMs + 31 * 24 * 60 * 60 * 1000,
      new_lease_id: () => "lease-retry",
    }
  );
  assert.equal(retried.action, "dispatch");
  assert.equal(retried.document.terminal[failedId], undefined);
});

test("P7: replayed events and hourly sweeps stay bounded instead of growing forever", async () => {
  class CountingTransport implements StateLedgerTransport {
    readonly files = new Map<string, { content: string; version: string }>();
    writes = 0;
    #counter = 0;
    async read(path: string) {
      return this.files.get(path) ?? null;
    }
    async write(path: string, content: string, expectedVersion: string | null) {
      const existing = this.files.get(path);
      if ((existing?.version ?? null) !== expectedVersion) {
        throw new StateLedgerConflictError();
      }
      this.writes += 1;
      this.#counter += 1;
      const version = `v${this.#counter}`;
      this.files.set(path, { content, version });
      return { version };
    }
  }
  const transport = new CountingTransport();
  const key = Buffer.alloc(32, 7);
  const namespace = "fongap-labs/action-worker";
  const shard = stateShardForRepository(1810);
  let clock = nowMs;
  const store = new StateLedgerStore({ key, namespace, transport, now: () => new Date(clock) });
  const dispatched: GovernanceEvent[] = [];
  for (let pr = 100; pr < 110; pr += 1) {
    for (let head = 0; head < 5; head += 1) {
      const sha = head.toString(16).repeat(40).slice(0, 40);
      dispatched.push(
        event({
          identity: identity(pr, { head_sha: sha, effective_merge_sha: sha }),
          request_id: `pr-${pr}-${head}`,
        })
      );
    }
  }
  const sequence = [];
  for (const entry of dispatched) {
    // Three redeliveries arrive while the first attempt is still fresh, then
    // the next head of the same pull request arrives two minutes later.
    sequence.push(entry);
    for (let index = 1; index <= 3; index += 1) {
      sequence.push({ ...entry, request_id: `${entry.request_id}-replay-${index}` });
    }
  }
  for (const [index, entry] of sequence.entries()) {
    clock += index % 4 === 0 ? 120_000 : 1000;
    await store.update(shard, (current, now) => {
      const ledger = current ?? createEmptyLedger(shard, now.toISOString());
      const reconciled = reconcileGovernanceEvent(ledger, entry, {
        owner: `run-${clock}`,
        lease_ttl_ms: 60_000,
        now_ms: now.getTime(),
        new_lease_id: () => `lease-${clock}`,
      }).document;
      return maintainStateLedger(reconciled, { now_ms: now.getTime() }).document;
    });
  }
  const eventWrites = transport.writes;
  assert.equal(
    eventWrites,
    dispatched.length,
    `one write per real change expected, got ${eventWrites} for ${sequence.length} calls`
  );
  for (let hour = 0; hour < 24 * 30; hour += 1) {
    clock += 3_600_000;
    await store.update(shard, (current, now) =>
      maintainStateLedger(current ?? createEmptyLedger(shard, now.toISOString()), {
        now_ms: now.getTime(),
      }).document
    );
  }
  const final = (await store.read(shard))?.document;
  assert.ok(final);
  const capacity = measureStateLedgerCapacity(final);
  assert.equal(capacity.level, "ok");
  assert.equal(Object.keys(final.tasks).length, 10);
  assert.equal(Object.keys(final.terminal).length, 40);
  assert.ok(transport.writes < sequence.length, "optimized writes must stay below one per call");
});

test("observed CI hand-off releases its lease and a legitimate completion records the actual signed outcome", () => {
  const subject = identity(1, { execution_scope: "pr-governance:base:title" });
  const first = reconcileGovernanceEvent(baseDocument(), event({ identity: subject }), {
    owner: "run-1-1", lease_ttl_ms: 60_000, now_ms: nowMs, new_lease_id: () => "lease-1",
  });
  const taskId = first.task_id;
  const deferred = completePrObservation(first.document, taskId, "run-1-1", "lease-1", { kind: "awaiting-ci" }, nowMs + 1000);
  assert.equal(deferred.recorded, true);
  assert.equal(deferred.document.tasks[taskId]?.state, "Pending");
  assert.equal(deferred.document.tasks[taskId]?.failure_class, null);
  assert.equal(deferred.document.leases[taskId], undefined);
  const second = reconcileGovernanceEvent(deferred.document, event({ identity: subject, request_id: "ci-completed-1", kind: "ci-completed" }), {
    owner: "run-2-1", lease_ttl_ms: 60_000, now_ms: nowMs + 2000, new_lease_id: () => "lease-2",
  });
  assert.equal(second.action, "dispatch");
  const stale = completePrObservation(second.document, taskId, "run-1-1", "lease-1", { kind: "interrupted" }, nowMs + 3000);
  assert.deepEqual(stale.document, second.document);
  const outcome = { kind: "verified", state: "success", merged: false, observedAt: new Date(nowMs + 3000).toISOString() } as const;
  const done = completePrObservation(second.document, taskId, "run-2-1", "lease-2", outcome, nowMs + 4000);
  assert.equal(done.document.tasks[taskId]?.state, "Passed");
  assert.equal(done.document.leases[taskId], undefined);
  assert.equal(completePrObservation(done.document, taskId, "run-2-1", "lease-2", outcome, nowMs + 5000).recorded, false);
  const closed = closePrObservations(done.document, { repository_id: 1810, pr_number: 1, target_ref: "refs/heads/main", head_sha: headSha, merged: true }, nowMs + 6000);
  assert.equal(closed.closed, 1);
  assert.equal(closed.document.tasks[taskId]?.state, "Merged");
  assert.equal(closePrObservations(closed.document, { repository_id: 1810, pr_number: 1, target_ref: "refs/heads/main", head_sha: headSha, merged: true }, nowMs + 7000).closed, 0);
});

test("a verified newer gate observation can close an expired/duplicate observer without granting permission", () => {
  const subject = identity(1, { execution_scope: "pr-governance" });
  const first = reconcileGovernanceEvent(baseDocument(), event({ identity: subject }), {
    owner: "run-1-1", lease_ttl_ms: 60_000, now_ms: nowMs, new_lease_id: () => "lease-1",
  });
  const taskId = first.task_id;
  const stale = completePrObservation(first.document, taskId, "run-2-1", "", { kind: "verified", state: "failure", merged: false, observedAt: new Date(nowMs - 1000).toISOString() }, nowMs+3000);
  assert.equal(stale.recorded, false);
  const done = completePrObservation(first.document, taskId, "run-2-1", "", { kind: "verified", state: "failure", merged: false, observedAt: new Date(nowMs + 2000).toISOString() }, nowMs+3000);
  assert.equal(done.document.tasks[taskId]?.state, "Failed");
  assert.match(done.document.tasks[taskId]?.last_error ?? "", /Signed PR gate rejected/);
  assert.equal(done.document.leases[taskId], undefined);
});

test("PR closure does not turn missing proof, a different head, unmerged work or unrelated tasks into success", () => {
  const subject = identity(1, { execution_scope: "pr-governance" });
  const first = reconcileGovernanceEvent(baseDocument(), event({ identity: subject }), {
    owner: "run-1-1", lease_ttl_ms: 60_000, now_ms: nowMs, new_lease_id: () => "lease-1",
  });
  const closed = { repository_id: 1810, pr_number: 1, target_ref: "refs/heads/main", head_sha: headSha, merged: true };
  assert.equal(closePrObservations(first.document, closed, nowMs+1000).closed, 0, "keep an active matching observation");
  const expired = closePrObservations(first.document, closed, nowMs+61_000);
  assert.equal(expired.document.tasks[first.task_id]?.state, "Superseded");
  assert.match(expired.document.tasks[first.task_id]?.last_error ?? "", /no matching observed signed pass/);
  const late = completePrObservation(expired.document, first.task_id, "run-1-1", "lease-1", { kind: "verified", state: "success", merged: true, observedAt: new Date(nowMs+60_000).toISOString() }, nowMs+62_000);
  assert.equal(late.document.tasks[first.task_id]?.state, "Merged");
  const other = closePrObservations(first.document, { ...closed, pr_number: 2 }, nowMs+1000);
  assert.equal(other.closed, 0);
  const abandoned = closePrObservations(first.document, { ...closed, merged: false }, nowMs+1000);
  assert.equal(abandoned.document.tasks[first.task_id]?.state, "Superseded");
  assert.equal(abandoned.document.leases[first.task_id], undefined);
});

test("actual outcome requires both latest signed gates from the exact PR, head, branch, run and attempt", async () => {
  const repository = "fongap-labs/ai-gateway";
  const title = "fix: example";
  const titleFingerprint = prTitleFingerprint(title);
  const baseSha = "c".repeat(40);
  const input = { repository, repositoryId: 1810, prNumber: 1, branch: "main", headSha, baseSha, titleFingerprint, runUrl: "https://github.com/fongap-labs/action-worker/actions/runs/123", runAttempt: 2 };
  const pull = { number: 1, title, state: "open", merged: false, base: { ref: "main", sha: baseSha, repo: { id: 1810, full_name: repository } }, head: { sha: headSha } };
  const statuses = ["PR Governance", "validate-merge"].map(context => ({ context, state: "success", description: `title-sha256=${titleFingerprint} fixture`, target_url: input.runUrl, created_at: nowIso }));
  const read = (rows: unknown, live: unknown = pull) => readVerifiedPrObservation({ async get(path) {
    return path.endsWith("/pulls/1") ? live : { statuses: rows };
  } }, input);
  const signed = attestFixtureStatuses(statuses, repository, headSha, 2);
  assert.deepEqual(await read(signed), { kind: "verified", state: "success", observedAt: nowIso, merged: false });
  assert.deepEqual(await read(signed, { ...pull, state: "closed", merged: true }), { kind: "verified", state: "success", observedAt: nowIso, merged: true });
  assert.deepEqual(await read(statuses), { kind: "interrupted" });
  assert.deepEqual(await read(signed.slice(0, 1)), { kind: "interrupted" });
  assert.deepEqual(await read(attestFixtureStatuses(statuses, repository, headSha, 1)), { kind: "interrupted" });
  assert.deepEqual(await read(signed, { ...pull, head: { sha: "b".repeat(40) } }), { kind: "interrupted" });
  assert.deepEqual(await read(signed, { ...pull, title: "fix: changed" }), { kind: "interrupted" });
  assert.deepEqual(await read(signed, { ...pull, base: { ...pull.base, sha: "b".repeat(40) } }), { kind: "interrupted" });
  assert.deepEqual(await read(attestFixtureStatuses(statuses.map(s => ({ ...s, description: "wrong title" })), repository, headSha, 2)), { kind: "interrupted" });
  assert.deepEqual(await read(attestFixtureStatuses([statuses[0], { ...statuses[1], state: "failure" }], repository, headSha, 2)), { kind: "interrupted" });
  assert.deepEqual(await read(attestFixtureStatuses(statuses.map(s => ({ ...s, state: "failure" })), repository, headSha, 2)), { kind: "verified", state: "failure", observedAt: nowIso, merged: false });
});

test("historical observation reads are bounded, back off on unavailable evidence, and never infer closure from an open-list hint", () => {
  const title = prTitleFingerprint("fix: example");
  const base = "c".repeat(40);
  const i = identity(1, { execution_scope: `pr-governance:${base}:${title}` });
  const old = createTaskRecord(i, nowIso);
  const unrelated = createTaskRecord(identity(2, { execution_scope: "ci" }), nowIso);
  const unverified = createTaskRecord(identity(3, { execution_scope: "pr-governance" }), nowIso);
  let doc = upsertTask(upsertTask(upsertTask(baseDocument(), old), unrelated), unverified);
  doc = appendRecovery(doc, unverified.task_id, "pr-history-unverified", nowIso);
  const current = { branch: "main", headSha, baseSha: base, titleFingerprint: title };
  assert.deepEqual(planHistoricalPrReads(doc, 1810, new Map([[1, current]]), nowMs+1000, 12), []);
  assert.deepEqual(planHistoricalPrReads(doc, 1810, new Map(), nowMs+1000, 1), [{ prNumber: 1, taskId: old.task_id }]);
  assert.deepEqual(planHistoricalPrReads(doc, 1810, new Map([[1, { ...current, titleFingerprint: "d".repeat(64) }]]), nowMs+1000, 1), [{ prNumber: 1, taskId: old.task_id }]);
  assert.deepEqual(planHistoricalPrReads(doc, 1810, new Map([[1, current]]), nowMs+25*60*60_000, 1), [{ prNumber: 3, taskId: unverified.task_id }]);
  assert.equal(planHistoricalPrReads(doc, 1810, new Map(), nowMs+1000, 0).length, 0);
  assert.equal(doc.tasks[old.task_id]?.state, "Pending");
});

test("historical exact PR metadata retires stale observations, protects active/new work, and does not invent a pass", () => {
  const repository = "fongap-labs/ai-gateway";
  const title = "fix: example";
  const scope = `pr-governance:${"c".repeat(40)}:${prTitleFingerprint(title)}`;
  const old = createTaskRecord(identity(1, { execution_scope: scope }), nowIso);
  const ledger = upsertTask(baseDocument(), old);
  const raw = { number: 1, title, state: "closed", merged: true,
    base: { ref: "main", sha: "c".repeat(40), repo: { id: 1810, full_name: repository } },
    head: { sha: headSha } };
  const facts = parsePrLifecycleFacts(raw, repository, 1810, 1, nowMs+1000)!;
  assert.ok(facts);
  const retired = reconcileHistoricalPrObservation(ledger, facts, nowMs+2000);
  assert.equal(retired.retired, 1);
  assert.equal(retired.document.tasks[old.task_id]?.state, "Superseded");
  assert.match(retired.document.tasks[old.task_id]?.last_error ?? "", /no matching observed signed pass/);
  const newer = upsertTask(ledger, { ...old, updated_at: new Date(nowMs+1500).toISOString() });
  assert.equal(reconcileHistoricalPrObservation(newer, facts, nowMs+2000).retired, 0);
  assert.equal(parsePrLifecycleFacts({ ...raw, base: { ...raw.base, repo: { id: 999, full_name: repository } } }, repository, 1810, 1, nowMs+1000), undefined);
  const open = parsePrLifecycleFacts({ ...raw, state: "open", merged: false, title: "fix: changed" }, repository, 1810, 1, nowMs+1000)!;
  assert.equal(reconcileHistoricalPrObservation(ledger, open, nowMs+2000).document.tasks[old.task_id]?.state, "Superseded");
  const passed = { ...old, state: "Passed" as const };
  const exact = reconcileHistoricalPrObservation(upsertTask(ledger, passed), facts, nowMs+2000);
  assert.equal(exact.document.tasks[old.task_id]?.state, "Merged");
  const changed = parsePrLifecycleFacts({ ...raw, title: "fix: changed" }, repository, 1810, 1, nowMs+1000)!;
  assert.equal(reconcileHistoricalPrObservation(upsertTask(ledger, passed), changed, nowMs+2000).document.tasks[old.task_id]?.state, "Superseded");
});
