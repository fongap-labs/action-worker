import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  COMPACTION_MESSAGE_PREFIX,
  createReplacementCommit,
  evaluateHistoryCompaction,
  lastCompactionFromRoot,
  planMaintenanceLock,
  planTagCleanup,
  tagRefEpoch,
  verifyStateSnapshot,
} from "../scripts/state-history-compact.ts";
import { createGitRunner } from "../scripts/state-history-audit.ts";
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

test("compaction requires both size triggers, cooldown, and a known quiet window", () => {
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
  assert.equal(small.eligible, false);
  assert.match(small.reasons.join(" "), /repository/);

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
  const prefix = "refs/tags/aw-state-recovery-";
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
