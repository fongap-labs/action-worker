import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMPACTION_MESSAGE_PREFIX,
  countActiveStateWriters,
  verifyApprovedExpiredReleaseRun,
  createReplacementCommit,
  MAINTENANCE_LOCK_REF,
  evaluateHistoryCompaction,
  lastCompactionFromRoot,
  planMaintenanceLock,
  planTagCleanup,
  tagRefEpoch,
  verifyStateSnapshot,
} from "../scripts/state-history-compact.ts";
import { createGitRunner } from "../scripts/state-history-audit.ts";
import { CliError } from "../scripts/runtime-command.ts";
import {
  createEmptyLedger,
  sealStateLedger,
  stateShardForRepository,
} from "../scripts/state-ledger.ts";

function git(directory: string, args: string[]): string {
  return execFileSync("git", args, { cwd: directory, encoding: "utf8" });
}

const nowIso = "2026-12-23T00:00:00.000Z";
const nowMs = Date.parse(nowIso);

test("compaction uses state history independently of whole repository size, cooldown, and quiet window", () => {
  const base = {
    mode: "dry-run" as const,
    now_ms: nowMs,
    repository_bytes: 400 * 1024 * 1024,
    history_bytes: 100 * 1024 * 1024,
    last_compaction_ms: null,
    active_writers: 0,
  };
  const rehearsal = evaluateHistoryCompaction(base);
  assert.equal(rehearsal.eligible, true);
  assert.equal(rehearsal.apply, false);
  assert.equal(evaluateHistoryCompaction({ ...base, mode: "apply" }).apply, true);

  const small = evaluateHistoryCompaction({ ...base, repository_bytes: 1024 });
  assert.equal(small.eligible, true);

  const thinHistory = evaluateHistoryCompaction({ ...base, history_bytes: 1024 });
  assert.equal(thinHistory.eligible, false);
  assert.match(thinHistory.reasons.join(" "), /aw-state history/);

  const cooling = evaluateHistoryCompaction({
    ...base,
    last_compaction_ms: nowMs - 1000,
  });
  assert.equal(cooling.eligible, false);
  assert.match(cooling.reasons.join(" "), /cooldown/);

  const busy = evaluateHistoryCompaction({ ...base, active_writers: 2 });
  assert.equal(busy.eligible, false);
  assert.match(busy.reasons.join(" "), /2 state-writing/);

  const unknown = evaluateHistoryCompaction({ ...base, active_writers: null });
  assert.equal(unknown.eligible, false);
  assert.match(unknown.reasons.join(" "), /could not be counted/);
});

test("managed tag refs parse seconds or milliseconds and expire deterministically", () => {
  const prefix = "refs/tags/aw-state-recovery-verified-";
  assert.equal(tagRefEpoch(`${prefix}1766400000`, prefix), 1_766_400_000_000);
  assert.equal(tagRefEpoch(`${prefix}1766400000000`, prefix), 1_766_400_000_000);
  assert.equal(tagRefEpoch(`${prefix}not-a-time`, prefix), null);
  assert.equal(tagRefEpoch("refs/tags/other-1766400000", prefix), null);
  const refs = [
    `${prefix}${nowMs - 10_000}`,
    `${prefix}${nowMs - 1_000}`,
    `${prefix}bad`,
    "refs/tags/unrelated-1",
  ];
  const cleanup = planTagCleanup(refs, prefix, nowMs, 500, [`${prefix}${nowMs - 10_000}`]);
  assert.deepEqual(cleanup.keep, [`${prefix}${nowMs - 10_000}`]);
  assert.deepEqual(cleanup.remove, [`${prefix}${nowMs - 1000}`]);
});

test("the maintenance lock is free, held, or stale by its encoded age", () => {
  const prefix = "refs/tags/aw-state-maintenance-";
  assert.equal(planMaintenanceLock([MAINTENANCE_LOCK_REF], nowMs).state, "held");
  assert.deepEqual(planMaintenanceLock([], nowMs), { state: "free", active: null, stale: [] });
  const held = planMaintenanceLock([`${prefix}${nowMs - 1000}`], nowMs, 60_000);
  assert.equal(held.state, "held");
  assert.equal(held.active, `${prefix}${nowMs - 1000}`);
  const stale = planMaintenanceLock(
    [`${prefix}${nowMs - 90_000}`, `${prefix}${nowMs - 100_000}`],
    nowMs,
    60_000
  );
  assert.equal(stale.state, "stale");
  assert.deepEqual(stale.stale, [`${prefix}${nowMs - 100_000}`, `${prefix}${nowMs - 90_000}`]);
});

test("replacement commits keep the exact tree and record the last compaction", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "aw-compact-"));
  try {
    git(directory, ["init", "-q"]);
    git(directory, ["config", "user.email", "compact-test"]);
    git(directory, ["config", "user.name", "Compact Test"]);
    writeFileSync(join(directory, "main.txt"), "main\n");
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "main"]);
    git(directory, ["checkout", "-q", "--orphan", "aw-state"]);
    git(directory, ["rm", "-r", "-q", "--cached", "."]);
    rmSync(join(directory, "main.txt"));
    writeFileSync(join(directory, "state.json"), "one\n");
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "state"]);

    const run = createGitRunner(directory);
    assert.equal(lastCompactionFromRoot(run, "aw-state"), null);
    const before = git(directory, ["rev-parse", "aw-state"]).trim();
    const replacement = createReplacementCommit(run, "aw-state", nowIso);
    assert.equal(replacement.head, before);
    assert.equal(
      git(directory, ["rev-parse", `${replacement.commit}^{tree}`]).trim(),
      replacement.tree
    );
    assert.equal(git(directory, ["rev-list", "--count", replacement.commit]).trim(), "1");
    assert.equal(git(directory, ["rev-parse", "aw-state"]).trim(), before);

    git(directory, ["update-ref", "refs/heads/aw-state", replacement.commit]);
    const recorded = lastCompactionFromRoot(run, "aw-state");
    assert.ok(recorded !== null);
    assert.ok(Math.abs(recorded - Date.now()) < 60_000);
    assert.ok(
      git(directory, ["log", "-1", "--format=%s", "aw-state"]).startsWith(COMPACTION_MESSAGE_PREFIX)
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  t.diagnostic("replacement commit was built without moving the original ref");
});

test("snapshot verification opens every encrypted shard and badge", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "aw-snapshot-"));
  try {
    git(directory, ["init", "-q"]);
    git(directory, ["config", "user.email", "snapshot-test"]);
    git(directory, ["config", "user.name", "Snapshot Test"]);
    writeFileSync(join(directory, "main.txt"), "main\n");
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "main"]);
    git(directory, ["checkout", "-q", "--orphan", "aw-state"]);
    git(directory, ["rm", "-r", "-q", "--cached", "."]);
    rmSync(join(directory, "main.txt"));
    const namespace = "fongap-labs/action-worker";
    const key = Buffer.alloc(32, 7);
    const shard = stateShardForRepository(1810);
    const document = createEmptyLedger(shard, nowIso);
    const stateDir = join(directory, "state", "v1");
    const badgeDir = join(directory, "badges", "v1", "action-worker", "main");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(badgeDir, { recursive: true });
    writeFileSync(join(stateDir, `${shard}.json`), sealStateLedger(key, namespace, shard, document));
    writeFileSync(
      join(badgeDir, "ci.yml.json"),
      JSON.stringify({ label: "CI", message: "passing", color: "367A48", labelColor: "19283E", style: "flat-square" })
    );
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "state"]);

    const run = createGitRunner(directory);
    assert.deepEqual(verifyStateSnapshot(run, "aw-state", key, namespace), {
      shards: 1,
      badges: 1,
    });
    assert.throws(
      () => verifyStateSnapshot(run, "aw-state", Buffer.alloc(32, 9), namespace),
      /does not belong/
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  t.diagnostic("snapshot verification is read-only and rejects a wrong key");
});

test("writer inventory includes every workflow and fails closed on unknown/truncated data", async () => {
  const seen: string[] = [];
  const read = async (status: string) => {
    seen.push(status);
    const runs = status === "in_progress" ? [{ id: 42 }, { id: 7 }] :
      status === "queued" ? [{ id: 8 }, { id: 7 }] : [];
    return { total_count: runs.length, workflow_runs: runs };
  };
  assert.equal(await countActiveStateWriters(read, 42), 2);
  assert.equal(seen.length, 5);
  assert.equal(await countActiveStateWriters(read, NaN), null);
  assert.equal(await countActiveStateWriters(async () => ({ total_count: 101, workflow_runs: [] }), 42), null);
  assert.equal(await countActiveStateWriters(async () => ({ total_count: 1, workflow_runs: [{ id: "bad" }] }), 42), null);
});

test("owner-approved expired release record requires exact identity, age and fresh zero-job evidence", async () => {
  const timestamp = "2026-11-05T16:05:05Z";
  const expired = {
    id: 42061176383, workflow_id: 382635222, head_sha: "b37243819b1e4be04f991f21bc0e97ea40799456",
    head_branch: "main", path: ".github/workflows/release-app.yml", event: "workflow_dispatch",
    status: "queued", conclusion: null, run_attempt: 1, created_at: timestamp,
    updated_at: timestamp, run_started_at: timestamp,
  };
  const now = Date.parse("2027-01-02T14:15:06Z");
  const emptyJobs = { total_count: 0, jobs: [] };
  assert.equal(verifyApprovedExpiredReleaseRun(expired, emptyJobs, now), true);
  assert.equal(verifyApprovedExpiredReleaseRun(expired, emptyJobs, Date.parse(timestamp) + 35 * 86400 * 1000), false);
  for (const change of [
    { id: 42061176384 }, { workflow_id: 1 }, { head_sha: "0".repeat(40) }, { head_branch: "other" },
    { path: ".github/workflows/other.yml" }, { event: "push" }, { status: "in_progress" },
    { conclusion: "failure" }, { run_attempt: 2 }, { created_at: nowIso }, { updated_at: nowIso },
    { run_started_at: nowIso },
  ]) {
    assert.equal(verifyApprovedExpiredReleaseRun({ ...expired, ...change }, emptyJobs, now), false);
  }
  for (const jobs of [null, { total_count: 1, jobs: [{ id: 1 }] }, { total_count: 0, jobs: [{ id: 1 }] }, { total_count: 0 }]) {
    assert.equal(verifyApprovedExpiredReleaseRun(expired, jobs, now), false);
  }
  const excluded: number[] = [];
  const read = async (status: string) => {
    const runs = status === "queued" ? [expired] : status === "in_progress" ? [{ id: 42 }, { id: 9 }] : [];
    return { total_count: runs.length, workflow_runs: runs };
  };
  assert.equal(await countActiveStateWriters(read, 42, { nowMs: now }), 2);
  const options = {
    nowMs: now,
    verifyExpiredReleaseRun: async () => verifyApprovedExpiredReleaseRun(expired, emptyJobs, now),
    onExpiredRunExcluded: (id: number) => excluded.push(id),
  };
  assert.equal(await countActiveStateWriters(read, 42, options), 1);
  assert.deepEqual(excluded, [expired.id]);
  assert.equal(await countActiveStateWriters(read, 42, { ...options, verifyExpiredReleaseRun: async () => false }), 2);
  assert.equal(await countActiveStateWriters(read, 42, { ...options, verifyExpiredReleaseRun: async () => { throw new Error("API unavailable"); } }), 2);
  assert.equal(await countActiveStateWriters(async (status) => {
    if (status === "in_progress") return { total_count: 2, workflow_runs: [{ id: 42 }, { ...expired, status: "in_progress" }] };
    return read(status);
  }, 42, options), 1);
  assert.deepEqual(excluded, [expired.id]);
});

test("writer inventory retries a count race as a whole and still counts the queued writer", async () => {
  const seen: string[] = [];
  const issues: string[] = [];
  const waits: number[] = [];
  const count = await countActiveStateWriters(async (status) => {
    seen.push(status);
    if (status === "in_progress" && seen.length === 2) {
      return { total_count: 2, workflow_runs: [{ id: 42 }] };
    }
    const runs = status === "queued" ? [{ id: 7 }] : status === "in_progress" ? [{ id: 42 }] : [];
    return { total_count: runs.length, workflow_runs: runs };
  }, 42, {
    onIssue: (issue) => issues.push(issue.reason),
    wait: async (ms) => { waits.push(ms); },
  });
  assert.equal(count, 1);
  assert.deepEqual(seen, ["queued", "in_progress", "queued", "in_progress", "waiting", "requested", "pending"]);
  assert.deepEqual(issues, ["COUNT_MISMATCH"]);
  assert.deepEqual(waits, [1000]);
});

test("persistent incomplete writer inventories remain unknown and cannot open a maintenance window", async () => {
  let reads = 0;
  const issues: string[] = [];
  const count = await countActiveStateWriters(async () => {
    reads += 1;
    return { total_count: 1, workflow_runs: [] };
  }, 42, { onIssue: (issue) => issues.push(issue.reason), wait: async () => {} });
  assert.equal(count, null);
  assert.equal(reads, 3);
  assert.deepEqual(issues, ["COUNT_MISMATCH", "COUNT_MISMATCH", "COUNT_MISMATCH"]);
  assert.equal(evaluateHistoryCompaction({
    mode: "apply", now_ms: nowMs, repository_bytes: 200_000_000, history_bytes: 100_000_000,
    last_compaction_ms: null, active_writers: count,
  }).apply, false);
});

test("writer inventory distinguishes transient API errors from denied access without exposing error text", async () => {
  let reads = 0;
  const issues: unknown[] = [];
  const count = await countActiveStateWriters(async (status) => {
    reads += 1;
    if (reads === 1) throw new CliError("HTTP 503 secret fixture", 75);
    if (status === "queued") return { total_count: 1, workflow_runs: [{ id: 7 }] };
    return { total_count: 0, workflow_runs: [] };
  }, 42, { onIssue: (issue) => issues.push(issue), wait: async () => {} });
  assert.equal(count, 1);
  assert.equal(reads, 6);
  assert.match(JSON.stringify(issues), /API_TRANSIENT/);
  assert.doesNotMatch(JSON.stringify(issues), /secret fixture|HTTP 503/);
  reads = 0;
  issues.length = 0;
  assert.equal(await countActiveStateWriters(async () => {
    reads += 1;
    throw new CliError("HTTP 403 secret fixture", 1);
  }, 42, { onIssue: (issue) => issues.push(issue), wait: async () => {} }), null);
  assert.equal(reads, 1);
  assert.match(JSON.stringify(issues), /API_READ_FAILED/);
  assert.doesNotMatch(JSON.stringify(issues), /secret fixture|HTTP 403/);
});

test("oversized and malformed inventories fail closed without retries", async () => {
  for (const [response, reason] of [
    [{ total_count: 101, workflow_runs: [] }, "PAGE_LIMIT"],
    [{ total_count: -1, workflow_runs: [] }, "INVALID_RESPONSE"],
    [{ total_count: 1, workflow_runs: [{ id: "bad" }] }, "INVALID_RUN_ID"],
  ] as const) {
    let calls = 0;
    const issues: string[] = [];
    assert.equal(await countActiveStateWriters(async () => {
      calls += 1;
      return response;
    }, 42, { onIssue: (issue) => issues.push(issue.reason), wait: async () => {} }), null);
    assert.equal(calls, 1);
    assert.deepEqual(issues, [reason]);
  }
});

test("recovery retention never deletes pending or legacy recovery refs", () => {
  const expired = nowMs - 8 * 24 * 60 * 60 * 1000;
  const verified = `refs/tags/aw-state-recovery-verified-${expired}`;
  const pending = `refs/tags/aw-state-recovery-pending-${expired}`;
  const legacy = `refs/tags/aw-state-recovery-${expired}`;
  assert.deepEqual(planTagCleanup([verified, pending, legacy], "refs/tags/aw-state-recovery-verified-", nowMs, 7 * 24 * 60 * 60 * 1000).remove, [verified]);
});

test("isolated Git remote refuses stale lease and permits post-compaction updates", () => {
  const directory = mkdtempSync(join(tmpdir(), "aw-lease-rehearsal-"));
  try {
    const work = join(directory, "work");
    const remote = join(directory, "remote");
    mkdirSync(work);
    mkdirSync(remote);
    git(remote, ["init", "--bare", "-q"]);
    git(work, ["init", "-q", "-b", "aw-state"]);
    git(work, ["config", "user.name", "State test"]);
    git(work, ["config", "user.email", "state-test"]);
    writeFileSync(join(work, "state.json"), "initial");
    git(work, ["add", "."]);
    git(work, ["commit", "-qm", "state"]);
    git(work, ["push", remote, "aw-state"]);
    const run = createGitRunner(work);
    const old = git(work, ["rev-parse", "HEAD"]).trim();
    const staleReplacement = createReplacementCommit(run, old, nowIso);
    writeFileSync(join(work, "state.json"), "concurrent update");
    git(work, ["commit", "-qam", "new state"]);
    git(work, ["push", remote, "aw-state"]);
    const current = git(work, ["rev-parse", "HEAD"]).trim();
    assert.throws(() => git(work, ["push", `--force-with-lease=refs/heads/aw-state:${old}`, remote, `${staleReplacement.commit}:refs/heads/aw-state`]));
    assert.equal(git(remote, ["rev-parse", "aw-state"]).trim(), current);
    const candidate = createReplacementCommit(run, current, nowIso);
    git(work, ["push", remote, `${current}:refs/tags/recovery-test`]);
    git(work, ["push", `--force-with-lease=refs/heads/aw-state:${current}`, remote, `${candidate.commit}:refs/heads/aw-state`]);
    assert.equal(git(remote, ["rev-parse", "aw-state^{tree}"]).trim(), candidate.tree);
    assert.equal(git(remote, ["show", "aw-state:state.json"]), "concurrent update");
    assert.equal(git(remote, ["rev-parse", "refs/tags/recovery-test"]).trim(), current);
    git(work, ["checkout", "-q", "--detach", candidate.commit]);
    writeFileSync(join(work, "state.json"), "after maintenance");
    git(work, ["commit", "-qam", "post-maintenance state"]);
    git(work, ["push", remote, "HEAD:refs/heads/aw-state"]);
    assert.equal(git(remote, ["show", "aw-state:state.json"]), "after maintenance");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
