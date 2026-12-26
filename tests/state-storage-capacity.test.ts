import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sealBytes } from "../scripts/task-state.ts";
import {
  createEmptyLedger,
  createTaskRecord,
  openStateLedger,
  sealStateLedger,
  stateLedgerDocumentsEquivalent,
  StateLedgerStore,
  stateShardForRepository,
  transitionTaskRecord,
  upsertTask,
  validateStateLedgerDocument,
  type StateLedgerDocument,
  type StateLedgerTransport,
} from "../scripts/state-ledger.ts";

const key = Buffer.alloc(32, 11);
const namespace = "fongap-labs/action-worker";
const shard = stateShardForRepository(1810);
const nowIso = "2026-12-25T00:00:00.000Z";
const samplePath = `state/v1/${shard}.json`;

const gitCommand = process.platform === "win32" ? "git.exe" : "git";

function git(directory: string, args: string[]): string {
  return execFileSync(gitCommand, args, {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "State Benchmark",
      GIT_AUTHOR_EMAIL: "state-benchmark",
      GIT_COMMITTER_NAME: "State Benchmark",
      GIT_COMMITTER_EMAIL: "state-benchmark",
      GIT_AUTHOR_DATE: "2026-12-25T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-12-25T00:00:00Z",
    },
  });
}

function identity(index: number) {
  const sha = index.toString(16).padStart(40, "0");
  return {
    repository_id: 1810,
    target_ref: "refs/heads/main",
    pr_number: 2900 + index,
    merge_group_id: null,
    head_sha: sha,
    effective_merge_sha: sha,
    workflow_version: "v4",
    policy_digest: "c".repeat(64),
    execution_scope: "governance",
  };
}

function sampleDocument(): StateLedgerDocument {
  const tasks: Record<string, ReturnType<typeof createTaskRecord>> = {};
  for (let index = 0; index < 360; index += 1) {
    const record = createTaskRecord(identity(index), nowIso);
    tasks[record.task_id] = record;
  }
  return validateStateLedgerDocument({ ...createEmptyLedger(shard, nowIso), tasks });
}

/** Identical event sequence: each event changes one task, then the whole document is sealed. */
function events(initial: StateLedgerDocument): { legacy: string[]; compressed: string[]; final: StateLedgerDocument } {
  const legacy: string[] = [];
  const compressed: string[] = [];
  let document = initial;
  const plain = (doc: StateLedgerDocument): string => {
    const body = Buffer.from(JSON.stringify({ ...doc, schema_version: "3" }), "utf8");
    const sealed = sealBytes(key, "state-ledger", namespace, shard, body);
    return JSON.stringify({ schema_version: "3", shard, sealed: sealed.toString("base64") });
  };
  legacy.push(plain(document));
  compressed.push(sealStateLedger(key, namespace, shard, document));
  for (let index = 0; index < 48; index += 1) {
    const taskId = Object.keys(document.tasks)[index % Object.keys(document.tasks).length] as string;
    const record = document.tasks[taskId];
    if (!record) throw new Error("Sample task missing");
    const next =
      record.state === "Pending"
        ? transitionTaskRecord(record, "Running", { now: nowIso })
        : transitionTaskRecord(record, "Passed", { now: nowIso });
    document = upsertTask(document, next);
    legacy.push(plain(document));
    compressed.push(sealStateLedger(key, namespace, shard, document));
  }
  return { legacy, compressed, final: document };
}

function measurePack(root: string, versions: string[]): number {
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q"]);
  mkdirSync(join(root, "state/v1"), { recursive: true });
  versions.forEach((content, index) => {
    writeFileSync(join(root, samplePath), `${content}\n`, "utf8");
    git(root, ["add", samplePath]);
    git(root, ["commit", "-q", "-m", `event ${index}`]);
  });
  git(root, ["repack", "-ad", "-q"]);
  const summary = git(root, ["count-objects", "-v"]);
  const match = summary.match(/^size-pack:\s+(\d+)$/m);
  if (!match) throw new Error("Missing size-pack in git count-objects output");
  return Number(match[1]) * 1024;
}

class MemoryTransport implements StateLedgerTransport {
  readonly files = new Map<string, { content: string; version: string }>();
  writes = 0;
  private counter = 0;

  async read(path: string) {
    return this.files.get(path) ?? null;
  }

  async write(path: string, content: string, expectedVersion: string | null) {
    const existing = this.files.get(path) ?? null;
    if ((existing?.version ?? null) !== expectedVersion) throw new Error("CAS conflict");
    this.writes += 1;
    this.counter += 1;
    const version = `v${this.counter}`;
    this.files.set(path, { content, version });
    return { version };
  }
}

test("compressed state reduces Git Pack growth by at least 80% on an identical event sequence", { timeout: 120_000 }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-state-capacity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const initial = sampleDocument();
  const { legacy, compressed, final } = events(initial);
  assert.equal(legacy.length, compressed.length);
  assert.ok(stateLedgerDocumentsEquivalent(openStateLedger(key, namespace, shard, compressed.at(-1) as string), final));
  assert.ok(stateLedgerDocumentsEquivalent(openStateLedger(key, namespace, shard, legacy.at(-1) as string), final));

  const legacyBytes = measurePack(join(root, "legacy"), legacy);
  const compressedBytes = measurePack(join(root, "compressed"), compressed);
  assert.ok(legacyBytes > 0 && compressedBytes > 0);
  const reduction = 1 - compressedBytes / legacyBytes;
  console.log(
    `state-storage benchmark: legacy=${legacyBytes} B, compressed=${compressedBytes} B, reduction=${(reduction * 100).toFixed(2)}%`
  );
  assert.ok(reduction >= 0.8, `Expected >=80% Git Pack reduction, got ${(reduction * 100).toFixed(2)}%`);
});

test("unchanged compressed state produces zero writes", async () => {
  const transport = new MemoryTransport();
  const store = new StateLedgerStore({ key, namespace, transport });
  const first = await store.update(shard, () => sampleDocument());
  assert.equal(first.written, true);
  const second = await store.update(shard, (current) => current as StateLedgerDocument);
  assert.equal(second.written, false);
  assert.equal(second.retries, 0);
  assert.equal(transport.writes, 1);
});
