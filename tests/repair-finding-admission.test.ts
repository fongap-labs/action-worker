import assert from "node:assert/strict";
import { test } from "node:test";
import { admitRepairFinding, type RepairFinding } from "../scripts/repair-finding-admission.ts";
import {
  RepairLedgerConflictError,
  type RepairLedgerDocument,
  type RepairLedgerSnapshot,
} from "../scripts/repair-ledger-store.ts";
import { applyRepairLedgerEvent } from "../scripts/repair-lifecycle-ledger.ts";

const repository = "example/project";
const root = "a".repeat(64);
const head = "b".repeat(40);
const timestamp = "2026-11-21T11:00:00Z";

function finding(issueNumber = 17): RepairFinding {
  return {
    repository,
    issue_number: issueNumber,
    failure_run_id: 42,
    failure_head_sha: head,
    root_cause_sha256: root,
    now: timestamp,
  };
}

function gh(
  options: {
    isPrivate?: boolean;
    runId?: number;
    runConclusion?: string;
    runStatus?: string;
    runHead?: string;
    runRepo?: string;
    issueState?: string;
    issueBody?: string;
    isPull?: boolean;
    badRepo?: boolean;
  } = {}
) {
  return {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}`) {
        return {
          full_name: options.badRepo ? "other/repository" : repository,
          default_branch: "main",
          private: options.isPrivate ?? false,
        };
      }
      if (path === `repos/${repository}/actions/runs/${options.runId ?? 42}`) {
        return {
          id: options.runId ?? 42,
          status: options.runStatus ?? "completed",
          conclusion: options.runConclusion ?? "failure",
          path: ".github/workflows/ci.yml",
          head_sha: options.runHead ?? head,
          repository: { full_name: options.runRepo ?? repository },
        };
      }
      if (path.startsWith(`repos/${repository}/issues/`)) {
        return {
          number: Number(path.split("/").at(-1)),
          state: options.issueState ?? "open",
          body: options.issueBody ?? null,
          ...(options.isPull ? { pull_request: { url: "private" } } : {}),
        };
      }
      throw new Error("Unexpected GitHub request.");
    },
  };
}

class FakeStore {
  readonly documents = new Map<string, RepairLedgerDocument>();
  writes = 0;
  public lastPrivate = false;
  public lastKey: Buffer | null = null;
  public conflictOnCreate = false;

  async readByRoot(
    source: string,
    fingerprint: string,
    isPrivate: boolean,
    key: Buffer | null
  ): Promise<RepairLedgerSnapshot | null> {
    assert.equal(source, repository);
    assert.equal(fingerprint, root);
    this.lastPrivate = isPrivate;
    this.lastKey = key;
    const record = this.documents.get(fingerprint);
    return record
      ? {
          document: record,
          commit_sha: "e".repeat(40),
          tree_sha: "f".repeat(40),
          is_private: isPrivate,
        }
      : null;
  }

  async create(
    document: RepairLedgerDocument,
    isPrivate: boolean,
    key: Buffer | null
  ): Promise<RepairLedgerSnapshot> {
    this.writes += 1;
    assert.equal(isPrivate, this.lastPrivate);
    assert.equal(key, this.lastKey);
    if (this.conflictOnCreate) {
      this.conflictOnCreate = false;
      this.documents.set(document.entry.root_cause_sha256, document);
      throw new RepairLedgerConflictError();
    }
    if (this.documents.has(document.entry.root_cause_sha256)) throw new RepairLedgerConflictError();
    this.documents.set(document.entry.root_cause_sha256, document);
    return {
      document,
      commit_sha: "e".repeat(40),
      tree_sha: "f".repeat(40),
      is_private: isPrivate,
    };
  }
}

test("completed failed run creates one discovered task, not an asserted diagnosis", async () => {
  const store = new FakeStore();
  const admitted = await admitRepairFinding(store, gh(), finding(), null);
  assert.equal(admitted.outcome, "created");
  assert.equal(admitted.stage, "discovered");
  assert.equal(admitted.issue_number, 17);
  assert.equal(store.writes, 1);
  assert.equal(store.documents.get(root)?.entry.root_cause_evidence_sha256, null);
  assert.equal(store.documents.get(root)?.entry.failure_run_id, 42);
  assert.equal(store.documents.get(root)?.entry.failure_head_sha, head);
});

test("the same root in a different Issue reuses the original task and Issue", async () => {
  const store = new FakeStore();
  const first = await admitRepairFinding(store, gh(), finding(17), null);
  const replay = await admitRepairFinding(store, gh(), finding(23), null);
  assert.equal(replay.outcome, "existing");
  assert.equal(replay.task_id, first.task_id);
  assert.equal(replay.issue_number, 17);
  assert.equal(store.documents.get(root)?.entry.failure_run_id, 42);
  assert.equal(store.documents.get(root)?.entry.failure_head_sha, head);
  assert.equal(store.writes, 1);
  const record = store.documents.get(root);
  assert.ok(record);
  const diagnosed = applyRepairLedgerEvent(
    record.entry,
    0,
    { kind: "root-cause-verified", evidenceSha256: "c".repeat(64) },
    timestamp
  );
  store.documents.set(root, { ...record, entry: diagnosed });
  const again = await admitRepairFinding(store, gh(), finding(29), null);
  assert.equal(again.stage, "diagnosed");
  assert.equal(store.writes, 1);
});

test("concurrent initial Git Ref creation returns the winning record without overwriting", async () => {
  const store = new FakeStore();
  store.conflictOnCreate = true;
  const admitted = await admitRepairFinding(store, gh(), finding(), null);
  assert.equal(admitted.outcome, "existing");
  assert.equal(store.writes, 1);
});

test("no matching failed Actions run means no ledger creation", async () => {
  for (const options of [
    { runStatus: "in_progress" },
    { runConclusion: "success" },
    { runConclusion: "cancelled" },
    { runHead: "d".repeat(40) },
    { runRepo: "other/repository" },
    { issueState: "closed" },
    { isPull: true },
    { badRepo: true },
  ]) {
    const store = new FakeStore();
    await assert.rejects(admitRepairFinding(store, gh(options), finding(), null));
    assert.equal(store.writes, 0);
  }
});

test("private records require the existing encryption key and remain private", async () => {
  const store = new FakeStore();
  await assert.rejects(
    admitRepairFinding(store, gh({ isPrivate: true }), finding(), null),
    /AW_ARTIFACT_KEY/
  );
  const key = Buffer.alloc(32, 7);
  await admitRepairFinding(store, gh({ isPrivate: true }), finding(), key);
  assert.equal(store.lastPrivate, true);
  assert.equal(store.lastKey, key);
});

test("malformed and mismatched candidate identifiers are rejected before API calls", async () => {
  const store = new FakeStore();
  for (const invalid of [
    { ...finding(), root_cause_sha256: "unverified textual root cause" },
    { ...finding(), failure_head_sha: "wrong-sha" },
    { ...finding(), failure_run_id: 0 },
    { ...finding(), issue_number: -1 },
    { ...finding(), repository: "bad/../source" },
  ]) {
    await assert.rejects(admitRepairFinding(store, gh(), invalid, null), /identifiers/);
  }
  assert.equal(store.writes, 0);
});

test("auto-resolved Issue link must still match the run at the final admission read", async () => {
  const marker = `<!-- aw-repair-failure:v1 run=42 sha=${head} -->`;
  const store = new FakeStore();
  const accepted = await admitRepairFinding(
    store,
    gh({ issueBody: marker }),
    finding(),
    null,
    true
  );
  assert.equal(accepted.outcome, "created");
  assert.equal(store.writes, 1);

  const invalidBodies = [
    marker.replace("run=42", "run=43"),
    marker.replace(head, "c".repeat(40)),
    marker + "\n" + marker,
    "",
  ];
  for (const issueBody of invalidBodies) {
    const freshStore = new FakeStore();
    await assert.rejects(
      admitRepairFinding(freshStore, gh({ issueBody }), finding(), null, true),
      /marker changed/
    );
    assert.equal(freshStore.writes, 0);
  }
});

test("a completed fingerprint cannot certify a distinct verified failed run as completed", async () => {
  const store = new FakeStore();
  await admitRepairFinding(store, gh(), finding(), null);
  const record = store.documents.get(root);
  assert.ok(record);
  const events = [
    { kind: "root-cause-verified", evidenceSha256: "c".repeat(64) },
    { kind: "repair-created", headSha: "d".repeat(40), baseSha: head, prNumber: 100 },
    { kind: "ci-started", headSha: "d".repeat(40), baseSha: head, runId: 99 },
    { kind: "ci-verified", headSha: "d".repeat(40), baseSha: head, runId: 99, evidenceSha256: "e".repeat(64) },
  ] as const;
  let entry = record.entry;
  for (const event of events) entry = applyRepairLedgerEvent(entry, entry.revision, event, timestamp);
  assert.equal(entry.stage, "completed");
  const completed = { ...record, entry };
  store.documents.set(root, completed);
  const replay = await admitRepairFinding(store, gh(), finding(23), null);
  assert.equal(replay.outcome, "existing");
  assert.equal(replay.stage, "completed");
  const newFailure = { ...finding(29), failure_run_id: 43, failure_head_sha: "f".repeat(40) };
  const result = await admitRepairFinding(store, gh({ runId: 43, runHead: newFailure.failure_head_sha }), newFailure, null);
  assert.equal(result.outcome, "review_required");
  assert.equal(store.writes, 1);
  assert.equal(store.documents.get(root), completed);
  const legacy = { ...completed, entry: { ...entry, failure_run_id: null, failure_head_sha: null } };
  store.documents.set(root, legacy);
  const ambiguous = await admitRepairFinding(store, gh(), finding(), null);
  assert.equal(ambiguous.outcome, "review_required");
  assert.equal(store.documents.get(root), legacy);
  assert.equal(store.writes, 1);
});
