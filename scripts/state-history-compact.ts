// Guarded automation for compacting aw-state Git history.
//
// The switch is conditional on the audited HEAD, uses an atomic maintenance
// ref, keeps an unverified recovery point on ambiguous outcomes, and defaults
// to read-only rehearsal. Explicit apply is required for any remote mutation.
import { isJsonRecord, githubEnvironment } from "./github-api.ts";
import { STATE_MAINTENANCE_REF_PREFIX, STATE_MAINTENANCE_LOCK_REF, STATE_MAINTENANCE_TAG_PREFIX } from "./state-maintenance-contract.ts";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";
import {
  auditStateHistory,
  createGitRunner,
  type GitRunner,
  type StateHistoryAudit,
} from "./state-history-audit.ts";
import {
  deriveStateLedgerKeyFromStatusKeyring,
  openStateLedger,
  parseStateLedgerKey,
  STATE_LEDGER_BRANCH,
} from "./state-ledger.ts";

export const COMPACTION_HISTORY_TRIGGER_BYTES = 32 * 1024 * 1024;
export const COMPACTION_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const RECOVERY_POINT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAINTENANCE_LOCK_TTL_MS = 60 * 60 * 1000;
export const RECOVERY_REF_PREFIX = "refs/tags/aw-state-recovery-verified-";
export const PENDING_RECOVERY_REF_PREFIX = "refs/tags/aw-state-recovery-pending-";
export const LOCK_REF_PREFIX = STATE_MAINTENANCE_REF_PREFIX;
export const MAINTENANCE_LOCK_REF = STATE_MAINTENANCE_LOCK_REF;
export const COMPACTION_MESSAGE_PREFIX = "chore(state): compact runtime history ";
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type CompactionMode = "dry-run" | "apply";

export type CompactionInputs = {
  mode: CompactionMode;
  now_ms: number;
  repository_bytes: number;
  history_bytes: number;
  last_compaction_ms: number | null;
  /** null means the count could not be read; apply must fail closed. */
  active_writers: number | null;
  history_trigger_bytes?: number;
  cooldown_ms?: number;
};

export type CompactionDecision = {
  eligible: boolean;
  apply: boolean;
  reasons: string[];
};

export function evaluateHistoryCompaction(input: CompactionInputs): CompactionDecision {
  const historyTrigger = input.history_trigger_bytes ?? COMPACTION_HISTORY_TRIGGER_BYTES;
  const cooldown = input.cooldown_ms ?? COMPACTION_COOLDOWN_MS;
  if (!Number.isFinite(input.now_ms) || !Number.isFinite(input.repository_bytes) || !Number.isFinite(input.history_bytes)) {
    throw new CliError("History compaction inputs are invalid.", 65);
  }
  const reasons: string[] = [];
  if (input.history_bytes < historyTrigger) {
    reasons.push(
      `aw-state history ${input.history_bytes} bytes is below the ${historyTrigger} byte trigger`
    );
  }
  if (input.last_compaction_ms !== null && input.now_ms - input.last_compaction_ms < cooldown) {
    reasons.push("the previous compaction is still inside its cooldown");
  }
  if (input.active_writers === null) {
    reasons.push("active state writers could not be counted");
  } else if (input.active_writers > 0) {
    reasons.push(`${input.active_writers} state-writing workflow run(s) are still active`);
  }
  const eligible = reasons.length === 0;
  return {
    eligible,
    apply: eligible && input.mode === "apply",
    reasons,
  };
}

/** Epoch encoded in a managed tag name, or null for unrelated refs. */
export function tagRefEpoch(ref: string, prefix: string): number | null {
  if (!ref.startsWith(prefix)) return null;
  const raw = ref.slice(prefix.length);
  if (!/^\d{10,13}$/.test(raw)) return null;
  const value = Number(raw);
  // Accept both seconds and milliseconds so old refs stay parseable.
  return raw.length <= 10 ? value * 1000 : value;
}

export function planTagCleanup(
  refs: readonly string[],
  prefix: string,
  now_ms: number,
  retention_ms: number,
  keep: readonly string[] = []
): { keep: string[]; remove: string[] } {
  if (!Number.isFinite(now_ms) || !Number.isSafeInteger(retention_ms) || retention_ms < 0) {
    throw new CliError("Tag cleanup inputs are invalid.", 65);
  }
  const kept: string[] = [];
  const removed: string[] = [];
  for (const ref of [...new Set(refs)].sort()) {
    const epoch = tagRefEpoch(ref, prefix);
    if (epoch === null) continue;
    if (keep.includes(ref)) {
      kept.push(ref);
      continue;
    }
    if (now_ms - epoch >= retention_ms) removed.push(ref);
    else kept.push(ref);
  }
  return { keep: kept, remove: removed };
}

export type MaintenanceLockPlan = {
  state: "free" | "held" | "stale";
  active: string | null;
  stale: string[];
};

export function planMaintenanceLock(
  refs: readonly string[],
  now_ms: number,
  ttl_ms: number = MAINTENANCE_LOCK_TTL_MS
): MaintenanceLockPlan {
  if (refs.includes(MAINTENANCE_LOCK_REF)) {
    return { state: "held", active: MAINTENANCE_LOCK_REF, stale: [] };
  }
  const locks = [...new Set(refs)]
    .map((ref) => ({ ref, epoch: tagRefEpoch(ref, LOCK_REF_PREFIX) }))
    .filter((entry): entry is { ref: string; epoch: number } => entry.epoch !== null)
    .sort((left, right) => left.epoch - right.epoch);
  const active = locks.filter((entry) => now_ms - entry.epoch < ttl_ms);
  const stale = locks.filter((entry) => now_ms - entry.epoch >= ttl_ms).map((entry) => entry.ref);
  if (active.length > 0) {
    return { state: "held", active: active[active.length - 1]?.ref ?? null, stale };
  }
  return { state: stale.length > 0 ? "stale" : "free", active: null, stale };
}

/** Last compaction recorded at the orphan root of the state branch. */
export function lastCompactionFromRoot(run: GitRunner, branch: string): number | null {
  const lines = run(["log", "--max-parents=0", "--format=%ct %s", branch])
    .split(/\r?\n/)
    .filter(Boolean);
  let latest: number | null = null;
  for (const line of lines) {
    const match = line.match(/^(\d+) (.*)$/);
    if (!match) continue;
    if (!(match[2] ?? "").startsWith(COMPACTION_MESSAGE_PREFIX)) continue;
    latest = Math.max(latest ?? 0, Number(match[1]) * 1000);
  }
  return latest;
}

export type ReplacementCommit = { head: string; tree: string; commit: string };

/**
 * Build an orphan commit carrying exactly the audited tree. The tree object is
 * content addressed, so an identical tree proves an identical snapshot.
 */
export function createReplacementCommit(
  run: GitRunner,
  head: string,
  nowIso: string
): ReplacementCommit {
  if (!Number.isFinite(Date.parse(nowIso))) {
    throw new CliError("Replacement commit time is invalid.", 65);
  }
  const resolved = run(["rev-parse", `${head}^{commit}`]).trim();
  const tree = run(["rev-parse", `${resolved}^{tree}`]).trim();
  const commit = run([
    "-c",
    "user.name=Action Worker",
    "-c",
    "user.email=action-worker",
    "commit-tree",
    tree,
    "-m",
    `${COMPACTION_MESSAGE_PREFIX}${nowIso}`,
  ]).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new CliError("Replacement commit was not created.", 65);
  }
  if (run(["rev-parse", `${commit}^{tree}`]).trim() !== tree) {
    throw new CliError("Replacement commit tree differs from the audited snapshot.", 65);
  }
  return { head: resolved, tree, commit };
}

export type SnapshotVerification = { shards: number; badges: number };

/** Open every encrypted shard and parse every badge before a rewrite. */
export function verifyStateSnapshot(
  run: GitRunner,
  head: string,
  key: Buffer,
  namespace: string
): SnapshotVerification {
  const paths = run(["ls-tree", "-r", "--name-only", head])
    .split(/\r?\n/)
    .filter(Boolean);
  let shards = 0;
  let badges = 0;
  for (const path of paths) {
    if (path.startsWith("state/v1/") && path.endsWith(".json")) {
      const shard = path.slice("state/v1/".length, -".json".length);
      openStateLedger(key, namespace, shard, run(["show", `${head}:${path}`]));
      shards += 1;
    } else if (path.startsWith("badges/v1/") && path.endsWith(".json")) {
      const parsed: unknown = JSON.parse(run(["show", `${head}:${path}`]));
      if (
        !isJsonRecord(parsed) ||
        typeof parsed.message !== "string" ||
        typeof parsed.color !== "string" ||
        typeof parsed.label !== "string"
      ) {
        throw new CliError("Badge state document is invalid.", 65);
      }
      badges += 1;
    }
  }
  return { shards, badges };
}

async function githubApi(
  method: string,
  endpoint: string,
  token: string,
  body?: unknown
): Promise<unknown> {
  const args = ["api", "--method", method, endpoint];
  if (body !== undefined) args.push("--input", "-");
  const raw = await runCommand("gh", args, {
    env: githubEnvironment(token),
    ...(body === undefined ? {} : { input: JSON.stringify(body) }),
    timeoutMs: 30_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  const text = raw.toString("utf8").trim();
  return text === "" ? null : JSON.parse(text);
}

async function listRefs(namespace: string, token: string, prefix: string): Promise<string[]> {
  const response = await githubApi(
    "GET",
    `repos/${namespace}/git/matching-refs/${prefix}`,
    token
  );
  if (!Array.isArray(response)) {
    throw new CliError("GitHub ref listing is invalid.", 65);
  }
  return response.map((entry) => {
    if (!isJsonRecord(entry) || typeof entry.ref !== "string" || !entry.ref.startsWith(`refs/${prefix}`)) {
      throw new CliError("GitHub ref listing contains an invalid entry.", 65);
    }
    return entry.ref;
  });
}

async function createRef(namespace: string, token: string, ref: string, sha: string): Promise<void> {
  await githubApi("POST", `repos/${namespace}/git/refs`, token, { ref, sha });
}

async function deleteTag(namespace: string, token: string, tag: string): Promise<void> {
  await githubApi(
    "DELETE",
    `repos/${namespace}/git/refs/tags/${encodeURIComponent(tag)}`,
    token
  );
}

type WriterInventoryIssue = {
  reason: "INVALID_MAINTENANCE_RUN" | "MISSING_ACTIONS_TOKEN" | "API_TRANSIENT" |
    "API_READ_FAILED" | "INVALID_RESPONSE" | "PAGE_LIMIT" | "COUNT_MISMATCH" | "INVALID_RUN_ID";
  attempt: number;
  status?: string;
  total_count?: number;
  returned_count?: number;
};

// Owner-approved exception for one GitHub queue record that exceeds GitHub's
// 35-day workflow lifetime, has never created a job, and predates aw-state.
// Audited immutable release-app source only dispatches current workflows; it
// does not write state. Never exempt any other run, attempt, or active job.
const EXPIRED_RELEASE_RUN_ID = 42061176383;
const EXPIRED_RELEASE_RUN_TIME = "2026-11-05T16:05:05Z";
const EXPIRED_RELEASE_RUN_SHA = "b37243819b1e4be04f991f21bc0e97ea40799456";

export function isApprovedExpiredReleaseRun(entry: unknown, nowMs: number): boolean {
  return isJsonRecord(entry) && Number.isFinite(nowMs) &&
    entry.id === EXPIRED_RELEASE_RUN_ID && entry.workflow_id === 382635222 &&
    entry.head_sha === EXPIRED_RELEASE_RUN_SHA && entry.head_branch === "main" &&
    entry.path === ".github/workflows/release-app.yml" && entry.event === "workflow_dispatch" &&
    entry.status === "queued" && entry.conclusion === null && entry.run_attempt === 1 &&
    entry.created_at === EXPIRED_RELEASE_RUN_TIME && entry.updated_at === EXPIRED_RELEASE_RUN_TIME &&
    entry.run_started_at === EXPIRED_RELEASE_RUN_TIME &&
    nowMs - Date.parse(EXPIRED_RELEASE_RUN_TIME) > 35 * 24 * 60 * 60 * 1_000;
}

export function verifyApprovedExpiredReleaseRun(entry: unknown, jobs: unknown, nowMs: number): boolean {
  return isApprovedExpiredReleaseRun(entry, nowMs) && isJsonRecord(jobs) &&
    jobs.total_count === 0 && Array.isArray(jobs.jobs) && jobs.jobs.length === 0;
}

type WriterInventoryOptions = {
  onIssue?: (issue: WriterInventoryIssue) => void;
  wait?: (milliseconds: number) => Promise<void>;
  verifyExpiredReleaseRun?: () => Promise<boolean>;
  nowMs?: number;
  onExpiredRunExcluded?: (id: number) => void;
};

/** Count every nonterminal central workflow, not a hand-maintained writer list.
 * Every attempted snapshot must be complete; retry a transient API fault or
 * count race as a whole, never merge incomplete snapshots or infer zero.
 * Only the current maintenance run and the explicitly approved expired record
 * (with fresh zero-job evidence) can be excluded.
 */
export async function countActiveStateWriters(
  read: (status: string) => Promise<unknown>,
  maintenanceRunId: number,
  options: WriterInventoryOptions = {}
): Promise<number | null> {
  if (!Number.isSafeInteger(maintenanceRunId) || maintenanceRunId <= 0) {
    options.onIssue?.({ reason: "INVALID_MAINTENANCE_RUN", attempt: 0 });
    return null;
  }
  const wait = options.wait ?? ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const active = new Set<number>();
    let expiredRunMatches = false;
    let expiredRunConflicts = false;
    let issue: WriterInventoryIssue | undefined;
    for (const status of ["queued", "in_progress", "waiting", "requested", "pending"]) {
      let response: unknown;
      try {
        response = await read(status);
      } catch (error) {
        const transient = error instanceof CliError && [75, 124].includes(error.exitCode);
        issue = { reason: transient ? "API_TRANSIENT" : "API_READ_FAILED", attempt, status };
        break;
      }
      if (!isJsonRecord(response) || !Number.isSafeInteger(response.total_count) ||
          (response.total_count as number) < 0 || !Array.isArray(response.workflow_runs)) {
        issue = { reason: "INVALID_RESPONSE", attempt, status };
        break;
      }
      const total = response.total_count as number;
      const returned = response.workflow_runs.length;
      if (total > 100 || returned > 100) {
        issue = { reason: "PAGE_LIMIT", attempt, status, total_count: total, returned_count: returned };
        break;
      }
      if (total !== returned) {
        issue = { reason: "COUNT_MISMATCH", attempt, status, total_count: total, returned_count: returned };
        break;
      }
      for (const entry of response.workflow_runs) {
        if (!isJsonRecord(entry) || typeof entry.id !== "number" ||
            !Number.isSafeInteger(entry.id) || entry.id <= 0) {
          issue = { reason: "INVALID_RUN_ID", attempt, status };
          break;
        }
        if (entry.id !== maintenanceRunId) active.add(entry.id);
        if (entry.id === EXPIRED_RELEASE_RUN_ID) {
          if (status === "queued" && isApprovedExpiredReleaseRun(entry, options.nowMs ?? Date.now())) {
            expiredRunMatches = true;
          } else {
            expiredRunConflicts = true;
          }
        }
      }
      if (issue) break;
    }
    if (!issue) {
      if (expiredRunMatches && !expiredRunConflicts && options.verifyExpiredReleaseRun) {
        // If either API read is unavailable or the record changed, count it.
        try {
          if (await options.verifyExpiredReleaseRun()) {
            active.delete(EXPIRED_RELEASE_RUN_ID);
            options.onExpiredRunExcluded?.(EXPIRED_RELEASE_RUN_ID);
          }
        } catch {
          // Keep the run in the inventory.
        }
      }
      return active.size;
    }
    options.onIssue?.(issue);
    if (attempt === 3 || !["API_TRANSIENT", "COUNT_MISMATCH"].includes(issue.reason)) return null;
    await wait(attempt * 1_000);
  }
  return null;
}

async function activeStateWriters(
  namespace: string,
  token: string | null,
  issues: WriterInventoryIssue[],
  excluded: number[]
): Promise<number | null> {
  if (!token) {
    issues.push({ reason: "MISSING_ACTIONS_TOKEN", attempt: 0 });
    return null;
  }
  return await countActiveStateWriters(
    (status) => githubApi("GET", `repos/${namespace}/actions/runs?status=${status}&per_page=100`, token),
    Number(process.env.GITHUB_RUN_ID),
    {
      onIssue: (issue) => issues.push(issue),
      onExpiredRunExcluded: (id) => excluded.push(id),
      ...(namespace === "fongap-labs/action-worker" ? {
        verifyExpiredReleaseRun: async () => {
          const endpoint = `repos/${namespace}/actions/runs/${EXPIRED_RELEASE_RUN_ID}`;
          const jobs = await githubApi("GET", `${endpoint}/jobs?filter=all&per_page=100`, token);
          const record = await githubApi("GET", endpoint, token);
          return verifyApprovedExpiredReleaseRun(record, jobs, Date.now());
        },
      } : {}),
    }
  );
}

function stateKey(): Buffer {
  const raw = process.env.AW_STATE_LEDGER_KEY ?? "";
  if (raw) return parseStateLedgerKey(raw);
  return deriveStateLedgerKeyFromStatusKeyring(process.env.AW_STATUS_KEYRING ?? "");
}

async function finishMaintenance(namespace: string, token: string, releaseLock: boolean, report: Record<string, unknown>): Promise<void> {
  try {
    if (releaseLock) await deleteTag(namespace, token, MAINTENANCE_LOCK_REF.slice("refs/tags/".length));
  } catch {
    report.status = "FAIL";
    report.lock_retained = true;
    throw new CliError("Maintenance lock release could not be verified.", 65);
  } finally {
    console.log(JSON.stringify(report, null, 2));
  }
}

async function main(): Promise<void> {
  const namespace = process.env.AW_STATE_NAMESPACE || process.env.GITHUB_REPOSITORY || "";
  if (!REPOSITORY.test(namespace)) {
    throw new CliError("AW_STATE_NAMESPACE must be owner/repository.", 64);
  }
  const branch = process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH;
  const mainBranch = process.env.AW_STATE_MAIN_BRANCH || "main";
  if (branch === mainBranch || branch !== STATE_LEDGER_BRANCH) {
    throw new CliError("History compaction may target only the configured state data branch.", 64);
  }
  const auditRef = process.env.AW_STATE_AUDIT_REF || branch;
  if (auditRef !== branch && auditRef !== `origin/${branch}`) {
    throw new CliError("Audit ref must identify the actual state branch.", 65);
  }
  const mode: CompactionMode =
    process.argv.includes("--apply") || process.env.AW_STATE_COMPACTION_MODE === "apply"
      ? "apply"
      : "dry-run";
  const writeToken = process.env.AW_STATE_WRITE_TOKEN ?? "";
  const readToken = process.env.AW_STATE_READ_TOKEN || writeToken;
  if (!readToken) {
    throw new CliError("State read token is required for history compaction.", 77);
  }
  if (mode === "apply" && !writeToken) {
    throw new CliError("State write token is required to apply history compaction.", 77);
  }
  const actionsToken = process.env.AW_STATE_ACTIONS_TOKEN ?? null;
  const now = new Date();
  const directory = process.cwd();
  const run = createGitRunner(directory);
  const audit: StateHistoryAudit = auditStateHistory(run, {
    state_branch: auditRef,
    main_branch: mainBranch,
    now_ms: now.getTime(),
  });
  const repositoryInfo: unknown = await githubApi(
    "GET",
    `repos/${namespace}`,
    readToken
  );
  const repositoryBytes =
    isJsonRecord(repositoryInfo) && typeof repositoryInfo.size === "number"
      ? repositoryInfo.size * 1024
      : 0;
  if (repositoryBytes <= 0) {
    throw new CliError("Repository size is unavailable for history compaction.", 65);
  }
  const lastCompaction = lastCompactionFromRoot(run, auditRef);
  const writerInventoryIssues: WriterInventoryIssue[] = [];
  const excludedExpiredRuns: number[] = [];
  const activeWriters = await activeStateWriters(namespace, actionsToken, writerInventoryIssues, excludedExpiredRuns);
  const decision = evaluateHistoryCompaction({
    mode,
    now_ms: now.getTime(),
    repository_bytes: repositoryBytes,
    history_bytes: audit.history.exclusive_bytes,
    last_compaction_ms: lastCompaction,
    active_writers: activeWriters,
  });
  const report: Record<string, unknown> = {
    mode,
    eligible: decision.eligible,
    eligible_to_apply: decision.apply,
    applied: false,
    status: mode === "dry-run" ? "REHEARSAL" : "DEFERRED",
    history_due: audit.history.exclusive_bytes >= COMPACTION_HISTORY_TRIGGER_BYTES &&
      (lastCompaction === null || now.getTime() - lastCompaction >= COMPACTION_COOLDOWN_MS),
    reasons: decision.reasons,
    branch,
    head: audit.head,
    snapshot_bytes: audit.snapshot.bytes,
    history_bytes: audit.history.exclusive_bytes,
    history_commits: audit.history.commits,
    repository_bytes: repositoryBytes,
    last_compaction_at:
      lastCompaction === null ? null : new Date(lastCompaction).toISOString(),
    active_writers: activeWriters,
    writer_inventory_issues: writerInventoryIssues,
    excluded_expired_runs: excludedExpiredRuns,
  };
  // Never mutate any refs in rehearsal/off mode. Cleanup is independent of
  // compaction eligibility but still needs an explicit apply and a quiet window.
  if (mode !== "apply" || activeWriters !== 0) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const recoveryRefs = await listRefs(namespace, writeToken, "tags/aw-state-recovery-verified-");
  const cleanup = planTagCleanup(recoveryRefs, RECOVERY_REF_PREFIX, now.getTime(), RECOVERY_POINT_RETENTION_MS);
  if (!decision.eligible && cleanup.remove.length === 0) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const url = `https://x-access-token:${writeToken}@github.com/${namespace}.git`;
  try {
    run(["fetch", url, branch]);
  } catch {
    throw new CliError("Could not refresh the remote state branch.", 65);
  }
  const head = run(["rev-parse", "FETCH_HEAD"]).trim();
  // The audit, cooldown and replacement must describe the same snapshot.
  if (head !== audit.head) {
    report.deferred = "State changed since the audit; retry on the next check.";
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const lockRefs = await listRefs(namespace, writeToken, `tags/${STATE_MAINTENANCE_TAG_PREFIX}`);
  if (lockRefs.length > 0) {
    report.deferred = "A maintenance lock exists; do not automatically steal it, even when old.";
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  // A fixed ref creation is atomic; two maintenance runs cannot both acquire it.
  // Unknown create outcomes leave the lock in place for operator recovery.
  await createRef(namespace, writeToken, MAINTENANCE_LOCK_REF, head);
  let releaseLock = true;
  const pendingRef = `${PENDING_RECOVERY_REF_PREFIX}${now.getTime()}`;
  try {
    // Writers check the shared fixed lock just before publication. Inventory
    // after acquisition drains earlier/old-code writers; the final lease
    // remains the independent protection against an unexpected ref change.
    const lockedInventoryIssues: WriterInventoryIssue[] = [];
    const lockedExcludedExpiredRuns: number[] = [];
    const remaining = await activeStateWriters(namespace, actionsToken, lockedInventoryIssues, lockedExcludedExpiredRuns);
    report.locked_writer_inventory_issues = lockedInventoryIssues;
    report.locked_excluded_expired_runs = lockedExcludedExpiredRuns;
    if (remaining !== 0) {
      report.deferred = "State writers are active or could not be verified after acquiring the lock.";
      return;
    }
    if (decision.eligible) {
      const key = stateKey();
      report.snapshot_verification = verifyStateSnapshot(run, head, key, namespace);
      const replacement = createReplacementCommit(run, head, now.toISOString());
      await createRef(namespace, writeToken, pendingRef, head);
      report.recovery_ref = pendingRef;
      // The process may lose the network response after a successful push.
      // Never delete an unverified recovery point or blindly roll back a ref.
      releaseLock = false;
      try {
        run([
          "push",
          `--force-with-lease=refs/heads/${branch}:${head}`,
          url,
          `${replacement.commit}:refs/heads/${branch}`,
        ]);
      } catch {
        // A rejected lease is safe to defer only if the real remote still
        // descends from the old root. If the switch actually succeeded, verify
        // it below. Any other outcome retains both the lock and recovery ref.
        run(["fetch", url, branch]);
        const observed = run(["rev-parse", "FETCH_HEAD"]).trim();
        if (observed !== replacement.commit) {
          try {
            run(["merge-base", "--is-ancestor", head, observed]);
          } catch {
            throw new CliError("State switch outcome is unknown.", 65);
          }
          releaseLock = true;
          report.deferred = "Remote retained old history; retry later.";
          // This new pending reference is redundant: the exact old commit
          // remains reachable from the authoritative branch.
          await deleteTag(namespace, writeToken, pendingRef.slice("refs/tags/".length));
          return;
        }
      }
      run(["fetch", url, branch]);
      const remoteHead = run(["rev-parse", "FETCH_HEAD"]).trim();
      if (remoteHead !== replacement.commit ||
          run(["rev-parse", `${remoteHead}^{tree}`]).trim() !== replacement.tree) {
        throw new CliError("Replacement snapshot verification failed after the switch.", 65);
      }
      // Re-open every encrypted shard and badge from the freshly fetched ref.
      report.post_switch_verification = verifyStateSnapshot(run, remoteHead, key, namespace);
      const verifiedRef = `${RECOVERY_REF_PREFIX}${now.getTime()}`;
      await createRef(namespace, writeToken, verifiedRef, head);
      report.switched = { from: head, to: remoteHead, tree: replacement.tree, recovery_ref: verifiedRef };
      report.applied = true;
      releaseLock = true;
      await deleteTag(namespace, writeToken, pendingRef.slice("refs/tags/".length));
    }
    // Only recovery points produced by a successfully verified switch expire.
    // Pending/legacy/unrecognized recovery tags require operator review.
    for (const ref of cleanup.remove) {
      await deleteTag(namespace, writeToken, ref.slice("refs/tags/".length));
    }
    report.recovery_cleanup = cleanup.remove;
    report.status = "PASS";
  } catch {
    // Do not print command errors, which may contain a credential-bearing URL.
    report.status = "FAIL";
    report.error = "State maintenance failed; verify the remote branch and recovery point before retrying.";
    report.lock_retained = !releaseLock;
    throw new CliError("State maintenance failed; inspect the recovery report.", 65);
  } finally {
    await finishMaintenance(namespace, writeToken, releaseLock, report);
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
