import { createHash, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  GithubReader,
  getJsonString,
  githubEnvironment,
  isGithubMissing,
  isJsonRecord,
} from "./github-api.ts";
import { CliError, runCommand } from "./runtime-command.ts";
import { maintenanceLockEndpoint, stateMaintenanceIsFree } from "./state-maintenance-contract.ts";
import { parseStatusSigningKeys } from "./status-signing-keys.ts";
import { openBytes, sealBytes, type SealKind } from "./task-state.ts";

/**
 * Durable control-plane state for task identities, leases, API budgets and
 * recovery markers. The control repository holds one encrypted document per
 * shard on a dedicated orphan branch; GitHub's file SHA provides the
 * compare-and-swap token, so no external database or server is required.
 */

export const STATE_LEDGER_SCHEMA_VERSION = "4";
const supportedStateLedgerSchemaVersions = ["1", "2", "3", "4"] as const;
export const STATE_LEDGER_BRANCH = "aw-state";
export const STATE_LEDGER_PATH_PREFIX = "state/v1";
export const STATE_LEDGER_MAX_PLAINTEXT_BYTES = 512 * 1024;
export const STATE_LEDGER_COMPRESSION_THRESHOLD_BYTES = 1024;
export const STATE_LEDGER_COMPRESSION_MIN_SAVING_RATIO = 0.9;
export const STATE_LEDGER_WARNING_RATIO = 0.8;
export const STATE_LEDGER_SNAPSHOT_WARNING_BYTES = 5 * 1024 * 1024;
export const STATE_LEDGER_REPOSITORY_WARNING_BYTES = 300 * 1024 * 1024;
export const STATE_LEDGER_REPOSITORY_GOVERNANCE_BYTES = 500 * 1024 * 1024;
export const STATE_LEDGER_MAX_RETRIES = 4;
export const API_BUDGET_RESERVE_RATIO = 0.25;
export const MAX_TASK_ATTEMPTS = 5;

// Retention is counted from the last real state change, never from first sight.
// Terminal task summaries stay longer than their full records so an old event
// replay cannot execute external work twice after the record was reclaimed.
export const TERMINAL_TASK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const FAILED_TASK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const TERMINAL_SUMMARY_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const TERMINAL_SUMMARY_MAX = 1000;
export const RECOVERY_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const RECOVERY_LOG_MAX = 200;
export const DSH_CANDIDATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DSH_OBSERVED_TAG_MAX = 300;
export const IDLE_BUDGET_RETENTION_WINDOWS = 2;

const sealKind: SealKind = "state-ledger";
const sealKindV4: SealKind = "state-ledger-v4";
const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHARD = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export const taskStates = [
  "Pending",
  "Running",
  "Passed",
  "Retryable",
  "Failed",
  "Queued",
  "Merged",
  "Superseded",
] as const;
export type TaskState = (typeof taskStates)[number];

export const failureClasses = ["code", "infrastructure", "merge"] as const;
export type FailureClass = (typeof failureClasses)[number];

export type TaskIdentity = {
  repository_id: number;
  target_ref: string;
  pr_number: number | null;
  merge_group_id: string | null;
  head_sha: string;
  effective_merge_sha: string;
  workflow_version: string;
  policy_digest: string;
  execution_scope: string;
};

export type TaskRecord = {
  task_id: string;
  identity: TaskIdentity;
  state: TaskState;
  attempts: number;
  failure_class: FailureClass | null;
  last_error: string | null;
  resume_at: string | null;
  updated_at: string;
};

export type StateLease = {
  key: string;
  owner: string;
  lease_id: string;
  acquired_at: string;
  expires_at: string;
};

export const apiPriorities = ["P0", "P1", "P2", "P3", "P4"] as const;
export type ApiPriority = (typeof apiPriorities)[number];

export type ApiBudgetPool = {
  pool_id: string;
  limit: number;
  window_seconds: number;
  window_resets_at: string;
  used: number;
  requests: Record<ApiPriority, number>;
  paused_until: string | null;
  paused_reason: string | null;
};

export type DedupeEntry = {
  task_id: string;
  expires_at: string;
};

export type RecoveryEntry = {
  task_id: string;
  at: string;
  event: string;
};

export const terminalTaskStates = ["Merged", "Superseded", "Failed"] as const;
export type TerminalTaskState = (typeof terminalTaskStates)[number];

/**
 * Minimal terminal summary left behind after a full task record is reclaimed.
 * It keeps the task id (the dedupe identity), the terminal verdict and a short
 * diagnostic so a replay is answered without repeating external work.
 */
export type TerminalTaskSummary = {
  task_id: string;
  state: TerminalTaskState;
  at: string;
  reason: string | null;
};

export const dshCandidateStatuses = [
  "DISCOVERED",
  "REVIEW_REQUIRED",
  "PR_OPEN",
  "VALIDATING",
  "VALIDATED",
  "REJECTED",
  "MERGED",
  "SUPERSEDED",
] as const;
export type DshCandidateStatus = (typeof dshCandidateStatuses)[number];

export type DshPromotionReceipt = {
  base_sha: string;
  head_sha: string;
  head_tree: string;
  base_lock_digest: string;
  candidate_lock_digest: string;
  policy_digest: string;
  run_ids: [number, number, number];
};

export type DshCandidateRecord = {
  candidate_key: string;
  target_repository: string;
  target_branch: string;
  upstream_repository: string;
  version: string;
  tag: string;
  commit_sha: string;
  status: DshCandidateStatus;
  first_seen_at: string;
  updated_at: string;
  pr_number: number | null;
  reason: string | null;
  rejected_at: string | null;
  promotion_receipt?: DshPromotionReceipt;
};

export type DshTagObservationRecord = {
  tag_key: string;
  target_repository: string;
  target_branch: string;
  upstream_repository: string;
  tag: string;
  original_commit_sha: string;
  current_commit_sha: string;
  first_seen_at: string;
  moved_at: string | null;
  moved_to_sha: string | null;
};

export type DshUpstreamLedgerState = {
  candidates: Record<string, DshCandidateRecord>;
  observed_tags: Record<string, DshTagObservationRecord>;
};

export type StateLedgerDocument = {
  schema_version: typeof STATE_LEDGER_SCHEMA_VERSION;
  shard: string;
  revision: number;
  updated_at: string;
  tasks: Record<string, TaskRecord>;
  terminal: Record<string, TerminalTaskSummary>;
  leases: Record<string, StateLease>;
  budgets: Record<string, ApiBudgetPool>;
  dedupe: Record<string, DedupeEntry>;
  recovery: RecoveryEntry[];
  dsh_upstream: DshUpstreamLedgerState;
};

export class StateLedgerConflictError extends Error {
  readonly code = "STATE_LEDGER_CONFLICT";

  constructor() {
    super("State ledger changed concurrently; reload the current revision before retrying.");
    this.name = "StateLedgerConflictError";
  }
}

export class StateLeaseError extends Error {
  readonly code = "STATE_LEASE_CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "StateLeaseError";
  }
}

export class StateTransitionError extends Error {
  readonly code = "STATE_TRANSITION";

  constructor(message: string) {
    super(message);
    this.name = "StateTransitionError";
  }
}

export class StateBudgetExhaustedError extends Error {
  readonly code = "STATE_BUDGET";

  constructor(message: string) {
    super(message);
    this.name = "StateBudgetExhaustedError";
  }
}

export function isIsoTime(value: unknown): value is string {
  return typeof value === "string" && ISO_TIME.test(value) && Number.isFinite(Date.parse(value));
}

function requireIsoTime(value: unknown, label: string): string {
  if (!isIsoTime(value)) {
    throw new CliError(`State ledger ${label} timestamp is invalid.`, 65);
  }
  return value;
}

function requireText(value: unknown, label: string, max = 512): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0")) {
    throw new CliError(`State ledger ${label} is invalid.`, 65);
  }
  return value;
}

/** Parse a dedicated 32-byte base64 state ledger key. */
export function parseStateLedgerKey(raw: string): Buffer {
  const key = Buffer.from(raw.trim(), "base64");
  if (key.length !== 32) {
    throw new CliError("State ledger key must be 32 bytes encoded as base64.", 64);
  }
  return key;
}

/**
 * Derive the state ledger key from the existing status signing keyring so no
 * additional repository Secret is required. The lowest key id is stable across
 * active-key rotation, so existing state remains readable after rotation.
 */
export function deriveStateLedgerKeyFromStatusKeyring(raw: string): Buffer {
  const parsed = parseStatusSigningKeys(raw);
  if (!parsed) {
    throw new CliError("AW_STATUS_KEYRING is required to derive the state ledger key.", 77);
  }
  const stableId = Object.keys(parsed.keys).sort()[0];
  const encoded = stableId === undefined ? undefined : parsed.keys[stableId];
  if (!encoded) {
    throw new CliError("AW_STATUS_KEYRING has no usable key for the state ledger.", 77);
  }
  const source = Buffer.from(encoded, "base64url");
  if (source.length !== 32) {
    throw new CliError("AW_STATUS_KEYRING key material is invalid.", 65);
  }
  return createHash("sha256")
    .update("fongap-labs-state-ledger:v1\0", "utf8")
    .update(source)
    .digest();
}

export function stateShardForRepository(repositoryId: number): string {
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    throw new CliError("State ledger repository identity is invalid.", 65);
  }
  return `repo-${createHash("sha256").update(`repository:${repositoryId}`, "utf8").digest("hex").slice(0, 32)}`;
}

export function validateShard(shard: string): string {
  if (!SHARD.test(shard)) {
    throw new CliError("State ledger shard name is invalid.", 65);
  }
  return shard;
}

export function validateTaskIdentity(value: unknown): TaskIdentity {
  if (!isJsonRecord(value)) {
    throw new CliError("State ledger task identity is invalid.", 65);
  }
  const keys = Object.keys(value).sort().join(",");
  if (
    keys !==
    "effective_merge_sha,execution_scope,head_sha,merge_group_id,policy_digest,pr_number,repository_id,target_ref,workflow_version"
  ) {
    throw new CliError("State ledger task identity has an unsupported schema.", 65);
  }
  if (!Number.isSafeInteger(value.repository_id) || (value.repository_id as number) <= 0) {
    throw new CliError("State ledger repository identity is invalid.", 65);
  }
  const targetRef = requireText(value.target_ref, "target ref", 255);
  if (/[\r\n]/.test(targetRef)) {
    throw new CliError("State ledger target ref is invalid.", 65);
  }
  const prNumber = value.pr_number;
  const mergeGroupId = value.merge_group_id;
  if (prNumber !== null && (!Number.isSafeInteger(prNumber) || (prNumber as number) <= 0)) {
    throw new CliError("State ledger PR identity is invalid.", 65);
  }
  if (mergeGroupId !== null) requireText(mergeGroupId, "merge group identity", 128);
  if (prNumber === null && mergeGroupId === null) {
    throw new CliError("State ledger task identity requires a PR or merge group.", 65);
  }
  const headSha = value.head_sha;
  const mergeSha = value.effective_merge_sha;
  if (typeof headSha !== "string" || !SHA.test(headSha)) {
    throw new CliError("State ledger head SHA is invalid.", 65);
  }
  if (typeof mergeSha !== "string" || !SHA.test(mergeSha)) {
    throw new CliError("State ledger effective merge SHA is invalid.", 65);
  }
  const identity: TaskIdentity = {
    repository_id: value.repository_id as number,
    target_ref: targetRef,
    pr_number: prNumber as number | null,
    merge_group_id: mergeGroupId as string | null,
    head_sha: headSha,
    effective_merge_sha: mergeSha,
    workflow_version: requireText(value.workflow_version, "workflow version", 128),
    policy_digest: requireText(value.policy_digest, "policy digest", 128),
    execution_scope: requireText(value.execution_scope, "execution scope", 256),
  };
  return identity;
}

/** Stable canonical form used as the single task dedupe identity. */
export function canonicalTaskIdentity(identity: TaskIdentity): string {
  const valid = validateTaskIdentity(identity);
  return JSON.stringify([
    valid.repository_id,
    valid.target_ref,
    valid.pr_number,
    valid.merge_group_id,
    valid.head_sha,
    valid.effective_merge_sha,
    valid.workflow_version,
    valid.policy_digest,
    valid.execution_scope,
  ]);
}

export function taskIdForIdentity(identity: TaskIdentity): string {
  return `task-${createHash("sha256").update(canonicalTaskIdentity(identity), "utf8").digest("hex")}`;
}

export function createTaskRecord(identity: TaskIdentity, now: string): TaskRecord {
  const valid = validateTaskIdentity(identity);
  requireIsoTime(now, "task");
  return {
    task_id: taskIdForIdentity(valid),
    identity: valid,
    state: "Pending",
    attempts: 0,
    failure_class: null,
    last_error: null,
    resume_at: null,
    updated_at: now,
  };
}

const transitions: Record<TaskState, readonly TaskState[]> = {
  Pending: ["Running", "Superseded"],
  Running: ["Passed", "Retryable", "Failed", "Superseded"],
  Passed: ["Queued"],
  Retryable: ["Pending"],
  Failed: ["Pending"],
  Queued: ["Merged", "Retryable"],
  Merged: [],
  Superseded: [],
};

export function validateTaskRecord(value: unknown): TaskRecord {
  if (!isJsonRecord(value)) throw new CliError("State ledger task record is invalid.", 65);
  const keys = Object.keys(value).sort().join(",");
  if (
    keys !==
    "attempts,failure_class,identity,last_error,resume_at,state,task_id,updated_at"
  ) {
    throw new CliError("State ledger task record has an unsupported schema.", 65);
  }
  const identity = validateTaskIdentity(value.identity);
  if (value.task_id !== taskIdForIdentity(identity)) {
    throw new CliError("State ledger task identity does not match its task id.", 65);
  }
  if (typeof value.state !== "string" || !taskStates.includes(value.state as TaskState)) {
    throw new CliError("State ledger task state is invalid.", 65);
  }
  if (
    typeof value.attempts !== "number" ||
    !Number.isSafeInteger(value.attempts) ||
    value.attempts < 0 ||
    value.attempts > MAX_TASK_ATTEMPTS
  ) {
    throw new CliError("State ledger task attempts are invalid.", 65);
  }
  const failureClass = value.failure_class;
  if (
    failureClass !== null &&
    (typeof failureClass !== "string" || !failureClasses.includes(failureClass as FailureClass))
  ) {
    throw new CliError("State ledger failure class is invalid.", 65);
  }
  if (failureClass !== null && !["Failed", "Retryable"].includes(value.state as string)) {
    throw new CliError("State ledger failure class only belongs to failed or retryable tasks.", 65);
  }
  if (value.last_error !== null) requireText(value.last_error, "task error", 512);
  if (value.resume_at !== null) requireIsoTime(value.resume_at, "task resume");
  requireIsoTime(value.updated_at, "task");
  return {
    task_id: value.task_id,
    identity,
    state: value.state as TaskState,
    attempts: value.attempts,
    failure_class: failureClass as FailureClass | null,
    last_error: (value.last_error as string | null) ?? null,
    resume_at: (value.resume_at as string | null) ?? null,
    updated_at: value.updated_at as string,
  };
}

export type TaskTransitionOptions = {
  now: string;
  failureClass?: FailureClass;
  lastError?: string | null;
  resumeAt?: string | null;
  validInputChanged?: boolean;
};

/**
 * Applies the single task state machine. Deterministic failures may only
 * return to Pending after the effective input actually changed; retryable
 * infrastructure or merge failures return to Pending without that proof.
 */
export function transitionTaskRecord(
  record: TaskRecord,
  next: TaskState,
  options: TaskTransitionOptions
): TaskRecord {
  const current = validateTaskRecord(record);
  requireIsoTime(options.now, "task transition");
  const allowed = transitions[current.state];
  if (!allowed.includes(next)) {
    throw new StateTransitionError(`Task ${current.task_id} cannot transition ${current.state} -> ${next}.`);
  }
  if (current.state === "Failed" && options.validInputChanged !== true) {
    throw new StateTransitionError(
      `Task ${current.task_id} failed deterministically; a changed effective input is required.`
    );
  }
  const isFailureState = next === "Failed" || next === "Retryable";
  let failureClass: FailureClass | null = null;
  if (isFailureState) {
    const candidate = options.failureClass ?? current.failure_class;
    if (
      candidate === null ||
      candidate === undefined ||
      !failureClasses.includes(candidate)
    ) {
      throw new StateTransitionError(`Task ${current.task_id} requires a failure classification.`);
    }
    failureClass = candidate;
  }
  const attempts = current.state === "Pending" && next === "Running"
    ? current.attempts + 1
    : current.attempts;
  if (attempts > MAX_TASK_ATTEMPTS) {
    throw new StateTransitionError(`Task ${current.task_id} exceeded its bounded retry attempts.`);
  }
  return validateTaskRecord({
    ...current,
    state: next,
    attempts,
    failure_class: failureClass,
    last_error: isFailureState ? (options.lastError ?? null) : null,
    resume_at: next === "Retryable" || next === "Pending" ? (options.resumeAt ?? null) : null,
    updated_at: options.now,
  });
}

export function validateStateLease(value: unknown): StateLease {
  if (!isJsonRecord(value)) throw new CliError("State ledger lease is invalid.", 65);
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "acquired_at,expires_at,key,lease_id,owner") {
    throw new CliError("State ledger lease has an unsupported schema.", 65);
  }
  const acquiredAt = requireIsoTime(value.acquired_at, "lease");
  const expiresAt = requireIsoTime(value.expires_at, "lease expiry");
  if (Date.parse(expiresAt) <= Date.parse(acquiredAt)) {
    throw new CliError("State ledger lease expiry must follow its acquisition.", 65);
  }
  return {
    key: requireText(value.key, "lease key", 256),
    owner: requireText(value.owner, "lease owner", 256),
    lease_id: requireText(value.lease_id, "lease id", 128),
    acquired_at: acquiredAt,
    expires_at: expiresAt,
  };
}

export function leaseIsActive(lease: StateLease, nowMs: number): boolean {
  return Date.parse(lease.expires_at) > nowMs;
}

export function acquireLease(
  existing: StateLease | null,
  key: string,
  owner: string,
  ttlMs: number,
  nowMs: number,
  newLeaseId: () => string = () => randomBytes(16).toString("hex")
): StateLease {
  requireText(key, "lease key", 256);
  requireText(owner, "lease owner", 256);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new CliError("State ledger lease duration is invalid.", 65);
  }
  if (!Number.isFinite(nowMs)) throw new CliError("State ledger lease time is invalid.", 65);
  if (existing) {
    validateStateLease(existing);
    if (existing.key !== key) throw new CliError("State ledger lease key does not match.", 65);
    if (leaseIsActive(existing, nowMs)) {
      if (existing.owner !== owner) {
        throw new StateLeaseError(`Lease for ${key} is held by another owner until ${existing.expires_at}.`);
      }
      return existing;
    }
  }
  const leaseId = requireText(newLeaseId(), "lease id", 128);
  return validateStateLease({
    key,
    owner,
    lease_id: leaseId,
    acquired_at: new Date(nowMs).toISOString(),
    expires_at: new Date(nowMs + ttlMs).toISOString(),
  });
}

export function renewLease(
  lease: StateLease,
  leaseId: string,
  owner: string,
  ttlMs: number,
  nowMs: number
): StateLease {
  const current = validateStateLease(lease);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isFinite(nowMs)) {
    throw new CliError("State ledger lease renewal is invalid.", 65);
  }
  if (current.lease_id !== leaseId || current.owner !== owner) {
    throw new StateLeaseError(`Lease for ${current.key} is not owned by the caller.`);
  }
  if (!leaseIsActive(current, nowMs)) {
    throw new StateLeaseError(`Lease for ${current.key} has expired.`);
  }
  return validateStateLease({
    ...current,
    expires_at: new Date(nowMs + ttlMs).toISOString(),
  });
}

export function releaseLease(lease: StateLease, leaseId: string, owner: string): null {
  const current = validateStateLease(lease);
  if (current.lease_id !== leaseId || current.owner !== owner) {
    throw new StateLeaseError(`Lease for ${current.key} is not owned by the caller.`);
  }
  return null;
}

export function validateApiBudgetPool(value: unknown): ApiBudgetPool {
  if (!isJsonRecord(value)) throw new CliError("State ledger budget pool is invalid.", 65);
  const keys = Object.keys(value).sort().join(",");
  if (
    keys !==
    "limit,paused_reason,paused_until,pool_id,requests,used,window_resets_at,window_seconds"
  ) {
    throw new CliError("State ledger budget pool has an unsupported schema.", 65);
  }
  const poolId = requireText(value.pool_id, "budget pool id", 128);
  if (!Number.isSafeInteger(value.limit) || (value.limit as number) <= 0) {
    throw new CliError("State ledger budget limit is invalid.", 65);
  }
  if (!Number.isSafeInteger(value.window_seconds) || (value.window_seconds as number) <= 0) {
    throw new CliError("State ledger budget window is invalid.", 65);
  }
  if (
    typeof value.used !== "number" ||
    !Number.isSafeInteger(value.used) ||
    value.used < 0 ||
    value.used > (value.limit as number)
  ) {
    throw new CliError("State ledger budget usage is invalid.", 65);
  }
  if (!isJsonRecord(value.requests)) {
    throw new CliError("State ledger budget priority counts are invalid.", 65);
  }
  if (Object.keys(value.requests).sort().join(",") !== [...apiPriorities].sort().join(",")) {
    throw new CliError("State ledger budget priority counts have an unsupported schema.", 65);
  }
  const requests = {} as Record<ApiPriority, number>;
  let total = 0;
  for (const priority of apiPriorities) {
    const count = value.requests[priority];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new CliError("State ledger budget priority count is invalid.", 65);
    }
    requests[priority] = count;
    total += count;
  }
  if (total !== value.used) {
    throw new CliError("State ledger budget priority counts do not match total usage.", 65);
  }
  const pausedUntil = value.paused_until === null ? null : requireIsoTime(value.paused_until, "budget pause");
  const pausedReason = value.paused_reason === null ? null : requireText(value.paused_reason, "budget pause reason", 256);
  if ((pausedUntil === null) !== (pausedReason === null)) {
    throw new CliError("State ledger budget pause fields are inconsistent.", 65);
  }
  return {
    pool_id: poolId,
    limit: value.limit as number,
    window_seconds: value.window_seconds as number,
    window_resets_at: requireIsoTime(value.window_resets_at, "budget reset"),
    used: value.used,
    requests,
    paused_until: pausedUntil,
    paused_reason: pausedReason,
  };
}

export function apiBudgetReserve(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new CliError("State ledger budget limit is invalid.", 65);
  }
  return Math.ceil(limit * API_BUDGET_RESERVE_RATIO);
}

/** Normalizes a pool into its current window without mutating the input. */
export function normalizeApiBudgetPool(pool: ApiBudgetPool, nowMs: number): ApiBudgetPool {
  const current = validateApiBudgetPool(pool);
  let resetsAt = Date.parse(current.window_resets_at);
  let next = { ...current, requests: { ...current.requests } };
  if (nowMs >= resetsAt) {
    const windowMs = current.window_seconds * 1000;
    const windows = Math.floor((nowMs - resetsAt) / windowMs) + 1;
    resetsAt += windows * windowMs;
    next = {
      ...next,
      window_resets_at: new Date(resetsAt).toISOString(),
      used: 0,
      requests: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
    };
  }
  if (next.paused_until !== null && Date.parse(next.paused_until) <= nowMs) {
    next = { ...next, paused_until: null, paused_reason: null };
  }
  return validateApiBudgetPool(next);
}

export function budgetAllows(pool: ApiBudgetPool, priority: ApiPriority, nowMs: number): boolean {
  const current = normalizeApiBudgetPool(pool, nowMs);
  if (current.paused_until !== null) return false;
  const remaining = current.limit - current.used;
  const critical = priority === "P0" || priority === "P1";
  return critical ? remaining > 0 : remaining > apiBudgetReserve(current.limit);
}

const DSH_CANDIDATE_KEY = /^dsh-[0-9a-f]{64}$/;
const DIGEST_KEY = /^[0-9a-f]{64}$/;
const DSH_CANDIDATE_STATUS = new Set<string>(dshCandidateStatuses);

function emptyDshUpstreamLedgerState(): DshUpstreamLedgerState {
  return { candidates: {}, observed_tags: {} };
}

export function validateDshPromotionReceipt(value: unknown): DshPromotionReceipt {
  if (!isJsonRecord(value) ||
      Object.keys(value).sort().join(",") !== "base_lock_digest,base_sha,candidate_lock_digest,head_sha,head_tree,policy_digest,run_ids" ||
      typeof value.base_sha !== "string" || !SHA.test(value.base_sha) ||
      typeof value.head_sha !== "string" || !SHA.test(value.head_sha) ||
      typeof value.head_tree !== "string" || !SHA.test(value.head_tree) ||
      value.base_sha === value.head_sha ||
      ![value.base_lock_digest, value.candidate_lock_digest, value.policy_digest].every(
        (digest) => typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest)) ||
      !Array.isArray(value.run_ids) || value.run_ids.length !== 3 ||
      new Set(value.run_ids).size !== 3 ||
      !value.run_ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    throw new CliError("State ledger DSH promotion receipt is invalid.", 65);
  }
  return value as DshPromotionReceipt;
}

function validateDshCandidateRecord(value: unknown): DshCandidateRecord {
  if (
    !isJsonRecord(value) ||
    Object.keys(value).filter(key => key !== "promotion_receipt").sort().join(",") !==
      "candidate_key,commit_sha,first_seen_at,pr_number,reason,rejected_at,status,tag,target_branch,target_repository,updated_at,upstream_repository,version" ||
    typeof value.candidate_key !== "string" ||
    !DSH_CANDIDATE_KEY.test(value.candidate_key) ||
    typeof value.target_repository !== "string" ||
    !REPOSITORY.test(value.target_repository) ||
    typeof value.target_branch !== "string" ||
    !/^[A-Za-z0-9._/-]{1,255}$/.test(value.target_branch) ||
    typeof value.upstream_repository !== "string" ||
    !REPOSITORY.test(value.upstream_repository) ||
    typeof value.version !== "string" ||
    value.version.length < 1 ||
    value.version.length > 128 ||
    /[\r\n\0]/.test(value.version) ||
    typeof value.tag !== "string" ||
    value.tag.length < 1 ||
    value.tag.length > 255 ||
    /[\r\n\0]/.test(value.tag) ||
    typeof value.commit_sha !== "string" ||
    !SHA.test(value.commit_sha) ||
    typeof value.status !== "string" ||
    !DSH_CANDIDATE_STATUS.has(value.status) ||
    !isIsoTime(value.first_seen_at) ||
    !isIsoTime(value.updated_at)
  ) {
    throw new CliError("State ledger DSH candidate record is invalid.", 65);
  }
  if (
    value.pr_number !== null &&
    (typeof value.pr_number !== "number" ||
      !Number.isSafeInteger(value.pr_number) ||
      value.pr_number < 1)
  ) {
    throw new CliError("State ledger DSH candidate PR number is invalid.", 65);
  }
  const reason = value.reason === null ? null : requireText(value.reason, "DSH candidate reason", 512);
  const rejectedAt =
    value.rejected_at === null ? null : requireIsoTime(value.rejected_at, "DSH candidate rejection");
  if (
    (value.status === "REJECTED" && (reason === null || rejectedAt === null)) ||
    (value.status !== "REJECTED" && rejectedAt !== null) ||
    (["PR_OPEN", "VALIDATING", "VALIDATED", "MERGED"].includes(value.status) && value.pr_number === null)
  ) {
    throw new CliError("State ledger DSH candidate lifecycle state is inconsistent.", 65);
  }
  return {
    candidate_key: value.candidate_key,
    target_repository: value.target_repository,
    target_branch: value.target_branch,
    upstream_repository: value.upstream_repository,
    version: value.version,
    tag: value.tag,
    commit_sha: value.commit_sha,
    status: value.status as DshCandidateStatus,
    first_seen_at: value.first_seen_at,
    updated_at: value.updated_at,
    pr_number: value.pr_number as number | null,
    reason,
    rejected_at: rejectedAt,
    ...(value.promotion_receipt === undefined ? {} : { promotion_receipt: validateDshPromotionReceipt(value.promotion_receipt) }),
  };
}

function validateDshTagObservationRecord(value: unknown): DshTagObservationRecord {
  if (
    !isJsonRecord(value) ||
    Object.keys(value).sort().join(",") !==
      "current_commit_sha,first_seen_at,moved_at,moved_to_sha,original_commit_sha,tag,tag_key,target_branch,target_repository,upstream_repository" ||
    typeof value.tag_key !== "string" ||
    !DIGEST_KEY.test(value.tag_key) ||
    typeof value.target_repository !== "string" ||
    !REPOSITORY.test(value.target_repository) ||
    typeof value.target_branch !== "string" ||
    !/^[A-Za-z0-9._/-]{1,255}$/.test(value.target_branch) ||
    typeof value.upstream_repository !== "string" ||
    !REPOSITORY.test(value.upstream_repository) ||
    typeof value.tag !== "string" ||
    value.tag.length < 1 ||
    value.tag.length > 255 ||
    /[\r\n\0]/.test(value.tag) ||
    typeof value.original_commit_sha !== "string" ||
    !SHA.test(value.original_commit_sha) ||
    typeof value.current_commit_sha !== "string" ||
    !SHA.test(value.current_commit_sha) ||
    !isIsoTime(value.first_seen_at)
  ) {
    throw new CliError("State ledger DSH tag observation is invalid.", 65);
  }
  const movedAt = value.moved_at === null ? null : requireIsoTime(value.moved_at, "DSH tag movement");
  const movedToSha = value.moved_to_sha === null ? null : value.moved_to_sha;
  if (
    (movedAt === null && movedToSha !== null) ||
    (movedAt !== null && (typeof movedToSha !== "string" || !SHA.test(movedToSha)))
  ) {
    throw new CliError("State ledger DSH tag movement identity is invalid.", 65);
  }
  return {
    tag_key: value.tag_key,
    target_repository: value.target_repository,
    target_branch: value.target_branch,
    upstream_repository: value.upstream_repository,
    tag: value.tag,
    original_commit_sha: value.original_commit_sha,
    current_commit_sha: value.current_commit_sha,
    first_seen_at: value.first_seen_at,
    moved_at: movedAt,
    moved_to_sha: movedToSha as string | null,
  };
}

export function validateDshUpstreamLedgerState(value: unknown): DshUpstreamLedgerState {
  if (
    !isJsonRecord(value) ||
    Object.keys(value).sort().join(",") !== "candidates,observed_tags" ||
    !isJsonRecord(value.candidates) ||
    !isJsonRecord(value.observed_tags) ||
    Object.keys(value.candidates).length > 1000 ||
    Object.keys(value.observed_tags).length > 1000
  ) {
    throw new CliError("State ledger DSH upstream section is invalid.", 65);
  }
  const candidates: Record<string, DshCandidateRecord> = {};
  for (const [key, raw] of Object.entries(value.candidates)) {
    const record = validateDshCandidateRecord(raw);
    if (key !== record.candidate_key) {
      throw new CliError("State ledger DSH candidate map key does not match its record.", 65);
    }
    candidates[key] = record;
  }
  const observedTags: Record<string, DshTagObservationRecord> = {};
  for (const [key, raw] of Object.entries(value.observed_tags)) {
    const record = validateDshTagObservationRecord(raw);
    if (key !== record.tag_key) {
      throw new CliError("State ledger DSH tag map key does not match its record.", 65);
    }
    observedTags[key] = record;
  }
  return { candidates, observed_tags: observedTags };
}

export function createEmptyLedger(shard: string, now: string): StateLedgerDocument {
  validateShard(shard);
  requireIsoTime(now, "ledger");
  return {
    schema_version: STATE_LEDGER_SCHEMA_VERSION,
    shard,
    revision: 1,
    updated_at: now,
    tasks: {},
    terminal: {},
    leases: {},
    budgets: {},
    dedupe: {},
    recovery: [],
    dsh_upstream: emptyDshUpstreamLedgerState(),
  };
}

function validateTerminalSummary(value: unknown): TerminalTaskSummary {
  if (!isJsonRecord(value)) throw new CliError("State ledger terminal summary is invalid.", 65);
  if (Object.keys(value).sort().join(",") !== "at,reason,state,task_id") {
    throw new CliError("State ledger terminal summary has an unsupported schema.", 65);
  }
  const taskId = requireText(value.task_id, "terminal task id", 128);
  if (!/^task-[0-9a-f]{64}$/.test(taskId)) {
    throw new CliError("State ledger terminal task id is invalid.", 65);
  }
  if (
    typeof value.state !== "string" ||
    !terminalTaskStates.includes(value.state as TerminalTaskState)
  ) {
    throw new CliError("State ledger terminal state is invalid.", 65);
  }
  const reason =
    value.reason === null ? null : requireText(value.reason, "terminal reason", 256);
  return {
    task_id: taskId,
    state: value.state as TerminalTaskState,
    at: requireIsoTime(value.at, "terminal"),
    reason,
  };
}

export function validateStateLedgerDocument(
  value: unknown,
  expectedShard?: string
): StateLedgerDocument {
  if (!isJsonRecord(value)) throw new CliError("State ledger document is invalid.", 65);
  const keys = Object.keys(value).sort().join(",");
  const v1Keys = "budgets,dedupe,leases,recovery,revision,schema_version,shard,tasks,updated_at";
  const v2Keys = "budgets,dedupe,dsh_upstream,leases,recovery,revision,schema_version,shard,tasks,updated_at";
  const v3Keys = "budgets,dedupe,dsh_upstream,leases,recovery,revision,schema_version,shard,tasks,terminal,updated_at";
  const v4Keys = v3Keys;
  const schemaVersion = value.schema_version;
  if (
    typeof schemaVersion !== "string" ||
    !supportedStateLedgerSchemaVersions.includes(
      schemaVersion as (typeof supportedStateLedgerSchemaVersions)[number]
    ) ||
    (schemaVersion === "1" && keys !== v1Keys) ||
    (schemaVersion === "2" && keys !== v2Keys) ||
    (schemaVersion === "3" && keys !== v3Keys) ||
    (schemaVersion === "4" && keys !== v4Keys)
  ) {
    throw new CliError("State ledger document has an unsupported schema.", 65);
  }
  const shard = validateShard(requireText(value.shard, "shard", 64));
  if (expectedShard !== undefined && shard !== expectedShard) {
    throw new CliError("State ledger document belongs to a different shard.", 65);
  }
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1) {
    throw new CliError("State ledger document revision is invalid.", 65);
  }
  requireIsoTime(value.updated_at, "document");
  for (const section of ["tasks", "leases", "budgets", "dedupe"] as const) {
    if (!isJsonRecord(value[section])) {
      throw new CliError(`State ledger ${section} section is invalid.`, 65);
    }
  }
  if (!Array.isArray(value.recovery) || value.recovery.length > 1000) {
    throw new CliError("State ledger recovery log is invalid.", 65);
  }
  const dshUpstream =
    schemaVersion === "1"
      ? emptyDshUpstreamLedgerState()
      : validateDshUpstreamLedgerState(value.dsh_upstream);
  const terminal: Record<string, TerminalTaskSummary> = {};
  if (schemaVersion === "3" || schemaVersion === "4") {
    if (!isJsonRecord(value.terminal) || Object.keys(value.terminal).length > 10000) {
      throw new CliError("State ledger terminal summaries are invalid.", 65);
    }
    for (const [key, raw] of Object.entries(value.terminal)) {
      const summary = validateTerminalSummary(raw);
      if (key !== summary.task_id) {
        throw new CliError("State ledger terminal map key does not match its summary.", 65);
      }
      terminal[key] = summary;
    }
  }
  const tasks: Record<string, TaskRecord> = {};
  for (const [key, raw] of Object.entries(value.tasks as Record<string, unknown>)) {
    const record = validateTaskRecord(raw);
    if (key !== record.task_id) {
      throw new CliError("State ledger task map key does not match its record.", 65);
    }
    tasks[key] = record;
  }
  const leases: Record<string, StateLease> = {};
  for (const [key, raw] of Object.entries(value.leases as Record<string, unknown>)) {
    const lease = validateStateLease(raw);
    if (key !== lease.key) {
      throw new CliError("State ledger lease map key does not match its record.", 65);
    }
    leases[key] = lease;
  }
  const budgets: Record<string, ApiBudgetPool> = {};
  for (const [key, raw] of Object.entries(value.budgets as Record<string, unknown>)) {
    const pool = validateApiBudgetPool(raw);
    if (key !== pool.pool_id) {
      throw new CliError("State ledger budget map key does not match its pool.", 65);
    }
    budgets[key] = pool;
  }
  const dedupe: Record<string, DedupeEntry> = {};
  for (const [key, raw] of Object.entries(value.dedupe as Record<string, unknown>)) {
    requireText(key, "dedupe key", 256);
    if (!isJsonRecord(raw) || Object.keys(raw).sort().join(",") !== "expires_at,task_id") {
      throw new CliError("State ledger dedupe entry is invalid.", 65);
    }
    dedupe[key] = {
      task_id: requireText(raw.task_id, "dedupe task id", 128),
      expires_at: requireIsoTime(raw.expires_at, "dedupe expiry"),
    };
  }
  const recovery: RecoveryEntry[] = [];
  for (const item of value.recovery as unknown[]) {
    if (
      !isJsonRecord(item) ||
      Object.keys(item).sort().join(",") !== "at,event,task_id"
    ) {
      throw new CliError("State ledger recovery entry is invalid.", 65);
    }
    recovery.push({
      task_id: requireText(item.task_id, "recovery task id", 128),
      at: requireIsoTime(item.at, "recovery"),
      event: requireText(item.event, "recovery event", 128),
    });
  }
  return {
    schema_version: STATE_LEDGER_SCHEMA_VERSION,
    shard,
    revision: value.revision as number,
    updated_at: value.updated_at as string,
    tasks,
    terminal,
    leases,
    budgets,
    dedupe,
    recovery,
    dsh_upstream: dshUpstream,
  };
}

export function upsertTask(
  document: StateLedgerDocument,
  record: TaskRecord
): StateLedgerDocument {
  const current = validateStateLedgerDocument(document);
  const valid = validateTaskRecord(record);
  return validateStateLedgerDocument({
    ...current,
    tasks: { ...current.tasks, [valid.task_id]: valid },
  });
}

export function acquireDocumentLease(
  document: StateLedgerDocument,
  key: string,
  owner: string,
  ttlMs: number,
  nowMs: number,
  newLeaseId?: () => string
): { document: StateLedgerDocument; lease: StateLease } {
  const current = validateStateLedgerDocument(document);
  const lease = acquireLease(current.leases[key] ?? null, key, owner, ttlMs, nowMs, newLeaseId);
  return {
    document: validateStateLedgerDocument({
      ...current,
      leases: { ...current.leases, [key]: lease },
    }),
    lease,
  };
}

export function releaseDocumentLease(
  document: StateLedgerDocument,
  key: string,
  leaseId: string,
  owner: string
): StateLedgerDocument {
  const current = validateStateLedgerDocument(document);
  const existing = current.leases[key];
  if (!existing) throw new StateLeaseError(`Lease for ${key} does not exist.`);
  releaseLease(existing, leaseId, owner);
  const leases = { ...current.leases };
  delete leases[key];
  return validateStateLedgerDocument({ ...current, leases });
}

export function recordDedupe(
  document: StateLedgerDocument,
  requestId: string,
  taskId: string,
  expiresAt: string,
  nowMs: number
): StateLedgerDocument {
  const current = validateStateLedgerDocument(document);
  requireText(requestId, "dedupe key", 256);
  requireText(taskId, "dedupe task id", 128);
  const expiry = requireIsoTime(expiresAt, "dedupe expiry");
  if (Date.parse(expiry) <= nowMs) {
    throw new CliError("State ledger dedupe expiry must be in the future.", 65);
  }
  const dedupe: Record<string, DedupeEntry> = {};
  for (const [key, entry] of Object.entries(current.dedupe)) {
    if (Date.parse(entry.expires_at) > nowMs) dedupe[key] = entry;
  }
  dedupe[requestId] = { task_id: taskId, expires_at: expiry };
  return validateStateLedgerDocument({ ...current, dedupe });
}

export function lookupDedupe(
  document: StateLedgerDocument,
  requestId: string,
  nowMs: number
): DedupeEntry | null {
  const current = validateStateLedgerDocument(document);
  const entry = current.dedupe[requestId];
  if (!entry || Date.parse(entry.expires_at) <= nowMs) return null;
  return entry;
}

export function appendRecovery(
  document: StateLedgerDocument,
  taskId: string,
  event: string,
  at: string
): StateLedgerDocument {
  const current = validateStateLedgerDocument(document);
  requireText(taskId, "recovery task id", 128);
  requireText(event, "recovery event", 128);
  requireIsoTime(at, "recovery");
  return validateStateLedgerDocument({
    ...current,
    recovery: [...current.recovery, { task_id: taskId, at, event }].slice(-1000),
  });
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isJsonRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Semantic identity of a ledger document for write dedupe. The envelope
 * revision and timestamp change on every attempted write and carry no business
 * meaning; everything else, including task, lease and budget timestamps that
 * drive scheduling or recovery, stays significant.
 */
export function stateLedgerContentFingerprint(document: StateLedgerDocument): string {
  const valid = validateStateLedgerDocument(document);
  const { revision: _revision, updated_at: _updatedAt, ...content } = valid;
  return stableStringify(content);
}

export function stateLedgerDocumentsEquivalent(
  left: StateLedgerDocument,
  right: StateLedgerDocument
): boolean {
  return stateLedgerContentFingerprint(left) === stateLedgerContentFingerprint(right);
}

export type StateMaintenanceOptions = {
  now_ms: number;
  terminal_retention_ms?: number;
  failed_retention_ms?: number;
  summary_retention_ms?: number;
  recovery_retention_ms?: number;
  dsh_candidate_retention_ms?: number;
  max_summaries?: number;
  max_recovery_entries?: number;
  max_dsh_observed_tags?: number;
};

export type StateMaintenanceSummary = {
  document: StateLedgerDocument;
  archived_tasks: string[];
  pruned_leases: string[];
  pruned_dedupe: string[];
  pruned_recovery_entries: number;
  pruned_budgets: string[];
  pruned_summaries: number;
  pruned_dsh_candidates: number;
  pruned_dsh_tags: number;
  capacity: StateLedgerCapacity;
  changed: boolean;
};

function terminalSummaryFor(task: TaskRecord, nowIso: string): TerminalTaskSummary {
  return {
    task_id: task.task_id,
    state: task.state as TerminalTaskState,
    at: nowIso,
    reason: task.last_error === null ? null : task.last_error.slice(0, 160),
  };
}

/**
 * Low-cost, idempotent lifecycle sweep meant to run inside an ordinary ledger
 * update. It only reclaims records whose safety window has passed: active or
 * resumable tasks and live leases are never removed, and terminal tasks leave a
 * minimal summary that still blocks a later replay.
 */
export function maintainStateLedger(
  document: StateLedgerDocument,
  options: StateMaintenanceOptions
): StateMaintenanceSummary {
  if (!Number.isFinite(options.now_ms)) {
    throw new CliError("State ledger maintenance time is invalid.", 65);
  }
  const nowMs = options.now_ms;
  const nowIso = new Date(nowMs).toISOString();
  const terminalRetention = options.terminal_retention_ms ?? TERMINAL_TASK_RETENTION_MS;
  const failedRetention = options.failed_retention_ms ?? FAILED_TASK_RETENTION_MS;
  const summaryRetention = options.summary_retention_ms ?? TERMINAL_SUMMARY_RETENTION_MS;
  const recoveryRetention = options.recovery_retention_ms ?? RECOVERY_LOG_RETENTION_MS;
  const dshRetention = options.dsh_candidate_retention_ms ?? DSH_CANDIDATE_RETENTION_MS;
  const maxSummaries = options.max_summaries ?? TERMINAL_SUMMARY_MAX;
  const maxRecovery = options.max_recovery_entries ?? RECOVERY_LOG_MAX;
  const maxDshTags = options.max_dsh_observed_tags ?? DSH_OBSERVED_TAG_MAX;
  for (const [label, value] of [
    ["terminal retention", terminalRetention],
    ["failed retention", failedRetention],
    ["summary retention", summaryRetention],
    ["recovery retention", recoveryRetention],
    ["DSH retention", dshRetention],
    ["summary bound", maxSummaries],
    ["recovery bound", maxRecovery],
    ["DSH tag bound", maxDshTags],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new CliError(`State ledger ${label} is invalid.`, 65);
    }
  }
  const current = validateStateLedgerDocument(document);
  const tasks = { ...current.tasks };
  const terminal = { ...current.terminal };
  const archivedTasks: string[] = [];

  for (const [taskId, task] of Object.entries(tasks)) {
    const retention =
      task.state === "Merged" || task.state === "Superseded"
        ? terminalRetention
        : task.state === "Failed"
          ? failedRetention
          : null;
    if (retention === null) continue;
    const lease = current.leases[taskId];
    if (lease && leaseIsActive(lease, nowMs)) continue;
    if (nowMs - Date.parse(task.updated_at) < retention) continue;
    terminal[taskId] = terminalSummaryFor(task, nowIso);
    delete tasks[taskId];
    archivedTasks.push(taskId);
  }

  let prunedSummaries = 0;
  for (const [taskId, summary] of Object.entries(terminal)) {
    if (nowMs - Date.parse(summary.at) >= summaryRetention) {
      delete terminal[taskId];
      prunedSummaries += 1;
    }
  }
  if (Object.keys(terminal).length > maxSummaries) {
    const ordered = Object.values(terminal).sort(
      (left, right) => Date.parse(left.at) - Date.parse(right.at)
    );
    const excess = ordered.length - maxSummaries;
    for (const summary of ordered.slice(0, excess)) {
      delete terminal[summary.task_id];
      prunedSummaries += 1;
    }
  }

  const leases = { ...current.leases };
  const prunedLeases: string[] = [];
  for (const [key, lease] of Object.entries(leases)) {
    if (leaseIsActive(lease, nowMs)) continue;
    delete leases[key];
    prunedLeases.push(key);
  }

  const dedupe = { ...current.dedupe };
  const prunedDedupe: string[] = [];
  for (const [key, entry] of Object.entries(dedupe)) {
    if (Date.parse(entry.expires_at) > nowMs) continue;
    delete dedupe[key];
    prunedDedupe.push(key);
  }

  const retainedRecovery = current.recovery.filter(
    (entry) => nowMs - Date.parse(entry.at) < recoveryRetention
  );
  const recovery =
    retainedRecovery.length > maxRecovery
      ? retainedRecovery.slice(retainedRecovery.length - maxRecovery)
      : retainedRecovery;

  const budgets = { ...current.budgets };
  const prunedBudgets: string[] = [];
  for (const [poolId, pool] of Object.entries(budgets)) {
    const idleSince =
      Date.parse(pool.window_resets_at) +
      pool.window_seconds * 1000 * IDLE_BUDGET_RETENTION_WINDOWS;
    const paused = pool.paused_until !== null && Date.parse(pool.paused_until) > nowMs;
    if (!paused && idleSince <= nowMs) {
      delete budgets[poolId];
      prunedBudgets.push(poolId);
      continue;
    }
    budgets[poolId] = normalizeApiBudgetPool(pool, nowMs);
  }

  const candidates = { ...current.dsh_upstream.candidates };
  let prunedDshCandidates = 0;
  for (const [key, candidate] of Object.entries(candidates)) {
    const terminalCandidate = ["MERGED", "SUPERSEDED", "REJECTED"].includes(candidate.status);
    if (
      terminalCandidate &&
      nowMs - Date.parse(candidate.updated_at) >= dshRetention
    ) {
      delete candidates[key];
      prunedDshCandidates += 1;
    }
  }
  const observedTags = { ...current.dsh_upstream.observed_tags };
  let prunedDshTags = 0;
  if (Object.keys(observedTags).length > maxDshTags) {
    const ordered = Object.values(observedTags).sort(
      (left, right) => Date.parse(left.first_seen_at) - Date.parse(right.first_seen_at)
    );
    const excess = ordered.length - maxDshTags;
    for (const tag of ordered.slice(0, excess)) {
      delete observedTags[tag.tag_key];
      prunedDshTags += 1;
    }
  }

  const next = validateStateLedgerDocument({
    ...current,
    tasks,
    terminal,
    leases,
    budgets,
    dedupe,
    recovery,
    dsh_upstream: { candidates, observed_tags: observedTags },
  });
  return {
    document: next,
    archived_tasks: archivedTasks,
    pruned_leases: prunedLeases,
    pruned_dedupe: prunedDedupe,
    pruned_recovery_entries: current.recovery.length - recovery.length,
    pruned_budgets: prunedBudgets,
    pruned_summaries: prunedSummaries,
    pruned_dsh_candidates: prunedDshCandidates,
    pruned_dsh_tags: prunedDshTags,
    capacity: measureStateLedgerCapacity(next),
    changed: stateLedgerContentFingerprint(next) !== stateLedgerContentFingerprint(current),
  };
}

export type TaskSupersessionResult = {
  document: StateLedgerDocument;
  superseded: string[];
};

/**
 * Retire older task records of the same pull request or merge group. A task
 * that still holds an active lease is left alone so recovery, not a newer
 * event, decides its fate.
 */
export function supersedeOlderTasks(
  document: StateLedgerDocument,
  identity: TaskIdentity,
  now_ms: number
): TaskSupersessionResult {
  const valid = validateTaskIdentity(identity);
  if (!Number.isFinite(now_ms)) {
    throw new CliError("State ledger supersession time is invalid.", 65);
  }
  const nowIso = new Date(now_ms).toISOString();
  const current = validateStateLedgerDocument(document);
  const currentTaskId = taskIdForIdentity(valid);
  const tasks = { ...current.tasks };
  const superseded: string[] = [];
  for (const [taskId, task] of Object.entries(tasks)) {
    if (taskId === currentTaskId) continue;
    if (["Passed", "Queued", "Merged", "Superseded"].includes(task.state)) continue;
    if (
      task.identity.repository_id !== valid.repository_id ||
      task.identity.target_ref !== valid.target_ref
    ) {
      continue;
    }
    const sameGroup =
      valid.pr_number !== null
        ? task.identity.pr_number === valid.pr_number
        : valid.merge_group_id !== null
          ? task.identity.merge_group_id === valid.merge_group_id
          : false;
    if (!sameGroup) continue;
    if (
      task.identity.head_sha === valid.head_sha &&
      task.identity.effective_merge_sha === valid.effective_merge_sha
    ) {
      continue;
    }
    const lease = current.leases[taskId];
    if (lease && leaseIsActive(lease, now_ms)) continue;
    let record = task;
    if (record.state === "Retryable") {
      record = transitionTaskRecord(record, "Pending", { now: nowIso });
    } else if (record.state === "Failed") {
      record = transitionTaskRecord(record, "Pending", {
        now: nowIso,
        validInputChanged: true,
      });
    }
    const supersededRecord = transitionTaskRecord(record, "Superseded", { now: nowIso });
    // Keep the failure diagnostic until the terminal summary is written.
    tasks[taskId] =
      task.last_error === null
        ? supersededRecord
        : validateTaskRecord({ ...supersededRecord, last_error: task.last_error });
    superseded.push(taskId);
  }
  return {
    document: validateStateLedgerDocument({ ...current, tasks }),
    superseded,
  };
}

export type StateLedgerCapacity = {
  shard: string;
  plaintext_bytes: number;
  max_plaintext_bytes: number;
  ratio: number;
  level: "ok" | "warning" | "limit";
};

/** Measure the exact plaintext bound used by sealStateLedger without sealing. */
export function measureStateLedgerCapacity(document: StateLedgerDocument): StateLedgerCapacity {
  const valid = validateStateLedgerDocument(document);
  const plaintext = Buffer.byteLength(JSON.stringify(valid), "utf8");
  const ratio = plaintext / STATE_LEDGER_MAX_PLAINTEXT_BYTES;
  return {
    shard: valid.shard,
    plaintext_bytes: plaintext,
    max_plaintext_bytes: STATE_LEDGER_MAX_PLAINTEXT_BYTES,
    ratio,
    level: plaintext >= STATE_LEDGER_MAX_PLAINTEXT_BYTES ? "limit" : ratio >= STATE_LEDGER_WARNING_RATIO ? "warning" : "ok",
  };
}

export function sealStateLedger(
  key: Buffer,
  namespace: string,
  shard: string,
  document: StateLedgerDocument
): string {
  const validShard = validateShard(shard);
  obviousNamespace(namespace);
  const validated = validateStateLedgerDocument(document, validShard);
  const plain = Buffer.from(JSON.stringify(validated), "utf8");
  if (plain.length > STATE_LEDGER_MAX_PLAINTEXT_BYTES) {
    throw new CliError("State ledger document exceeds its size bound; prune stale records.", 65);
  }
  let body = plain;
  let payload: "raw" | "gzip" = "raw";
  if (plain.length >= STATE_LEDGER_COMPRESSION_THRESHOLD_BYTES) {
    const compressed = gzipSync(plain, { level: 6 });
    if (compressed.length <= plain.length * STATE_LEDGER_COMPRESSION_MIN_SAVING_RATIO) {
      body = compressed;
      payload = "gzip";
    }
  }
  const sealed = sealBytes(key, sealKindV4, namespace, validShard, body, undefined, payload);
  return JSON.stringify({
    schema_version: STATE_LEDGER_SCHEMA_VERSION,
    shard: validShard,
    payload,
    sealed: sealed.toString("base64"),
  });
}

export function openStateLedger(
  key: Buffer,
  namespace: string,
  shard: string,
  content: string
): StateLedgerDocument {
  const validShard = validateShard(shard);
  obviousNamespace(namespace);
  let envelope: unknown;
  try {
    envelope = JSON.parse(content);
  } catch {
    throw new CliError("State ledger envelope is not valid JSON.", 65);
  }
  if (!isJsonRecord(envelope)) {
    throw new CliError("State ledger envelope is invalid.", 65);
  }
  const envelopeKeys = Object.keys(envelope).sort().join(",");
  const isV4 = envelopeKeys === "payload,schema_version,sealed,shard";
  const isLegacy = envelopeKeys === "schema_version,sealed,shard";
  if (!isV4 && !isLegacy) {
    throw new CliError("State ledger envelope has an unsupported schema.", 65);
  }
  const rawPayload = isV4 ? envelope.payload : "raw";
  if (isV4 && rawPayload !== "raw" && rawPayload !== "gzip") {
    throw new CliError("State ledger envelope payload is invalid.", 65);
  }
  const payload: "raw" | "gzip" = rawPayload === "gzip" ? "gzip" : "raw";
  if (
    typeof envelope.schema_version !== "string" ||
    !supportedStateLedgerSchemaVersions.includes(
      envelope.schema_version as (typeof supportedStateLedgerSchemaVersions)[number]
    ) ||
    (isV4 && envelope.schema_version !== "4") ||
    (isLegacy && envelope.schema_version === "4") ||
    envelope.shard !== validShard ||
    typeof envelope.sealed !== "string" ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.sealed)
  ) {
    throw new CliError("State ledger envelope identity is invalid.", 65);
  }
  const sealed = Buffer.from(envelope.sealed, "base64");
  if (sealed.length > STATE_LEDGER_MAX_PLAINTEXT_BYTES + 64) {
    throw new CliError("State ledger sealed document exceeds its size bound.", 65);
  }
  const body = isV4
    ? openBytes(key, sealKindV4, namespace, validShard, sealed, undefined, payload)
    : openBytes(key, sealKind, namespace, validShard, sealed);
  let plain: Buffer;
  if (payload === "gzip") {
    try {
      plain = gunzipSync(body, { maxOutputLength: STATE_LEDGER_MAX_PLAINTEXT_BYTES });
    } catch {
      throw new CliError("State ledger compressed document is invalid or oversized.", 65);
    }
  } else {
    plain = body;
  }
  if (plain.length > STATE_LEDGER_MAX_PLAINTEXT_BYTES) {
    throw new CliError("State ledger plaintext exceeds its size bound.", 65);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new CliError("State ledger plaintext is not valid JSON.", 65);
  }
  if (!isJsonRecord(parsed) || parsed.schema_version !== envelope.schema_version) {
    throw new CliError("State ledger envelope and document versions do not match.", 65);
  }
  return validateStateLedgerDocument(parsed, validShard);
}

function obviousNamespace(namespace: string): void {
  if (typeof namespace !== "string" || !REPOSITORY.test(namespace)) {
    throw new CliError("State ledger namespace must be owner/repository.", 65);
  }
}

export type LedgerTransportEntry = {
  content: string;
  version: string;
};

export type LedgerTransportEntryInfo = {
  path: string;
  size: number;
};

export interface StateLedgerTransport {
  read(path: string): Promise<LedgerTransportEntry | null>;
  write(
    path: string,
    content: string,
    expectedVersion: string | null,
    message: string
  ): Promise<{ version: string }>;
  listPaths?(): Promise<string[]>;
  listEntries?(): Promise<LedgerTransportEntryInfo[]>;
}

export type StateLedgerStoreOptions = {
  key: Buffer;
  namespace: string;
  transport: StateLedgerTransport;
  pathPrefix?: string;
  maxRetries?: number;
  now?: () => Date;
};

/** Low-frequency terminal, recovery and upstream observations live in a separate CAS shard. */
export const STATE_LEDGER_ARCHIVE_SUFFIX = "-archive";

export function archiveShardFor(coreShard: string): string {
  return validateShard(`${validateShard(coreShard)}${STATE_LEDGER_ARCHIVE_SUFFIX}`);
}

function isArchiveShard(shard: string): boolean {
  return shard.endsWith(STATE_LEDGER_ARCHIVE_SUFFIX);
}

type LoadedSplit = {
  core: StateLedgerDocument;
  coreVersion: string;
  corePath: string;
  archive: StateLedgerDocument | null;
  archiveVersion: string | null;
  merged: StateLedgerDocument;
};

function splitStateLedger(document: StateLedgerDocument, coreShard: string): {
  core: StateLedgerDocument;
  archive: StateLedgerDocument;
} {
  const valid = validateStateLedgerDocument(document, coreShard);
  const { terminal, recovery, dsh_upstream, ...coreContent } = valid;
  const core = validateStateLedgerDocument({
    ...coreContent,
    terminal: {},
    recovery: [],
    dsh_upstream: emptyDshUpstreamLedgerState(),
    shard: coreShard,
  });
  const archive = validateStateLedgerDocument({
    ...createEmptyLedger(archiveShardFor(coreShard), valid.updated_at),
    revision: valid.revision,
    terminal,
    recovery,
    dsh_upstream,
  });
  return { core, archive };
}

function mergeStateLedger(
  core: StateLedgerDocument,
  archive: StateLedgerDocument | null
): StateLedgerDocument {
  if (archive === null || !isArchiveShard(archive.shard)) return core;
  return validateStateLedgerDocument({
    ...core,
    terminal: archive.terminal,
    recovery: archive.recovery,
    dsh_upstream: archive.dsh_upstream,
  });
}

function hasArchiveContent(document: StateLedgerDocument): boolean {
  return (
    Object.keys(document.terminal).length > 0 ||
    document.recovery.length > 0 ||
    Object.keys(document.dsh_upstream.candidates).length > 0 ||
    Object.keys(document.dsh_upstream.observed_tags).length > 0
  );
}

export class StateLedgerStore {
  private readonly key: Buffer;
  private readonly namespace: string;
  private readonly transport: StateLedgerTransport;
  private readonly pathPrefix: string;
  private readonly maxRetries: number;
  private readonly clock: () => Date;

  constructor(options: StateLedgerStoreOptions) {
    if (!Buffer.isBuffer(options.key) || options.key.length !== 32) {
      throw new CliError("State ledger key must be 32 bytes.", 64);
    }
    obviousNamespace(options.namespace);
    this.key = options.key;
    this.namespace = options.namespace;
    this.transport = options.transport;
    this.pathPrefix = (options.pathPrefix ?? STATE_LEDGER_PATH_PREFIX).replace(/\/+$/, "");
    if (!/^[a-z0-9._/-]+$/i.test(this.pathPrefix) || this.pathPrefix.includes("..")) {
      throw new CliError("State ledger path prefix is invalid.", 65);
    }
    this.maxRetries = options.maxRetries ?? STATE_LEDGER_MAX_RETRIES;
    if (!Number.isSafeInteger(this.maxRetries) || this.maxRetries < 1 || this.maxRetries > 10) {
      throw new CliError("State ledger retry count is invalid.", 65);
    }
    this.clock = options.now ?? (() => new Date());
  }

  pathFor(shard: string): string {
    return `${this.pathPrefix}/${validateShard(shard)}.json`;
  }

  async listShards(): Promise<string[]> {
    if (!this.transport.listPaths) {
      throw new CliError("State ledger transport cannot list shards.", 65);
    }
    const prefix = `${this.pathPrefix}/`;
    const shards = new Set<string>();
    for (const path of await this.transport.listPaths()) {
      if (typeof path !== "string" || !path.startsWith(prefix) || !path.endsWith(".json")) {
        continue;
      }
      const shard = path.slice(prefix.length, -".json".length);
      if (SHARD.test(shard) && !isArchiveShard(shard)) shards.add(shard);
    }
    return [...shards].sort();
  }

  async listEntries(): Promise<LedgerTransportEntryInfo[]> {
    if (!this.transport.listEntries) {
      throw new CliError("State ledger transport cannot list entry sizes.", 65);
    }
    const prefix = `${this.pathPrefix}/`;
    const entries: LedgerTransportEntryInfo[] = [];
    for (const entry of await this.transport.listEntries()) {
      if (
        !entry ||
        typeof entry.path !== "string" ||
        !entry.path.startsWith(prefix) ||
        !entry.path.endsWith(".json")
      ) {
        continue;
      }
      const shard = entry.path.slice(prefix.length, -".json".length);
      if (!SHARD.test(shard)) continue;
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new CliError("State ledger transport returned an invalid entry size.", 65);
      }
      entries.push({ path: entry.path, size: entry.size });
    }
    return entries.sort((left, right) => left.path.localeCompare(right.path));
  }

  private async readPhysical(shard: string): Promise<
    { document: StateLedgerDocument; version: string; path: string } | null
  > {
    const path = this.pathFor(shard);
    const entry = await this.transport.read(path);
    if (entry === null) return null;
    if (
      typeof entry.content !== "string" ||
      typeof entry.version !== "string" ||
      entry.version.length === 0
    ) {
      throw new CliError("State ledger transport returned an invalid entry.", 65);
    }
    const document = openStateLedger(this.key, this.namespace, validateShard(shard), entry.content);
    return { document, version: entry.version, path };
  }

  private async readSplit(coreShard: string): Promise<LoadedSplit | null> {
    const core = await this.readPhysical(coreShard);
    if (core === null) return null;
    const archive = await this.readPhysical(archiveShardFor(coreShard));
    return {
      core: core.document,
      coreVersion: core.version,
      corePath: core.path,
      archive: archive?.document ?? null,
      archiveVersion: archive?.version ?? null,
      merged: mergeStateLedger(core.document, archive?.document ?? null),
    };
  }

  private async writePhysical(
    path: string,
    shard: string,
    document: StateLedgerDocument,
    expectedVersion: string | null,
    message: string
  ): Promise<string> {
    const content = sealStateLedger(this.key, this.namespace, shard, document);
    const written = await this.transport.write(path, content, expectedVersion, message);
    if (typeof written.version !== "string" || written.version.length === 0) {
      throw new CliError("State ledger transport did not return a version.", 65);
    }
    return written.version;
  }

  async read(shard: string): Promise<
    { document: StateLedgerDocument; version: string; path: string } | null
  > {
    const validShard = validateShard(shard);
    if (isArchiveShard(validShard)) return this.readPhysical(validShard);
    const split = await this.readSplit(validShard);
    if (split === null) return null;
    return { document: split.merged, version: split.coreVersion, path: split.corePath };
  }

  async update(
    shard: string,
    mutate: (current: StateLedgerDocument | null, now: Date) => StateLedgerDocument,
    message = "Update Action Worker state ledger"
  ): Promise<{
    document: StateLedgerDocument;
    version: string;
    retries: number;
    written: boolean;
  }> {
    const validShard = validateShard(shard);
    if (isArchiveShard(validShard)) {
      throw new CliError("State ledger updates target the core shard.", 65);
    }
    const archiveShard = archiveShardFor(validShard);
    const corePath = this.pathFor(validShard);
    const archivePath = this.pathFor(archiveShard);
    let lastConflict: unknown;
    for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
      const existing = await this.readSplit(validShard);
      const now = this.clock();
      const nowIso = now.toISOString();
      const draft = mutate(existing?.merged ?? null, now);
      const next = validateStateLedgerDocument({
        ...draft,
        schema_version: STATE_LEDGER_SCHEMA_VERSION,
        shard: validShard,
        revision: (existing?.core.revision ?? 0) + 1,
        updated_at: nowIso,
      });
      if (existing && stateLedgerDocumentsEquivalent(existing.merged, next)) {
        // Nothing meaningful changed: skip encryption and every commit.
        // A concurrent writer is still detected by the next read/compare.
        return {
          document: existing.merged,
          version: existing.coreVersion,
          retries: attempt,
          written: false,
        };
      }
      const split = splitStateLedger(next, validShard);
      const coreChanged =
        existing === null || !stateLedgerDocumentsEquivalent(existing.core, split.core);
      const previousArchive =
        existing?.archive ??
        (existing === null
          ? null
          : splitStateLedger(existing.merged, validShard).archive);
      const unsplitLegacy =
        existing !== null && existing.archive === null && hasArchiveContent(existing.merged);
      const archiveChanged = unsplitLegacy
        ? coreChanged
        : previousArchive === null
          ? hasArchiveContent(split.archive)
          : !stateLedgerDocumentsEquivalent(previousArchive, split.archive);
      try {
        // Archive first: its content is idempotent, so a crash before the core
        // CAS swap never hides a terminal summary or causes duplicate work.
        let coreVersion = existing?.coreVersion ?? "";
        if (archiveChanged) {
          await this.writePhysical(
            archivePath,
            archiveShard,
            split.archive,
            existing?.archiveVersion ?? null,
            message
          );
        }
        if (coreChanged) {
          let lastCoreError: unknown;
          for (let coreAttempt = 0; coreAttempt < this.maxRetries; coreAttempt += 1) {
            try {
              coreVersion = await this.writePhysical(
                corePath,
                validShard,
                split.core,
                existing?.coreVersion ?? null,
                message
              );
              lastCoreError = undefined;
              break;
            } catch (error) {
              lastCoreError = error;
              // CAS conflicts restart the whole transaction; transient failures
              // retry only the core swap so mutate is never re-run unnecessarily.
              if (isCasConflictError(error)) break;
            }
          }
          if (lastCoreError !== undefined) throw lastCoreError;
        }
        return {
          document: next,
          version: coreVersion,
          retries: attempt,
          written: archiveChanged || coreChanged,
        };
      } catch (error) {
        if (isCasConflictError(error) && attempt + 1 < this.maxRetries) {
          lastConflict = error;
          continue;
        }
        throw error;
      }
    }
    throw lastConflict instanceof Error
      ? lastConflict
      : new StateLedgerConflictError();
  }
}

export function isCasConflictError(error: unknown): boolean {
  if (error instanceof StateLedgerConflictError) return true;
  if (!(error instanceof Error)) return false;
  return /HTTP 409|"sha" wasn't supplied|sha.*does not match|does not match.*sha|current sha/i.test(
    error.message
  );
}

export type GithubContentsTransportOptions = {
  repository: string;
  branch?: string;
  readToken: string;
  writeToken?: string;
  apiUrl?: string;
};

/** GitHub Contents API transport whose file SHA is the CAS token. */
export function createGithubContentsTransport(
  options: GithubContentsTransportOptions
): StateLedgerTransport {
  if (!REPOSITORY.test(options.repository) || !options.readToken) {
    throw new CliError("State ledger GitHub transport requires a repository and read token.", 64);
  }
  const branch = options.branch ?? STATE_LEDGER_BRANCH;
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..")) {
    throw new CliError("State ledger branch name is invalid.", 64);
  }
  const reader = new GithubReader(options.apiUrl ?? "https://api.github.com", options.readToken);
  const encodedPath = (path: string): string => {
    if (!/^[A-Za-z0-9._/-]+$/.test(path) || path.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new CliError("State ledger file path is invalid.", 65);
    }
    return path;
  };
  const listTree = async (): Promise<LedgerTransportEntryInfo[]> => {
    const response = await reader.get(
      `repos/${options.repository}/git/trees/${encodeURIComponent(branch)}?recursive=1`
    );
    if (!isJsonRecord(response) || response.truncated === true || !Array.isArray(response.tree)) {
      throw new CliError("State ledger GitHub tree response is invalid or truncated.", 65);
    }
    if (response.tree.length > 5000) {
      throw new CliError("State ledger GitHub tree is too large.", 65);
    }
    const entries: LedgerTransportEntryInfo[] = [];
    for (const item of response.tree) {
      if (!isJsonRecord(item) || item.type !== "blob" || typeof item.path !== "string") continue;
      if (!Number.isSafeInteger(item.size) || (item.size as number) < 0) {
        throw new CliError("State ledger GitHub tree entry size is invalid.", 65);
      }
      entries.push({ path: item.path, size: item.size as number });
    }
    return entries;
  };
  return {
    async read(path) {
      const safePath = encodedPath(path);
      let response: unknown;
      try {
        response = await reader.get(
          `repos/${options.repository}/contents/${safePath}?ref=${encodeURIComponent(branch)}`
        );
      } catch (error) {
        if (isGithubMissing(error)) return null;
        throw error;
      }
      if (
        !isJsonRecord(response) ||
        response.type !== "file" ||
        response.encoding !== "base64" ||
        typeof response.content !== "string"
      ) {
        throw new CliError("State ledger GitHub file response is invalid.", 65);
      }
      const sha = getJsonString(response, "sha");
      if (!SHA.test(sha)) throw new CliError("State ledger GitHub file SHA is invalid.", 65);
      return {
        content: Buffer.from(response.content.replace(/\s+/g, ""), "base64").toString("utf8"),
        version: sha,
      };
    },
    async write(path, content, expectedVersion, message) {
      const writeToken = options.writeToken;
      if (!writeToken) {
        throw new CliError("State ledger GitHub transport is read-only.", 77);
      }
      const safePath = encodedPath(path);
      if (expectedVersion !== null && !SHA.test(expectedVersion)) {
        throw new CliError("State ledger expected version is invalid.", 65);
      }
      const body = JSON.stringify({
        message,
        content: Buffer.from(content, "utf8").toString("base64"),
        branch,
        ...(expectedVersion === null ? {} : { sha: expectedVersion }),
      });
      // Do not start a mutation while the shared maintenance ref is held.
      // A missing/malformed inventory is not a proof that the lock is free.
      const locks = await reader.get(maintenanceLockEndpoint(options.repository));
      if (!stateMaintenanceIsFree(locks)) {
        throw new CliError("State ledger maintenance lock is held or unreadable; retry later.", 75);
      }
      let raw: string;
      try {
        raw = (
          await runCommand(
            "gh",
            [
              "api",
              "--method",
              "PUT",
              `repos/${options.repository}/contents/${safePath}`,
              "--input",
              "-",
            ],
            {
              env: githubEnvironment(writeToken),
              input: body,
              timeoutMs: 30_000,
              maxBuffer: 1024 * 1024,
            }
          )
        ).toString("utf8");
      } catch (error) {
        if (isCasConflictError(error)) throw new StateLedgerConflictError();
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new CliError("State ledger GitHub write response is invalid.", 65);
      }
      const version =
        isJsonRecord(parsed) && isJsonRecord(parsed.content)
          ? getJsonString(parsed.content, "sha")
          : "";
      if (!SHA.test(version)) {
        throw new CliError("State ledger GitHub write did not return a file SHA.", 65);
      }
      return { version };
    },
    async listPaths() {
      return (await listTree()).map((entry) => entry.path);
    },
    async listEntries() {
      return listTree();
    },
  };
}
