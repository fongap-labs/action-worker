import assert from "node:assert/strict";
import { test } from "node:test";
import {
  reconcileGovernanceEvent,
  recoverGovernanceLedger,
} from "../scripts/governance-reconcile.ts";
import {
  createEmptyLedger,
  stateShardForRepository,
  taskIdForIdentity,
  validateApiBudgetPool,
  validateTaskIdentity,
} from "../scripts/state-ledger.ts";

const now = Date.parse("2026-12-17T00:00:00.000Z");
const nowIso = new Date(now).toISOString();
const shard = stateShardForRepository(1810);

function identity(prNumber: number, head: string) {
  return validateTaskIdentity({
    repository_id: 1810,
    target_ref: "refs/heads/main",
    pr_number: prNumber,
    merge_group_id: null,
    head_sha: head,
    effective_merge_sha: head,
    workflow_version: "stress-v1",
    policy_digest: "stress-policy",
    execution_scope: "pr-governance",
  });
}

test("100 duplicate deliveries dispatch exactly one task and lease", () => {
  let document = createEmptyLedger(shard, nowIso);
  const head = "a".repeat(40);
  const current = identity(1, head);
  const taskId = taskIdForIdentity(current);
  for (let index = 0; index < 100; index += 1) {
    const result = reconcileGovernanceEvent(
      document,
      {
        request_id: "same-delivery",
        kind: "pr-event",
        identity: current,
        observed_at: nowIso,
      },
      {
        owner: "controller",
        lease_ttl_ms: 60_000,
        now_ms: now,
        new_lease_id: () => `lease-${index}`,
      }
    );
    assert.equal(result.action, index === 0 ? "dispatch" : "duplicate");
    document = result.document;
  }
  assert.equal(Object.keys(document.tasks).length, 1);
  assert.equal(Object.keys(document.leases).length, 1);
  assert.equal(Object.keys(document.dedupe).length, 1);
  assert.equal(document.tasks[taskId]?.attempts, 1);
  assert.equal(document.leases[taskId]?.lease_id, "lease-0");
});

test("10 consecutive revisions create 10 scoped tasks without collapsing identities", () => {
  let document = createEmptyLedger(shard, nowIso);
  const ids = new Set<string>();
  for (let revision = 1; revision <= 10; revision += 1) {
    const head = revision.toString(16).padStart(40, "0");
    const current = identity(7, head);
    const result = reconcileGovernanceEvent(
      document,
      {
        request_id: `revision-${revision}`,
        kind: "pr-event",
        identity: current,
        observed_at: nowIso,
      },
      {
        owner: "controller",
        lease_ttl_ms: 60_000,
        now_ms: now + revision * 1000,
        new_lease_id: () => `lease-${revision}`,
      }
    );
    assert.equal(result.action, "dispatch");
    document = result.document;
    ids.add(result.task_id);
  }
  assert.equal(ids.size, 10);
  assert.equal(Object.keys(document.tasks).length, 10);
  assert.equal(Object.keys(document.leases).length, 10);
  for (const task of Object.values(document.tasks)) {
    assert.equal(task.attempts, 1);
    assert.equal(task.state, "Running");
  }
});

test("50 deliveries deferred by rate-limit pause resume once after reset", () => {
  const budget = validateApiBudgetPool({
    pool_id: "installation-core",
    limit: 1000,
    window_seconds: 3600,
    window_resets_at: new Date(now + 3_600_000).toISOString(),
    used: 750,
    requests: { P0: 0, P1: 0, P2: 0, P3: 750, P4: 0 },
    paused_until: null,
    paused_reason: null,
  });
  let document = createEmptyLedger(shard, nowIso);
  const current = identity(9, "b".repeat(40));
  for (let index = 0; index < 50; index += 1) {
    const result = reconcileGovernanceEvent(
      document,
      {
        request_id: "rate-limited-delivery",
        kind: "pr-event",
        identity: current,
        observed_at: nowIso,
      },
      {
        owner: "controller",
        lease_ttl_ms: 60_000,
        now_ms: now + 1000,
        budget,
        priority: "P3",
      }
    );
    assert.equal(result.action, index === 0 ? "deferred-budget" : "deferred-retry");
    document = result.document;
    assert.equal(Object.keys(document.dedupe).length, 0);
  }
  const resumeAt = Date.parse(document.tasks[taskIdForIdentity(current)]?.resume_at ?? "");
  assert.equal(resumeAt, Date.parse(budget.window_resets_at));
  const dispatched = reconcileGovernanceEvent(
    document,
    {
      request_id: "rate-limited-delivery",
      kind: "pr-event",
      identity: current,
      observed_at: nowIso,
    },
    {
      owner: "controller",
      lease_ttl_ms: 60_000,
      now_ms: resumeAt + 1,
      budget,
      priority: "P3",
      new_lease_id: () => "lease-resumed",
    }
  );
  assert.equal(dispatched.action, "dispatch");
  assert.equal(dispatched.document.tasks[taskIdForIdentity(current)]?.attempts, 1);
  assert.equal(dispatched.document.leases[taskIdForIdentity(current)]?.lease_id, "lease-resumed");
});

test("organization-scale burst across nine repositories deduplicates and recovers leases", () => {
  const baseNow = Date.parse("2026-12-17T02:00:00.000Z");
  const baseIso = new Date(baseNow).toISOString();
  let totalTasks = 0;
  let totalRecovered = 0;
  for (let repoIndex = 0; repoIndex < 9; repoIndex += 1) {
    const repositoryId = 2000 + repoIndex;
    const currentShard = stateShardForRepository(repositoryId);
    let document = createEmptyLedger(currentShard, baseIso);
    const ids = new Set<string>();
    for (let pr = 1; pr <= 12; pr += 1) {
      const head = ((repoIndex + 1) * 100 + pr).toString(16).padStart(40, "0");
      const current = validateTaskIdentity({
        repository_id: repositoryId,
        target_ref: "refs/heads/main",
        pr_number: pr,
        merge_group_id: null,
        head_sha: head,
        effective_merge_sha: head,
        workflow_version: "org-stress-v1",
        policy_digest: "org-stress-policy",
        execution_scope: "pr-governance",
      });
      for (let delivery = 0; delivery < 3; delivery += 1) {
        const result = reconcileGovernanceEvent(
          document,
          {
            request_id: `repo-${repoIndex}-pr-${pr}`,
            kind: "pr-event",
            identity: current,
            observed_at: baseIso,
          },
          {
            owner: "controller",
            lease_ttl_ms: 60_000,
            now_ms: baseNow,
            new_lease_id: () => `lease-${repoIndex}-${pr}`,
          }
        );
        assert.equal(result.action, delivery === 0 ? "dispatch" : "duplicate");
        ids.add(result.task_id);
        document = result.document;
      }
    }
    assert.equal(ids.size, 12);
    const recovery = recoverGovernanceLedger(document, { now_ms: baseNow + 61_000 });
    assert.equal(recovery.requeued_tasks.length, 12);
    totalRecovered += recovery.requeued_tasks.length;
    totalTasks += Object.keys(document.tasks).length;
  }
  assert.equal(totalTasks, 108);
  assert.equal(totalRecovered, 108);
});

