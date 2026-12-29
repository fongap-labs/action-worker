import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  acquireDocumentLease,
  acquireLease,
  apiBudgetReserve,
  appendRecovery,
  budgetAllows,
  createEmptyLedger,
  createTaskRecord,
  createGithubContentsTransport,
  deriveStateLedgerKeyFromStatusKeyring,
  isCasConflictError,
  maintainStateLedger,
  measureStateLedgerCapacity,
  parseStateLedgerKey,
  leaseIsActive,
  lookupDedupe,
  normalizeApiBudgetPool,
  openStateLedger,
  recordDedupe,
  releaseDocumentLease,
  releaseLease,
  renewLease,
  sealStateLedger,
  stateLedgerDocumentsEquivalent,
  supersedeOlderTasks,
  StateLeaseError,
  StateLedgerConflictError,
  StateLedgerStore,
  StateTransitionError,
  stateShardForRepository,
  taskIdForIdentity,
  transitionTaskRecord,
  upsertTask,
  validateApiBudgetPool,
  validateStateLedgerDocument,
  validateTaskIdentity,
  STATE_LEDGER_PATH_PREFIX,
  STATE_LEDGER_SCHEMA_VERSION,
  type ApiBudgetPool,
  type ApiPriority,
  type StateLedgerDocument,
  type StateLedgerTransport,
} from "../scripts/state-ledger.ts";
import { sealBytes } from "../scripts/task-state.ts";
import { CliError } from "../scripts/runtime-command.ts";

const key = Buffer.alloc(32, 7);
const namespace = "fongap-labs/action-worker";
const shard = stateShardForRepository(1810);
const nowIso = "2026-12-17T00:00:00.000Z";
const headSha = "a".repeat(40);
const mergeSha = "b".repeat(40);

function identity(overrides: Record<string, unknown> | number = {}) {
  const extra = typeof overrides === "number" ? { pr_number: overrides } : overrides;
  return validateTaskIdentity({
    repository_id: 1810,
    target_ref: "refs/heads/main",
    pr_number: 2712,
    merge_group_id: null,
    head_sha: headSha,
    effective_merge_sha: mergeSha,
    workflow_version: "v1",
    policy_digest: "sha256:policy",
    execution_scope: "ci",
    ...extra,
  });
}

function baseDocument(now = nowIso): StateLedgerDocument {
  return createEmptyLedger(shard, now);
}

class MemoryTransport implements StateLedgerTransport {
  readonly files = new Map<string, { content: string; version: string }>();
  conflictNext = false;
  writes = 0;
  private counter = 0;

  async read(path: string) {
    return this.files.get(path) ?? null;
  }

  async write(path: string, content: string, expectedVersion: string | null) {
    if (this.conflictNext) {
      this.conflictNext = false;
      throw new StateLedgerConflictError();
    }
    const existing = this.files.get(path);
    if ((existing?.version ?? null) !== expectedVersion) {
      throw new StateLedgerConflictError();
    }
    this.writes += 1;
    this.counter += 1;
    const version = `v${this.counter}`;
    this.files.set(path, { content, version });
    return { version };
  }
}

test("task identity is canonical, scoped, and validated", () => {
  const first = identity();
  const second = identity({ pr_number: null, merge_group_id: "mg-1" });
  const scopeChanged = identity({ execution_scope: "security" });
  assert.equal(taskIdForIdentity(first), taskIdForIdentity(identity()));
  assert.notEqual(taskIdForIdentity(first), taskIdForIdentity(second));
  assert.notEqual(taskIdForIdentity(first), taskIdForIdentity(scopeChanged));
  assert.match(taskIdForIdentity(first), /^task-[0-9a-f]{64}$/);
  for (const invalid of [
    { ...first, repository_id: 0 },
    { ...first, pr_number: null, merge_group_id: null },
    { ...first, head_sha: "not-a-sha" },
    { ...first, extra: true },
  ]) {
    assert.throws(() => validateTaskIdentity(invalid), /State ledger/);
  }
});

test("task state machine enforces legal transitions and failure classes", () => {
  let record = createTaskRecord(identity(), nowIso);
  assert.equal(record.state, "Pending");
  record = transitionTaskRecord(record, "Running", { now: nowIso });
  assert.equal(record.attempts, 1);
  record = transitionTaskRecord(record, "Passed", { now: nowIso });
  assert.throws(
    () => transitionTaskRecord(record, "Merged", { now: nowIso }),
    StateTransitionError
  );
  record = transitionTaskRecord(record, "Queued", { now: nowIso });
  record = transitionTaskRecord(record, "Merged", { now: nowIso });
  assert.equal(record.state, "Merged");
  assert.throws(
    () => transitionTaskRecord(record, "Running", { now: nowIso }),
    StateTransitionError
  );

  let running = transitionTaskRecord(
    createTaskRecord(identity(), nowIso),
    "Running",
    { now: nowIso }
  );
  assert.throws(
    () => transitionTaskRecord(running, "Retryable", { now: nowIso }),
    StateTransitionError
  );
  const retryable = transitionTaskRecord(running, "Retryable", {
    now: nowIso,
    failureClass: "infrastructure",
    lastError: "rate limited",
    resumeAt: "2026-12-17T01:00:00.000Z",
  });
  assert.equal(retryable.failure_class, "infrastructure");
  assert.equal(retryable.resume_at, "2026-12-17T01:00:00.000Z");
  const pending = transitionTaskRecord(retryable, "Pending", { now: nowIso });
  assert.equal(pending.failure_class, null);
  assert.equal(pending.resume_at, null);

  running = transitionTaskRecord(pending, "Running", { now: nowIso });
  const failed = transitionTaskRecord(running, "Failed", {
    now: nowIso,
    failureClass: "code",
    lastError: "compile error",
  });
  assert.equal(failed.failure_class, "code");
  assert.throws(
    () => transitionTaskRecord(failed, "Pending", { now: nowIso }),
    /changed effective input/
  );
  assert.equal(
    transitionTaskRecord(failed, "Pending", { now: nowIso, validInputChanged: true }).state,
    "Pending"
  );

  let superseded = transitionTaskRecord(
    createTaskRecord(identity(), nowIso),
    "Superseded",
    { now: nowIso }
  );
  assert.equal(superseded.state, "Superseded");
  assert.throws(
    () => transitionTaskRecord(superseded, "Pending", { now: nowIso }),
    StateTransitionError
  );
  superseded = transitionTaskRecord(
    createTaskRecord(identity(), nowIso),
    "Running",
    { now: nowIso }
  );
  assert.equal(
    transitionTaskRecord(superseded, "Superseded", { now: nowIso }).state,
    "Superseded"
  );
});

test("leases isolate owners, renew before expiry, and allow expired takeover", () => {
  const at = Date.parse(nowIso);
  const first = acquireLease(null, "task-1", "runner-a", 60_000, at, () => "lease-a");
  assert.equal(first.lease_id, "lease-a");
  assert.equal(leaseIsActive(first, at + 59_999), true);
  assert.equal(leaseIsActive(first, at + 60_000), false);
  assert.throws(
    () => acquireLease(first, "task-1", "runner-b", 60_000, at + 1000, () => "lease-b"),
    StateLeaseError
  );
  assert.equal(
    acquireLease(first, "task-1", "runner-a", 60_000, at + 1000, () => "lease-b").lease_id,
    "lease-a"
  );
  const renewed = renewLease(first, "lease-a", "runner-a", 120_000, at + 30_000);
  assert.equal(renewed.expires_at, new Date(at + 150_000).toISOString());
  assert.throws(() => renewLease(first, "lease-a", "runner-b", 1000, at + 1000), StateLeaseError);
  assert.throws(() => renewLease(first, "lease-a", "runner-a", 1000, at + 60_000), StateLeaseError);
  const takeover = acquireLease(first, "task-1", "runner-b", 60_000, at + 60_000, () => "lease-b");
  assert.equal(takeover.owner, "runner-b");
  assert.equal(takeover.lease_id, "lease-b");
  assert.throws(() => releaseLease(takeover, "lease-b", "runner-a"), StateLeaseError);
  assert.equal(releaseLease(takeover, "lease-b", "runner-b"), null);
});

test("document leases acquire, release and expire", () => {
  const at = Date.parse(nowIso);
  let document = baseDocument();
  const first = acquireDocumentLease(document, "task-a", "runner-a", 60_000, at, () => "la");
  document = first.document;
  const second = acquireDocumentLease(document, "task-b", "runner-b", 60_000, at, () => "lb");
  document = second.document;
  assert.equal(Object.keys(document.leases).length, 2);
  document = releaseDocumentLease(document, "task-b", "lb", "runner-b");
  assert.equal(document.leases["task-b"], undefined);
  assert.equal(leaseIsActive(document.leases["task-a"]!, at + 59_999), true);
  assert.equal(leaseIsActive(document.leases["task-a"]!, at + 60_000), false);
  // An expired lease is taken over instead of blocking the next owner.
  const takeover = acquireDocumentLease(
    document,
    "task-a",
    "runner-c",
    60_000,
    at + 61_000,
    () => "lc"
  );
  assert.equal(takeover.lease.lease_id, "lc");
  assert.equal(takeover.lease.owner, "runner-c");
});

test("budget pools protect a quarter reserve for the critical merge path", () => {
  const at = Date.parse(nowIso);
  const poolWith = (
    used: number,
    requests: Partial<Record<ApiPriority, number>> = {},
    extra: Partial<ApiBudgetPool> = {}
  ): ApiBudgetPool =>
    validateApiBudgetPool({
      pool_id: "app-installation-core",
      limit: 1000,
      window_seconds: 3600,
      window_resets_at: new Date(at + 3_600_000).toISOString(),
      used,
      requests: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0, ...requests },
      paused_until: null,
      paused_reason: null,
      ...extra,
    });
  assert.equal(apiBudgetReserve(1000), 250);
  assert.equal(apiBudgetReserve(5000), 1250);
  assert.equal(budgetAllows(poolWith(0), "P4", at), true);
  const spent = poolWith(750, { P3: 750 });
  assert.equal(spent.used, 750);
  assert.equal(spent.requests.P3, 750);
  assert.equal(budgetAllows(spent, "P3", at), false);
  assert.equal(budgetAllows(spent, "P2", at), false);
  assert.equal(budgetAllows(spent, "P0", at), true);
  const critical = poolWith(751, { P3: 750, P0: 1 });
  assert.equal(budgetAllows(critical, "P1", at), true);
  assert.equal(budgetAllows(critical, "P2", at), false);
  const paused = poolWith(751, { P3: 750, P0: 1 }, {
    paused_until: new Date(at + 60_000).toISOString(),
    paused_reason: "secondary",
  });
  assert.equal(budgetAllows(paused, "P0", at + 1000), false);
  const resumed = normalizeApiBudgetPool(paused, at + 61_000);
  assert.equal(resumed.paused_until, null);
  assert.equal(budgetAllows(resumed, "P0", at + 61_000), true);
  const reset = normalizeApiBudgetPool(critical, at + 3600 * 1000);
  assert.equal(reset.used, 0);
  assert.equal(reset.requests.P0, 0);
  assert.equal(budgetAllows(reset, "P4", at + 3600 * 1000), true);
  assert.throws(
    () => validateApiBudgetPool({ ...critical, requests: { ...critical.requests, P0: 99 } }),
    /do not match total usage/
  );
});

test("sealed ledger round-trips per shard and rejects cross-boundary envelopes", () => {
  const document = upsertTask(
    baseDocument(),
    createTaskRecord(identity(), nowIso)
  );
  const sealed = sealStateLedger(key, namespace, shard, document);
  assert.equal(sealed.includes(namespace), false);
  const opened = openStateLedger(key, namespace, shard, sealed);
  assert.deepEqual(opened, document);
  assert.throws(
    () => openStateLedger(Buffer.alloc(32, 9), namespace, shard, sealed),
    CliError
  );
  assert.throws(() => openStateLedger(key, namespace, "repo-other", sealed), /different shard|envelope/);
  const otherNamespace = sealStateLedger(key, "fongap-labs/ai-gateway", shard, document);
  assert.throws(() => openStateLedger(key, namespace, shard, otherNamespace), CliError);
  const envelope = JSON.parse(sealed) as { sealed: string; shard: string; schema_version: string };
  const tampered = Buffer.from(envelope.sealed, "base64");
  const lastByte = tampered.length - 1;
  tampered[lastByte] = (tampered[lastByte] ?? 0) ^ 0xff;
  assert.throws(
    () => openStateLedger(key, namespace, shard, JSON.stringify({ ...envelope, sealed: tampered.toString("base64") })),
    CliError
  );
  assert.throws(() => openStateLedger(key, namespace, shard, "{"), /not valid JSON/);
});

test("sealed v1 ledgers migrate in memory to the current schema", () => {
  const current = baseDocument();
  const { dsh_upstream: _ignored, terminal: _terminal, ...legacy } = current;
  const legacyBody = { ...legacy, revision: 1, schema_version: "1" };
  const sealed = sealBytes(
    key,
    "state-ledger",
    namespace,
    shard,
    Buffer.from(JSON.stringify(legacyBody), "utf8")
  );
  const envelope = JSON.stringify({
    schema_version: "1",
    shard,
    sealed: sealed.toString("base64"),
  });
  const opened = openStateLedger(key, namespace, shard, envelope);
  assert.equal(opened.schema_version, STATE_LEDGER_SCHEMA_VERSION);
  assert.deepEqual(opened.dsh_upstream, { candidates: {}, observed_tags: {} });
  assert.equal(opened.revision, current.revision);
});

test("store updates increment revisions and retry CAS conflicts", async () => {
  const transport = new MemoryTransport();
  let clock = Date.parse(nowIso);
  const store = new StateLedgerStore({
    key,
    namespace,
    transport,
    now: () => new Date(clock),
  });
  assert.equal(await store.read(shard), null);
  const first = await store.update(shard, (current, now) => {
    const base = current ?? createEmptyLedger(shard, now.toISOString());
    return upsertTask(base, createTaskRecord(identity(), now.toISOString()));
  });
  assert.equal(first.document.revision, 1);
  assert.equal(first.version, "v1");
  assert.equal(await transport.read(store.pathFor(shard)) !== null, true);
  assert.equal(first.document.tasks[taskIdForIdentity(identity())]?.state, "Pending");

  clock += 1000;
  transport.conflictNext = true;
  let calls = 0;
  const second = await store.update(shard, (current, now) => {
    calls += 1;
    const base = current ?? createEmptyLedger(shard, now.toISOString());
    return {
      ...base,
      budgets: {
        ...base.budgets,
        "app-core": validateApiBudgetPool({
          pool_id: "app-core",
          limit: 100,
          window_seconds: 60,
          window_resets_at: new Date(now.getTime() + 60_000).toISOString(),
          used: 0,
          requests: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
          paused_until: null,
          paused_reason: null,
        }),
      },
    };
  });
  assert.equal(calls, 2);
  assert.equal(second.retries, 1);
  assert.equal(second.document.revision, 2);
  assert.equal(second.document.budgets["app-core"]?.limit, 100);
  const loaded = await store.read(shard);
  assert.equal(loaded?.document.revision, 2);
  assert.equal(loaded?.version, "v2");

  let exhausted = 0;
  let conflictingCall = 0;
  transport.conflictNext = true;
  const conflictingStore = new StateLedgerStore({
    key,
    namespace,
    transport: {
      read: (path) => transport.read(path),
      write: async (_path, _content, _expected) => {
        if (exhausted++ === 0) {
          transport.conflictNext = false;
        }
        // Always report a CAS conflict for this bounded test.
        throw new StateLedgerConflictError();
      },
    },
    maxRetries: 2,
    now: () => new Date(clock),
  });
  await assert.rejects(
    () =>
      conflictingStore.update(shard, (current) =>
        appendRecovery(
          current ?? baseDocument(),
          "task-conflict",
          `attempt-${conflictingCall++}`,
          nowIso
        )
      ),
    StateLedgerConflictError
  );
  assert.equal(exhausted, 2);
  assert.throws(() => store.pathFor("../escape"), /shard name is invalid/);
});

test("oversized ledger documents fail before sealing", () => {
  const tasks: Record<string, ReturnType<typeof createTaskRecord>> = {};
  for (let index = 0; index < 900; index += 1) {
    const sha = index.toString(16).padStart(40, "0");
    const record = createTaskRecord(identity({ head_sha: sha, effective_merge_sha: sha }), nowIso);
    tasks[record.task_id] = { ...record, last_error: "x".repeat(512) };
  }
  const document = validateStateLedgerDocument({
    ...baseDocument(),
    tasks,
  });
  assert.throws(
    () => sealStateLedger(key, namespace, shard, document),
    /exceeds its size bound/
  );
});

test("dedupe and recovery entries expire and remain bounded", () => {
  const at = Date.parse(nowIso);
  let document = recordDedupe(
    baseDocument(),
    "event-1",
    taskIdForIdentity(identity()),
    new Date(at + 5000).toISOString(),
    at
  );
  assert.equal(lookupDedupe(document, "event-1", at + 1000)?.task_id, taskIdForIdentity(identity()));
  assert.equal(lookupDedupe(document, "event-1", at + 5000), null);
  document = recordDedupe(
    document,
    "event-2",
    "task-2",
    new Date(at + 9000).toISOString(),
    at + 6000
  );
  assert.deepEqual(Object.keys(document.dedupe), ["event-2"]);
  assert.throws(
    () => recordDedupe(document, "event-3", "task-3", new Date(at).toISOString(), at),
    /must be in the future/
  );
  document = appendRecovery(document, "task-1", "lease-expired", nowIso);
  document = appendRecovery(document, "task-1", "requeued", nowIso);
  assert.deepEqual(
    document.recovery.map((entry) => entry.event),
    ["lease-expired", "requeued"]
  );
  assert.throws(
    () => validateStateLedgerDocument({ ...document, tasks: { bad: document.tasks } }),
    /unsupported schema/
  );
});

test("state ledger key derives stably from the existing status keyring", () => {
  const k1 = Buffer.alloc(32, 1).toString("base64url");
  const k2 = Buffer.alloc(32, 2).toString("base64url");
  const keyring = (active: string) =>
    JSON.stringify({ schema_version: 1, active, keys: { k1, k2 }, legacy_tokens: [] });
  const derived = deriveStateLedgerKeyFromStatusKeyring(keyring("k2"));
  assert.equal(derived.length, 32);
  assert.deepEqual(derived, deriveStateLedgerKeyFromStatusKeyring(keyring("k1")));
  const rotated = deriveStateLedgerKeyFromStatusKeyring(
    JSON.stringify({ schema_version: 1, active: "k2", keys: { k1, k2, k3: Buffer.alloc(32, 3).toString("base64url") }, legacy_tokens: [] })
  );
  assert.deepEqual(rotated, derived);
  assert.deepEqual(parseStateLedgerKey(Buffer.alloc(32, 7).toString("base64")), key);
  assert.throws(() => parseStateLedgerKey("invalid"), /32 bytes/);
  assert.throws(() => deriveStateLedgerKeyFromStatusKeyring(""), /AW_STATUS_KEYRING is required/);
});

test("GitHub contents transport reads blobs by file SHA and classifies CAS conflicts", async () => {
  const originalFetch = globalThis.fetch;
  const content = "encrypted-state";
  const calls: string[] = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("missing.json")) {
      return new Response("not found", { status: 404 });
    }
    return Response.json({
      type: "file",
      encoding: "base64",
      content: Buffer.from(content, "utf8").toString("base64"),
      sha: "c".repeat(40),
    });
  };
  try {
    const transport = createGithubContentsTransport({
      repository: "fongap-labs/action-worker",
      readToken: "read-token",
      writeToken: "write-token",
    });
    assert.deepEqual(await transport.read("state/v1/repo-a.json"), {
      content,
      version: "c".repeat(40),
    });
    assert.equal(await transport.read("state/v1/missing.json"), null);
    assert.match(calls[0] ?? "", /ref=aw-state/);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const listingTransport: StateLedgerTransport = {
    read: async () => null,
    write: async () => ({ version: "v1" }),
    listPaths: async () => [
      "state/v1/repo-a.json",
      "state/v1/repo-a.json",
      "state/v1/ignored.txt",
      "state/v1/../escape.json",
      "other/repo-b.json",
    ],
  };
  const listingStore = new StateLedgerStore({ key, namespace, transport: listingTransport });
  assert.deepEqual(await listingStore.listShards(), ["repo-a"]);
  assert.equal(isCasConflictError(new StateLedgerConflictError()), true);
  assert.equal(isCasConflictError(new Error("gh: HTTP 409 Conflict")), true);
  assert.equal(isCasConflictError(new Error('gh: "sha" wasn\'t supplied')), true);
  assert.equal(isCasConflictError(new Error("gh: HTTP 500")), false);
});

test("GitHub contents transport without a write token refuses ledger writes", async () => {
  const transport = createGithubContentsTransport({
    repository: "fongap-labs/action-worker",
    readToken: "read-token",
  });
  await assert.rejects(
    transport.write("state/v1/toolchain-discovery.json", "encrypted", null, "test"),
    /State ledger GitHub transport is read-only/,
  );
});

test("T01/T02: an unchanged ledger skips the write while real changes persist", async () => {
  const transport = new MemoryTransport();
  let clock = Date.parse(nowIso);
  const store = new StateLedgerStore({
    key,
    namespace,
    transport,
    now: () => new Date(clock),
  });
  const first = await store.update(shard, (current, now) =>
    upsertTask(current ?? createEmptyLedger(shard, now.toISOString()), createTaskRecord(identity(), now.toISOString()))
  );
  assert.equal(first.written, true);
  assert.equal(transport.writes, 1);
  clock += 60_000;
  // Same business content, only the envelope clock moved.
  const second = await store.update(shard, (current, now) =>
    current ?? createEmptyLedger(shard, now.toISOString())
  );
  assert.equal(second.written, false);
  assert.equal(transport.writes, 1);
  assert.equal(second.version, first.version);
  assert.equal(second.document.revision, first.document.revision);
  const equivalent = validateStateLedgerDocument({
    ...first.document,
    revision: first.document.revision + 9,
    updated_at: new Date(clock + 9000).toISOString(),
  });
  assert.equal(stateLedgerDocumentsEquivalent(first.document, equivalent), true);
  clock += 60_000;
  const third = await store.update(shard, (current, now) => {
    const base = current ?? createEmptyLedger(shard, now.toISOString());
    return appendRecovery(base, "task-observed", "manual-retry", now.toISOString());
  });
  assert.equal(third.written, true);
  assert.equal(transport.writes, 2);
  assert.equal(third.document.revision, first.document.revision + 1);
});

test("T03: a CAS retry re-reads the latest ledger and can still decide not to write", async () => {
  const initial = upsertTask(baseDocument(), createTaskRecord(identity(), nowIso));
  const external = appendRecovery(initial, "task-external", "external-writer", nowIso);
  let reads = 0;
  let writes = 0;
  const corePath = `${STATE_LEDGER_PATH_PREFIX}/${shard}.json`;
  const transport: StateLedgerTransport = {
    read: async (path) => {
      if (path !== corePath) return null;
      reads += 1;
      return reads === 1
        ? { content: sealStateLedger(key, namespace, shard, initial), version: "v1" }
        : { content: sealStateLedger(key, namespace, shard, external), version: "v2" };
    },
    write: async () => {
      writes += 1;
      throw new StateLedgerConflictError();
    },
  };
  const store = new StateLedgerStore({ key, namespace, transport, now: () => new Date(nowIso) });
  let calls = 0;
  const result = await store.update(shard, (current) => {
    calls += 1;
    if (!current) throw new Error("missing ledger");
    // First attempt proposes a change; the retry sees the external version and
    // finds nothing left to do after re-evaluating the latest state.
    return calls === 1 ? appendRecovery(current, "task-local", "local", nowIso) : current;
  });
  assert.equal(calls, 2);
  assert.equal(writes, 1);
  assert.equal(result.written, false);
  assert.equal(result.retries, 1);
  assert.deepEqual(result.document, external);
});

test("T03b: supersession retires older heads but keeps active leases and terminal evidence", () => {
  const oldIdentity = identity({ head_sha: "c".repeat(40), effective_merge_sha: "c".repeat(40) });
  const newIdentity = identity({ head_sha: "d".repeat(40), effective_merge_sha: "d".repeat(40) });
  let document = baseDocument();
  document = upsertTask(document, createTaskRecord(oldIdentity, nowIso));
  const oldId = taskIdForIdentity(oldIdentity);
  const leased = acquireDocumentLease(
    document,
    oldId,
    "runner",
    60_000,
    Date.parse(nowIso),
    () => "lease-old"
  );
  const result = supersedeOlderTasks(leased.document, newIdentity, Date.parse(nowIso) + 1000);
  assert.deepEqual(result.superseded, []);
  const afterExpiry = supersedeOlderTasks(leased.document, newIdentity, Date.parse(nowIso) + 61_000);
  assert.deepEqual(afterExpiry.superseded, [oldId]);
  assert.equal(afterExpiry.document.tasks[oldId]?.state, "Superseded");

  let passedDoc = baseDocument();
  let passed = createTaskRecord(oldIdentity, nowIso);
  passed = transitionTaskRecord(passed, "Running", { now: nowIso });
  passed = transitionTaskRecord(passed, "Passed", { now: nowIso });
  passedDoc = upsertTask(passedDoc, passed);
  const kept = supersedeOlderTasks(passedDoc, newIdentity, Date.parse(nowIso) + 1000);
  assert.deepEqual(kept.superseded, []);
});

test("T04/T08/T09: maintenance archives only eligible records and preserves live ones", () => {
  const at = Date.parse(nowIso);
  const later = at + 31 * 24 * 60 * 60 * 1000;
  let document = baseDocument();

  // Active work is never reclaimed, whatever its age.
  const pending = createTaskRecord(identity(40), nowIso);
  document = upsertTask(document, pending);
  const retry = createTaskRecord(identity(41), nowIso);
  const retryId = retry.task_id;
  document = upsertTask(
    document,
    transitionTaskRecord(
      transitionTaskRecord(retry, "Running", { now: nowIso }),
      "Retryable",
      { now: nowIso, failureClass: "infrastructure", resumeAt: new Date(at + 60_000).toISOString() }
    )
  );

  // Old terminal records become minimal summaries.
  const makeMerged = (pr: number) => {
    let record = createTaskRecord(identity(pr), nowIso);
    record = transitionTaskRecord(record, "Running", { now: nowIso });
    record = transitionTaskRecord(record, "Passed", { now: nowIso });
    record = transitionTaskRecord(record, "Queued", { now: nowIso });
    return transitionTaskRecord(record, "Merged", { now: nowIso });
  };
  const merged = makeMerged(42);
  document = upsertTask(document, merged);
  const superseded = transitionTaskRecord(createTaskRecord(identity(43), nowIso), "Superseded", {
    now: nowIso,
  });
  document = upsertTask(document, superseded);
  const failed = transitionTaskRecord(
    transitionTaskRecord(createTaskRecord(identity(44), nowIso), "Running", { now: nowIso }),
    "Failed",
    { now: nowIso, failureClass: "code", lastError: "compile error" }
  );
  document = upsertTask(document, failed);

  // A merged task with a still-active lease is protected.
  const leasedMerged = makeMerged(45);
  document = upsertTask(document, leasedMerged);
  document = acquireDocumentLease(
    document,
    leasedMerged.task_id,
    "owner",
    90 * 24 * 60 * 60 * 1000,
    at,
    () => "lease-merged"
  ).document;

  document = recordDedupe(document, "event-old", "task-1", new Date(at + 5000).toISOString(), at);
  document = appendRecovery(document, "task-1", "old-event", nowIso);
  const idleBudget = validateApiBudgetPool({
    pool_id: "idle",
    limit: 100,
    window_seconds: 3600,
    window_resets_at: new Date(at + 3_600_000).toISOString(),
    used: 0,
    requests: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
    paused_until: null,
    paused_reason: null,
  });
  const currentBudget = validateApiBudgetPool({
    ...idleBudget,
    pool_id: "current",
    window_resets_at: new Date(later + 3_600_000).toISOString(),
  });
  document = validateStateLedgerDocument({
    ...document,
    budgets: { idle: idleBudget, current: currentBudget },
  });

  const summary = maintainStateLedger(document, { now_ms: later });
  assert.equal(summary.changed, true);
  assert.deepEqual(summary.archived_tasks.sort(), [merged.task_id, superseded.task_id, failed.task_id].sort());
  assert.equal(summary.document.tasks[pending.task_id]?.state, "Pending");
  assert.equal(summary.document.tasks[retryId]?.state, "Retryable");
  assert.equal(summary.document.tasks[merged.task_id], undefined);
  assert.equal(summary.document.terminal[merged.task_id]?.state, "Merged");
  assert.equal(summary.document.terminal[failed.task_id]?.reason, "compile error");
  assert.equal(summary.document.tasks[leasedMerged.task_id]?.state, "Merged");
  assert.equal(summary.document.leases[leasedMerged.task_id]?.lease_id, "lease-merged");
  assert.deepEqual(Object.keys(summary.document.dedupe), []);
  assert.deepEqual(summary.document.recovery, []);
  assert.deepEqual(Object.keys(summary.document.budgets), ["current"]);
  assert.deepEqual(summary.pruned_budgets, ["idle"]);

  // Idempotent: a second sweep changes nothing.
  const again = maintainStateLedger(summary.document, { now_ms: later });
  assert.equal(again.changed, false);
  assert.deepEqual(again.archived_tasks, []);
});

test("T11: capacity reports exact plaintext bytes and the 80% warning line", () => {
  const capacity = measureStateLedgerCapacity(baseDocument());
  assert.equal(capacity.max_plaintext_bytes, 512 * 1024);
  assert.equal(capacity.level, "ok");
  assert.equal(capacity.plaintext_bytes, Buffer.byteLength(JSON.stringify(baseDocument())));
  const tasks: Record<string, ReturnType<typeof createTaskRecord>> = {};
  for (let index = 0; index < 300; index += 1) {
    const sha = index.toString(16).padStart(40, "0");
    const record = createTaskRecord(identity({ head_sha: sha, effective_merge_sha: sha }), nowIso);
    tasks[record.task_id] = record;
  }
  const large = validateStateLedgerDocument({ ...baseDocument(), tasks });
  const largeCapacity = measureStateLedgerCapacity(large);
  assert.equal(largeCapacity.level, largeCapacity.ratio >= 0.8 ? "warning" : "ok");
  assert.ok(largeCapacity.plaintext_bytes > capacity.plaintext_bytes);
});

test("T15: sealed v2 ledgers migrate with an empty terminal summary map", () => {
  const current = baseDocument();
  const { terminal: _terminal, ...v2 } = current;
  const sealed = sealBytes(
    key,
    "state-ledger",
    namespace,
    shard,
    Buffer.from(JSON.stringify({ ...v2, schema_version: "2" }), "utf8")
  );
  const envelope = JSON.stringify({
    schema_version: "2",
    shard,
    sealed: sealed.toString("base64"),
  });
  const opened = openStateLedger(key, namespace, shard, envelope);
  assert.equal(opened.schema_version, STATE_LEDGER_SCHEMA_VERSION);
  assert.deepEqual(opened.terminal, {});
  assert.deepEqual(opened.tasks, {});
});

function largeLedger(): StateLedgerDocument {
  const tasks: Record<string, ReturnType<typeof createTaskRecord>> = {};
  for (let index = 0; index < 600; index += 1) {
    const sha = index.toString(16).padStart(40, "0");
    const record = createTaskRecord(identity({ head_sha: sha, effective_merge_sha: sha }), nowIso);
    tasks[record.task_id] = record;
  }
  return validateStateLedgerDocument({ ...baseDocument(), tasks });
}

test("sealed v4 ledgers compress large documents and skip small ones", () => {
  const small = JSON.parse(sealStateLedger(key, namespace, shard, baseDocument()));
  assert.equal(small.schema_version, "4");
  assert.equal(small.payload, "raw");
  assert.ok(Buffer.from(small.sealed, "base64").length <= JSON.stringify(baseDocument()).length + 40);

  const document = largeLedger();
  const envelopeText = sealStateLedger(key, namespace, shard, document);
  const sealedEnvelope = JSON.parse(envelopeText);
  assert.equal(sealedEnvelope.schema_version, "4");
  assert.equal(sealedEnvelope.payload, "gzip");
  const plainBytes = Buffer.byteLength(JSON.stringify(document), "utf8");
  assert.ok(plainBytes > 256 * 1024);
  assert.ok(plainBytes <= 512 * 1024);
  assert.ok(Buffer.from(sealedEnvelope.sealed, "base64").length < plainBytes / 10);
  const opened = openStateLedger(key, namespace, shard, envelopeText);
  assert.ok(stateLedgerDocumentsEquivalent(opened, document));
});

test("sealed v3 ledgers migrate in place while payload AAD and tampering fail closed", () => {
  const document = largeLedger();
  const v3Plain = Buffer.from(JSON.stringify({ ...document, schema_version: "3" }), "utf8");
  const v3Sealed = sealBytes(key, "state-ledger", namespace, shard, v3Plain);
  const v3Envelope = JSON.stringify({
    schema_version: "3",
    shard,
    sealed: v3Sealed.toString("base64"),
  });
  assert.ok(stateLedgerDocumentsEquivalent(openStateLedger(key, namespace, shard, v3Envelope), document));

  const v4Envelope = JSON.parse(sealStateLedger(key, namespace, shard, document));
  assert.throws(
    () =>
      openStateLedger(
        key,
        namespace,
        shard,
        JSON.stringify({ ...v4Envelope, payload: "raw" })
      ),
    { message: "Sealed artifact does not belong to this key, repository and project." }
  );
  const raw = Buffer.from(v4Envelope.sealed, "base64");
  const last = raw.length - 1;
  raw[last] = (raw[last] ?? 0) ^ 1;
  assert.throws(
    () =>
      openStateLedger(
        key,
        namespace,
        shard,
        JSON.stringify({ ...v4Envelope, sealed: raw.toString("base64") })
      ),
    { message: "Sealed artifact does not belong to this key, repository and project." }
  );
});

test("compressed ledger envelopes reject corrupt or oversized decompression", () => {
  const corrupt = sealBytes(
    key,
    "state-ledger-v4",
    namespace,
    shard,
    Buffer.from("not-gzip", "utf8"),
    undefined,
    "gzip"
  );
  assert.throws(
    () =>
      openStateLedger(
        key,
        namespace,
        shard,
        JSON.stringify({ schema_version: "4", shard, payload: "gzip", sealed: corrupt.toString("base64") })
      ),
    { message: "State ledger compressed document is invalid or oversized." }
  );
  const oversized = gzipSync(Buffer.alloc(600 * 1024, "a"), { level: 9 });
  const bomb = sealBytes(key, "state-ledger-v4", namespace, shard, oversized, undefined, "gzip");
  assert.throws(
    () =>
      openStateLedger(
        key,
        namespace,
        shard,
        JSON.stringify({ schema_version: "4", shard, payload: "gzip", sealed: bomb.toString("base64") })
      ),
    { message: "State ledger compressed document is invalid or oversized." }
  );
});

test("GitHub state publication refuses held or unreadable maintenance refs before any write", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const transport = createGithubContentsTransport({ repository: "fongap-labs/action-worker", readToken: "read-token", writeToken: "write-token" });
    for (const refs of [[{ ref: "refs/tags/aw-state-maintenance-lock" }], null, {}]) {
      globalThis.fetch = async (url) => {
        assert.match(String(url), /matching-refs\/tags\/aw-state-maintenance-/);
        return Response.json(refs);
      };
      await assert.rejects(transport.write("state/v1/repo-a.json", "encrypted", null, "test"), /maintenance lock is held or unreadable/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
