import assert from "node:assert/strict";
import { test } from "node:test";
import {
  recoverGovernanceLedger,
  reconcileGovernanceEvent,
  type GovernanceEvent,
} from "../scripts/governance-reconcile.ts";
import {
  acquireDocumentLease,
  createEmptyLedger,
  createTaskRecord,
  stateShardForRepository,
  taskIdForIdentity,
  transitionTaskRecord,
  upsertTask,
  validateApiBudgetPool,
  validateTaskIdentity,
  type StateLedgerDocument,
} from "../scripts/state-ledger.ts";

const nowIso = "2026-12-17T00:00:00.000Z";
const nowMs = Date.parse(nowIso);
const headSha = "a".repeat(40);
const mergeSha = "b".repeat(40);
const shard = stateShardForRepository(1810);

function identity(prNumber = 1) {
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
