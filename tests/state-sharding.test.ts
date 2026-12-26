import assert from "node:assert/strict";
import { test } from "node:test";
import { sealBytes } from "../scripts/task-state.ts";
import {
  archiveShardFor,
  createEmptyLedger,
  createTaskRecord,
  maintainStateLedger,
  openStateLedger,
  STATE_LEDGER_PATH_PREFIX,
  STATE_LEDGER_SCHEMA_VERSION,
  StateLedgerStore,
  stateLedgerDocumentsEquivalent,
  stateShardForRepository,
  transitionTaskRecord,
  upsertTask,
  type StateLedgerDocument,
  type StateLedgerTransport,
} from "../scripts/state-ledger.ts";

const key = Buffer.alloc(32, 19);
const namespace = "fongap-labs/action-worker";
const shard = stateShardForRepository(1810);
const archiveShard = archiveShardFor(shard);
const corePath = `${STATE_LEDGER_PATH_PREFIX}/${shard}.json`;
const archivePath = `${STATE_LEDGER_PATH_PREFIX}/${archiveShard}.json`;
const nowIso = "2026-12-25T00:00:00.000Z";

type WriteRecord = { path: string; content: string; expectedVersion: string | null };

class RecordingTransport implements StateLedgerTransport {
  readonly files = new Map<string, { content: string; version: string }>();
  readonly writes: WriteRecord[] = [];
  coreTransientFailures = 0;
  private counter = 0;

  async read(path: string) {
    return this.files.get(path) ?? null;
  }

  async write(path: string, content: string, expectedVersion: string | null) {
    if (path === corePath && this.coreTransientFailures > 0) {
      this.coreTransientFailures -= 1;
      throw new Error("Simulated transient core write failure");
    }
    const existing = this.files.get(path) ?? null;
    if ((existing?.version ?? null) !== expectedVersion) {
      throw new Error("CAS conflict");
    }
    this.writes.push({ path, content, expectedVersion });
    this.counter += 1;
    const version = `v${this.counter}`;
    this.files.set(path, { content, version });
    return { version };
  }

  async listPaths() {
    return [...this.files.keys()];
  }

  async listEntries() {
    return [...this.files.entries()].map(([path, file]) => ({
      path,
      size: Buffer.byteLength(file.content, "utf8"),
    }));
  }
}

function identity(index: number) {
  const sha = index.toString(16).padStart(40, "0");
  return {
    repository_id: 1810,
    target_ref: "refs/heads/main",
    pr_number: 3000 + index,
    merge_group_id: null,
    head_sha: sha,
    effective_merge_sha: sha,
    workflow_version: "v4",
    policy_digest: "d".repeat(64),
    execution_scope: "governance",
  };
}

function documentWithTask(index: number): StateLedgerDocument {
  return upsertTask(
    createEmptyLedger(shard, nowIso),
    createTaskRecord(identity(index), nowIso)
  );
}

test("single task updates rewrite only the core shard and keep the archive blob untouched", async () => {
  const transport = new RecordingTransport();
  const store = new StateLedgerStore({ key, namespace, transport });
  const initial = await store.update(shard, () => {
    let doc = documentWithTask(1);
    let record = doc.tasks[Object.keys(doc.tasks)[0] as string];
    if (!record) throw new Error("missing task");
    record = transitionTaskRecord(record, "Running", { now: nowIso });
    doc = upsertTask(doc, record);
    // Seed one terminal summary to materialize the archive shard.
    const archived = createTaskRecord(identity(2), nowIso);
    doc = upsertTask(doc, archived);
    return {
      ...doc,
      terminal: {
        [archived.task_id]: { task_id: archived.task_id, state: "Merged", at: nowIso, reason: null },
      },
    };
  });
  assert.equal(initial.written, true);
  const archiveBefore = transport.files.get(archivePath);
  assert.ok(archiveBefore);
  const writesBefore = transport.writes.length;

  for (let index = 10; index < 20; index += 1) {
    await store.update(shard, (current) => {
      if (!current) throw new Error("missing ledger");
      return upsertTask(current, createTaskRecord(identity(index), nowIso));
    });
  }
  assert.deepEqual(transport.files.get(archivePath), archiveBefore);
  assert.equal(transport.writes.length - writesBefore, 10);
  assert.ok(transport.writes.slice(writesBefore).every((write) => write.path === corePath));
  const loaded = await store.read(shard);
  assert.ok(loaded);
  assert.equal(Object.keys(loaded.document.terminal).length, 1);
});

test("linked archive and core updates write archive first and recover from a crash before core CAS", async () => {
  const transport = new RecordingTransport();
  const store = new StateLedgerStore({
    key,
    namespace,
    transport,
    now: () => new Date(Date.parse(nowIso) + 31 * 24 * 60 * 60 * 1000),
  });
  let oldTask = createTaskRecord(identity(50), nowIso);
  for (const state of ["Running", "Passed", "Queued", "Merged"] as const) {
    oldTask = transitionTaskRecord(oldTask, state, { now: nowIso });
  }
  const first = await store.update(shard, () => upsertTask(createEmptyLedger(shard, nowIso), oldTask));
  assert.equal(first.written, true);
  assert.equal(transport.files.has(archivePath), false);

  transport.coreTransientFailures = 4;
  await assert.rejects(
    () =>
      store.update(shard, (current) => {
        if (!current) throw new Error("missing ledger");
        return maintainStateLedger(current, {
          now_ms: Date.parse(nowIso) + 31 * 24 * 60 * 60 * 1000,
        }).document;
      }),
    /Simulated transient core write failure/
  );
  const archiveAfterCrash = transport.files.get(archivePath);
  assert.ok(archiveAfterCrash);
  assert.equal(
    openStateLedger(key, namespace, archiveShard, archiveAfterCrash.content)
      .terminal[oldTask.task_id]?.state,
    "Merged"
  );
  assert.ok(
    openStateLedger(key, namespace, shard, transport.files.get(corePath)?.content ?? "")
      .tasks[oldTask.task_id]
  );

  const writesBeforeRetry = transport.writes.length;
  const recovered = await store.update(shard, (current) => {
    if (!current) throw new Error("missing ledger");
    return maintainStateLedger(current, {
      now_ms: Date.parse(nowIso) + 31 * 24 * 60 * 60 * 1000,
    }).document;
  });
  assert.equal(recovered.written, true);
  assert.ok(transport.writes.slice(writesBeforeRetry).every((write) => write.path === corePath));
  const final = await store.read(shard);
  assert.ok(final);
  assert.equal(final.document.tasks[oldTask.task_id], undefined);
  assert.equal(final.document.terminal[oldTask.task_id]?.state, "Merged");
});

test("V3 single-file ledgers remain readable and migrate to split shards idempotently", async () => {
  const legacy = documentWithTask(70);
  const legacyTerminal = {
    task_id: `task-${"f".repeat(64)}`,
    state: "Merged" as const,
    at: nowIso,
    reason: null,
  };
  const legacyV3 = {
    ...legacy,
    schema_version: "3" as const,
    terminal: { [legacyTerminal.task_id]: legacyTerminal },
    recovery: [{ task_id: `task-${"f".repeat(64)}`, at: nowIso, event: "seen" }],
  };
  const transport = new RecordingTransport();
  transport.files.set(corePath, {
    content: JSON.stringify({
      schema_version: "3",
      shard,
      sealed: sealBytes(
        key,
        "state-ledger",
        namespace,
        shard,
        Buffer.from(JSON.stringify(legacyV3), "utf8")
      ).toString("base64"),
    }),
    version: "v1",
  });
  const store = new StateLedgerStore({ key, namespace, transport });
  const loaded = await store.read(shard);
  assert.ok(loaded);
  assert.ok(stateLedgerDocumentsEquivalent(loaded.document, { ...legacyV3, schema_version: STATE_LEDGER_SCHEMA_VERSION }));

  const noop = await store.update(shard, (current) => current as StateLedgerDocument);
  assert.equal(noop.written, false);
  assert.equal(transport.writes.length, 0);

  const migrated = await store.update(shard, (current) => {
    if (!current) throw new Error("missing ledger");
    return upsertTask(current, createTaskRecord(identity(71), nowIso));
  });
  assert.equal(migrated.written, true);
  assert.ok(transport.files.has(corePath));
  assert.ok(transport.files.has(archivePath));
  assert.deepEqual(await store.listShards(), [shard]);
  assert.equal((await store.listEntries()).length, 2);
  const archive = openStateLedger(key, namespace, archiveShard, transport.files.get(archivePath)?.content ?? "");
  assert.deepEqual(archive.terminal, { [legacyTerminal.task_id]: legacyTerminal });
  assert.equal(archive.recovery.length, 1);
  const core = openStateLedger(key, namespace, shard, transport.files.get(corePath)?.content ?? "");
  assert.deepEqual(core.terminal, {});
  assert.equal(Object.keys(core.tasks).length, 2);
});

test("transient core write failures retry the core swap without re-running mutate or archive writes", async () => {
  const transport = new RecordingTransport();
  transport.coreTransientFailures = 2;
  const store = new StateLedgerStore({ key, namespace, transport });
  let mutateCalls = 0;
  const result = await store.update(shard, (current) => {
    mutateCalls += 1;
    const base = current ?? createEmptyLedger(shard, nowIso);
    return {
      ...upsertTask(base, createTaskRecord(identity(80), nowIso)),
      recovery: [{ task_id: `task-${"f".repeat(64)}`, at: nowIso, event: "observed" }],
    };
  });
  assert.equal(result.written, true);
  assert.equal(mutateCalls, 1);
  assert.equal(transport.writes.filter((write) => write.path === archivePath).length, 1);
  assert.equal(transport.writes.filter((write) => write.path === corePath).length, 1);
  const loaded = await store.read(shard);
  assert.ok(loaded);
  assert.equal(loaded.document.recovery.length, 1);
  assert.equal(Object.keys(loaded.document.tasks).length, 1);
});
