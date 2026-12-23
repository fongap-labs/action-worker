import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  auditStateHistory,
  buildCompactionPlan,
  createGitRunner,
} from "../scripts/state-history-audit.ts";

function git(directory: string, args: string[]): string {
  return execFileSync("git", args, { cwd: directory, encoding: "utf8" });
}

test("T12/T14: history audit is read-only, counts versions and plans a verified rehearsal", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "aw-state-audit-"));
  try {
    git(directory, ["init", "-q"]);
    git(directory, ["config", "user.email", "audit-test"]);
    git(directory, ["config", "user.name", "Audit Test"]);
    writeFileSync(join(directory, "main.txt"), "main\n");
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "main"]);
    // Pin the main branch name: git init may default to master on CI runners.
    git(directory, ["branch", "-m", "main"]);
    git(directory, ["checkout", "-q", "--orphan", "aw-state"]);
    git(directory, ["rm", "-r", "-q", "--cached", "."]);
    rmSync(join(directory, "main.txt"));

    writeFileSync(join(directory, "state.json"), "first\n");
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "state one"]);
    writeFileSync(join(directory, "state.json"), "second version\n");
    git(directory, ["add", "."]);
    git(directory, ["commit", "-q", "-m", "state two"]);
    git(directory, ["commit", "-q", "--allow-empty", "-m", "noop"]);

    const beforeHead = git(directory, ["rev-parse", "aw-state"]).trim();
    const audit = auditStateHistory(createGitRunner(directory), {
      state_branch: "aw-state",
      main_branch: "main",
      now_ms: Date.now(),
    });
    const afterHead = git(directory, ["rev-parse", "aw-state"]).trim();
    assert.equal(afterHead, beforeHead);
    assert.equal(audit.history.commits, 3);
    assert.equal(audit.history.noop_commits, 1);
    assert.equal(audit.snapshot.files, 1);
    assert.equal(audit.snapshot.bytes, Buffer.byteLength("second version\n"));
    assert.equal(audit.history.paths[0]?.path, "state.json");
    assert.equal(audit.history.paths[0]?.versions, 2);
    assert.ok(audit.history.exclusive_bytes > 0);
    assert.match(audit.snapshot.manifest_digest, /^[0-9a-f]{64}$/);
    assert.equal(audit.capacity.snapshot_level, "ok");

    const plan = buildCompactionPlan(audit, { shared_maintenance_lock: false });
    assert.equal(plan.production_rewrite_allowed, false);
    assert.equal(plan.rehearsal.head, audit.head);
    assert.equal(plan.rehearsal.current_tree, audit.tree);
    assert.equal(plan.rehearsal.proposed_tree, audit.tree);
    assert.equal(plan.rehearsal.trees_match, true);
    assert.equal(plan.rehearsal.snapshot_manifest_digest, audit.snapshot.manifest_digest);
    assert.match(plan.reason, /maintenance lock/);

    // A second audit sees the same state: the tool never writes.
    const second = auditStateHistory(createGitRunner(directory), {
      state_branch: "aw-state",
      main_branch: "main",
      now_ms: Date.now(),
    });
    assert.equal(second.head, audit.head);
    assert.equal(second.snapshot.manifest_digest, audit.snapshot.manifest_digest);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  t.diagnostic("history audit left the aw-state ref untouched");
});
