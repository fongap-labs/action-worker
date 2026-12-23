// Guarded automation for compacting aw-state Git history.
//
// The rewrite is only a branch switch to an orphan commit that carries the
// exact current tree. It is protected by a no-active-writers check, a
// maintenance lock tag, a recovery tag, and `git push --force-with-lease`:
// if any writer moves aw-state between the check and the switch, the push is
// rejected and nothing is lost. The default mode is a read-only rehearsal;
// `--apply` (or AW_STATE_COMPACTION_MODE=apply) is enabled once by the
// AW_STATE_HISTORY_COMPACTION repository variable.
import { isJsonRecord, githubEnvironment } from "./github-api.ts";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";
import {
  auditStateHistory,
  createGitRunner,
  REPOSITORY_WARNING_BYTES,
  type GitRunner,
  type StateHistoryAudit,
} from "./state-history-audit.ts";
import {
  deriveStateLedgerKeyFromStatusKeyring,
  openStateLedger,
  parseStateLedgerKey,
  STATE_LEDGER_BRANCH,
} from "./state-ledger.ts";

export const COMPACTION_REPOSITORY_TRIGGER_BYTES = REPOSITORY_WARNING_BYTES;
export const COMPACTION_HISTORY_TRIGGER_BYTES = 64 * 1024 * 1024;
export const COMPACTION_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
export const RECOVERY_POINT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAINTENANCE_LOCK_TTL_MS = 60 * 60 * 1000;
export const RECOVERY_REF_PREFIX = "refs/tags/aw-state-recovery-";
export const LOCK_REF_PREFIX = "refs/tags/aw-state-maintenance-";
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
  repository_trigger_bytes?: number;
  history_trigger_bytes?: number;
  cooldown_ms?: number;
};

export type CompactionDecision = {
  eligible: boolean;
  apply: boolean;
  reasons: string[];
};

export function evaluateHistoryCompaction(input: CompactionInputs): CompactionDecision {
  const repositoryTrigger = input.repository_trigger_bytes ?? COMPACTION_REPOSITORY_TRIGGER_BYTES;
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
  if (input.repository_bytes < repositoryTrigger) {
    reasons.push(
      `repository ${input.repository_bytes} bytes is below the ${repositoryTrigger} byte trigger`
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
  return response
    .map((entry) => (isJsonRecord(entry) && typeof entry.ref === "string" ? entry.ref : ""))
    .filter(Boolean);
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

async function activeStateWriters(namespace: string, token: string | null): Promise<number | null> {
  if (!token) return null;
  let active = 0;
  for (const workflow of ["intake.yml", "handle-pr-dispatch.yml"]) {
    const response = await githubApi(
      "GET",
      `repos/${namespace}/actions/workflows/${workflow}/runs?status=in_progress&per_page=1`,
      token
    );
    if (!isJsonRecord(response) || typeof response.total_count !== "number") return null;
    active += response.total_count;
  }
  return active;
}

function stateKey(): Buffer {
  const raw = process.env.AW_STATE_LEDGER_KEY ?? "";
  if (raw) return parseStateLedgerKey(raw);
  return deriveStateLedgerKeyFromStatusKeyring(process.env.AW_STATUS_KEYRING ?? "");
}

async function main(): Promise<void> {
  const namespace = process.env.AW_STATE_NAMESPACE || process.env.GITHUB_REPOSITORY || "";
  if (!REPOSITORY.test(namespace)) {
    throw new CliError("AW_STATE_NAMESPACE must be owner/repository.", 64);
  }
  const branch = process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH;
  const mainBranch = process.env.AW_STATE_MAIN_BRANCH || "main";
  if (branch === mainBranch) {
    throw new CliError("History compaction must never target the main branch.", 64);
  }
  const auditRef = process.env.AW_STATE_AUDIT_REF || branch;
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
  const activeWriters = await activeStateWriters(namespace, actionsToken);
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
    apply: decision.apply,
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
  };
  if (!decision.apply) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const url = `https://x-access-token:${writeToken}@github.com/${namespace}.git`;
  // Refresh the branch tip so the lease compares against the real remote HEAD.
  run(["fetch", url, branch]);
  const head = run(["rev-parse", "FETCH_HEAD"]).trim();
  report.head = head;
  const key = stateKey();
  report.snapshot_verification = verifyStateSnapshot(run, head, key, namespace);
  const lockRefs = await listRefs(namespace, writeToken, "tags/aw-state-maintenance-");
  const lock = planMaintenanceLock(lockRefs, now.getTime());
  for (const stale of lock.stale) {
    await deleteTag(namespace, writeToken, stale.slice("refs/tags/".length));
  }
  if (lock.state === "held") {
    report.skipped = `maintenance lock ${lock.active} is still active`;
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const lockRef = `${LOCK_REF_PREFIX}${now.getTime()}`;
  const recoveryRef = `${RECOVERY_REF_PREFIX}${now.getTime()}`;
  await createRef(namespace, writeToken, lockRef, head);
  let recoveryCreated = false;
  try {
    await createRef(namespace, writeToken, recoveryRef, head);
    recoveryCreated = true;
    const replacement = createReplacementCommit(run, head, now.toISOString());
    try {
      run([
        "push",
        `--force-with-lease=refs/heads/${branch}:${head}`,
        url,
        `${replacement.commit}:refs/heads/${branch}`,
      ]);
    } catch (error) {
      // A concurrent writer moved the branch: the lease rejected the switch
      // and no state was lost. Report and retry on the next schedule.
      report.deferred = error instanceof Error ? error.message : String(error);
      await deleteTag(namespace, writeToken, recoveryRef.slice("refs/tags/".length));
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const remoteRef: unknown = await githubApi(
      "GET",
      `repos/${namespace}/git/ref/heads/${branch}`,
      writeToken
    );
    const remoteSha =
      isJsonRecord(remoteRef) && isJsonRecord(remoteRef.object) ? remoteRef.object.sha : "";
    if (remoteSha !== replacement.commit) {
      throw new CliError("aw-state did not switch to the replacement commit.", 65);
    }
    const remoteCommit: unknown = await githubApi(
      "GET",
      `repos/${namespace}/git/commits/${replacement.commit}`,
      writeToken
    );
    if (!isJsonRecord(remoteCommit) || !isJsonRecord(remoteCommit.tree) || remoteCommit.tree.sha !== replacement.tree) {
      throw new CliError("Replacement commit verification failed after the switch.", 65);
    }
    report.switched = {
      from: head,
      to: replacement.commit,
      tree: replacement.tree,
      recovery_ref: recoveryRef,
    };
    const recoveryRefs = await listRefs(namespace, writeToken, "tags/aw-state-recovery-");
    const cleanup = planTagCleanup(
      recoveryRefs,
      RECOVERY_REF_PREFIX,
      now.getTime(),
      RECOVERY_POINT_RETENTION_MS,
      [recoveryRef]
    );
    for (const ref of cleanup.remove) {
      await deleteTag(namespace, writeToken, ref.slice("refs/tags/".length));
    }
    report.recovery_cleanup = cleanup.remove;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.recovery_ref = recoveryCreated ? recoveryRef : null;
    console.log(JSON.stringify(report, null, 2));
    throw error;
  } finally {
    await deleteTag(namespace, writeToken, lockRef.slice("refs/tags/".length));
  }
  console.log(JSON.stringify(report, null, 2));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
