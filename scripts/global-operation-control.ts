import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultControlRepository } from "./ci-evidence.ts";
import { GithubReader, isJsonRecord } from "./github-api.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

/**
 * Candidate only. A versioned, trusted control-plane policy must explicitly
 * activate enforcement. No event inputs, target repository files, or missing
 * runtime values may disable an enforced fence.
 */
export type OperationControlPolicy = {
  schema_version: 1;
  enforcement: "staged" | "enforced";
};
export type ControlledOperation =
  | "merge"
  | "branch-refresh"
  | "deploy"
  | "release"
  | "release-dispatch"
  | "npm-release"
  | "engine-release"
  | "mirror-dispatch"
  | "scheduler-dispatch"
  | "task-execution";
export type ControlMode = "running" | "draining" | "stopped";
export type OperationControlState = {
  schema_version: 1;
  generation: number;
  mode: ControlMode;
  decision_ref: string;
};
type LiveControlState = OperationControlState & { updated_at: string };
export type OperationIdentity = {
  operation: ControlledOperation;
  run_id: string;
  run_attempt: string;
};
type Receipt = OperationIdentity & {
  schema_version: 1;
  generation: number;
  state_digest: string;
};
type Reader = { get(path: string): Promise<unknown> };

export const operationControlVariable = "AW_GLOBAL_OPERATION_CONTROL";
export const operationControlVariablePath =
  `repos/${defaultControlRepository}/actions/variables/${operationControlVariable}`;
export const operationControlReadCredential = "AW_GLOBAL_CONTROL_READ_TOKEN";

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

const isOperation = (operation: unknown): operation is ControlledOperation =>
  operation === "merge" || operation === "branch-refresh" || operation === "deploy" ||
  operation === "release" || operation === "release-dispatch" || operation === "npm-release" ||
  operation === "engine-release" || operation === "mirror-dispatch" || operation === "scheduler-dispatch" || operation === "task-execution";

function requireIdentity(identity: OperationIdentity): void {
  if (
    !isOperation(identity.operation) ||
    !/^[1-9][0-9]{0,19}$/.test(identity.run_id) ||
    !/^[1-9][0-9]{0,8}$/.test(identity.run_attempt)
  ) {
    throw new CliError("Global operation control requires trusted workflow run identity.", 77);
  }
}

export function parseOperationControlPolicy(value: unknown): OperationControlPolicy {
  if (
    !isJsonRecord(value) ||
    !exactKeys(value, ["schema_version", "enforcement"]) ||
    value.schema_version !== 1 ||
    (value.enforcement !== "staged" && value.enforcement !== "enforced")
  ) {
    throw new CliError("Global operation control policy invalid; refusing privileged work.", 77);
  }
  return value as OperationControlPolicy;
}

export function parseOperationControlState(value: unknown): OperationControlState {
  if (
    !isJsonRecord(value) ||
    !exactKeys(value, ["schema_version", "generation", "mode", "decision_ref"]) ||
    value.schema_version !== 1 ||
    typeof value.generation !== "number" ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    !["running", "draining", "stopped"].includes(value.mode as string) ||
    typeof value.decision_ref !== "string" ||
    !/^[A-Za-z0-9._:/-]{1,160}$/.test(value.decision_ref)
  ) {
    throw new CliError("Global operation control state invalid; refusing privileged work.", 77);
  }
  return value as OperationControlState;
}

/** The operator must increase generation for every change, even a later resume. */
export function assertControlTransition(previous: OperationControlState, next: OperationControlState): void {
  const prior = parseOperationControlState(previous);
  const candidate = parseOperationControlState(next);
  if (candidate.generation <= prior.generation) {
    throw new CliError("Global operation control generation must advance.", 77);
  }
}

/**
 * Read the dedicated variable from the control repository's REST API, never
 * GitHub's frozen job variable context. GithubReader does not cache mutable
 * paths (this endpoint is not an immutable commit or content lookup).
 */
async function readLiveState(reader: Reader): Promise<LiveControlState> {
  try {
    const record = await reader.get(operationControlVariablePath);
    if (
      !isJsonRecord(record) ||
      record.name !== operationControlVariable ||
      typeof record.value !== "string" ||
      record.value.length > 2048 ||
      typeof record.updated_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(record.updated_at) ||
      !Number.isFinite(Date.parse(record.updated_at))
    ) {
      throw new Error("Invalid repository variable response.");
    }
    const state = parseOperationControlState(JSON.parse(record.value));
    return { ...state, updated_at: record.updated_at };
  } catch {
    // Do not print variable values, tokens, or transport error details.
    throw new CliError("Global operation control is unavailable or invalid; privileged work blocked.", 77);
  }
}

function requireRunning(state: LiveControlState): void {
  if (state.mode !== "running") {
    throw new CliError(`Global operation control is ${state.mode}; privileged work blocked.`, 75);
  }
}

function digest(state: LiveControlState): string {
  return createHash("sha256").update(JSON.stringify([
    state.schema_version,
    state.generation,
    state.mode,
    state.decision_ref,
    state.updated_at,
  ])).digest("hex");
}

function encodeReceipt(receipt: Receipt): string {
  return Buffer.from(JSON.stringify(receipt), "utf8").toString("base64url");
}

function decodeReceipt(value: string, identity: OperationIdentity): Receipt {
  try {
    if (!/^[A-Za-z0-9_-]{1,1024}$/.test(value)) throw new Error("receipt format");
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      !isJsonRecord(parsed) ||
      !exactKeys(parsed, ["schema_version", "operation", "run_id", "run_attempt", "generation", "state_digest"]) ||
      parsed.schema_version !== 1 ||
      parsed.operation !== identity.operation ||
      parsed.run_id !== identity.run_id ||
      parsed.run_attempt !== identity.run_attempt ||
      typeof parsed.generation !== "number" ||
      !Number.isSafeInteger(parsed.generation) ||
      parsed.generation < 1 ||
      typeof parsed.state_digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(parsed.state_digest)
    ) {
      throw new Error("receipt identity");
    }
    const receipt = parsed as Receipt;
    if (encodeReceipt(receipt) !== value) throw new Error("noncanonical receipt");
    return receipt;
  } catch {
    throw new CliError("Global operation control admission receipt missing or mismatched.", 77);
  }
}

/**
 * These are control receipts, not original authorization. The calling workflow
 * must still satisfy the existing repository/branch/CI/security gates. Trusted
 * workflow output transfers the receipt only within the same run and attempt.
 */
export async function admitOperation(
  policyInput: OperationControlPolicy,
  identity: OperationIdentity,
  reader: Reader
): Promise<string> {
  const policy = parseOperationControlPolicy(policyInput);
  if (policy.enforcement === "staged") return "staged";
  requireIdentity(identity);
  const state = await readLiveState(reader);
  requireRunning(state);
  return encodeReceipt({
    schema_version: 1,
    ...identity,
    generation: state.generation,
    state_digest: digest(state),
  });
}

/**
 * Central release handoffs retain their original admission generation. This
 * is a freshness fence, not a signature or replacement for the existing
 * sender, artifact provenance, repository and release policy checks.
 */
export async function admitDispatchedOperation(
  policyInput: OperationControlPolicy,
  identity: OperationIdentity,
  reader: Reader,
  event: unknown,
): Promise<string> {
  const policy = parseOperationControlPolicy(policyInput);
  if (policy.enforcement === "staged") return "staged";
  requireIdentity(identity);
  const payload = isJsonRecord(event) && isJsonRecord(event.client_payload)
    ? event.client_payload : null;
  const sender = isJsonRecord(event) && isJsonRecord(event.sender) ? event.sender.login : null;
  const repository = isJsonRecord(event) && isJsonRecord(event.repository)
    ? event.repository.full_name : null;
  if (!payload || sender !== "fongap-ops[bot]" || repository !== defaultControlRepository) {
    throw new CliError("Global operation control dispatch origin is not trusted.", 77);
  }
  let producer: OperationIdentity;
  if (identity.operation === "release") {
    const match = typeof payload.request_id === "string"
      ? /^(?:release-build|tool-sync)-([1-9][0-9]{0,19})-([1-9][0-9]{0,8})$/.exec(payload.request_id)
      : null;
    if (!match || payload.artifact_repository !== defaultControlRepository ||
        !Number.isSafeInteger(payload.artifact_run_id) || String(payload.artifact_run_id) !== match[1]) {
      throw new CliError("Global operation control release producer identity is invalid.", 77);
    }
    producer = { operation: "release-dispatch", run_id: match[1]!, run_attempt: match[2]! };
  } else if (identity.operation === "npm-release") {
    const match = typeof payload.correlation_id === "string"
      ? /^([1-9][0-9]{0,19})-([1-9][0-9]{0,8})-([1-9][0-9]*)$/.exec(payload.correlation_id)
      : null;
    if (!match || String(payload.release_id) !== match[3]) {
      throw new CliError("Global operation control npm producer identity is invalid.", 77);
    }
    producer = { operation: "release", run_id: match[1]!, run_attempt: match[2]! };
  } else if (identity.operation === "deploy" || identity.operation === "scheduler-dispatch" || identity.operation === "task-execution") {
    try {
      const stamp = payload.global_control_receipt;
      if (typeof stamp !== "string" || !/^[A-Za-z0-9_-]{1,1024}$/.test(stamp)) throw new Error("stamp");
      const decoded: unknown = JSON.parse(Buffer.from(stamp, "base64url").toString("utf8"));
      if (!isJsonRecord(decoded) || decoded.operation !== "scheduler-dispatch" ||
          typeof decoded.run_id !== "string" || typeof decoded.run_attempt !== "string" ||
          typeof payload.request_id !== "string" ||
          (identity.operation === "deploy" && !["push", "schedule"].includes(String(payload.trigger)))) {
        throw new Error("producer identity");
      }
      producer = { operation: "scheduler-dispatch", run_id: decoded.run_id, run_attempt: decoded.run_attempt };
      requireIdentity(producer);
      const match = /^(?:deploy|task-source|agent)-([1-9][0-9]*)-([1-9][0-9]*)(?:-|$)/.exec(payload.request_id);
      if (match && (match[1] !== producer.run_id || match[2] !== producer.run_attempt)) {
        throw new Error("producer mismatch");
      }
    } catch {
      throw new CliError("Global operation control scheduler producer identity is invalid.", 77);
    }
  } else {
    throw new CliError("Global operation control dispatch operation is unsupported.", 77);
  }
  const source = decodeReceipt(typeof payload.global_control_receipt === "string"
    ? payload.global_control_receipt : "", producer);
  const state = await readLiveState(reader);
  requireRunning(state);
  if (source.generation !== state.generation || source.state_digest !== digest(state)) {
    throw new CliError("Global operation control dispatch preceded the current generation; request fresh authorization.", 75);
  }
  return encodeReceipt({ schema_version: 1, ...identity, generation: state.generation, state_digest: digest(state) });
}

/** A resume never revives earlier-generation or earlier-attempt approvals. */
async function checkedLiveState(
  policyInput: OperationControlPolicy,
  identity: OperationIdentity,
  receipt: string,
  reader: Reader
): Promise<LiveControlState | undefined> {
  const policy = parseOperationControlPolicy(policyInput);
  if (policy.enforcement === "staged") return;
  requireIdentity(identity);
  const admitted = decodeReceipt(receipt, identity);
  const state = await readLiveState(reader);
  requireRunning(state);
  if (admitted.generation !== state.generation || admitted.state_digest !== digest(state)) {
    throw new CliError("Global operation control changed since admission; revalidate work.", 75);
  }
  return state;
}
export async function recheckOperation(
  policyInput: OperationControlPolicy,
  identity: OperationIdentity,
  receipt: string,
  reader: Reader
): Promise<void> {
  await checkedLiveState(policyInput, identity, receipt, reader);
}
export async function operationNotBefore(
  policy: OperationControlPolicy,
  identity: OperationIdentity,
  receipt: string,
  reader: Reader
): Promise<number | undefined> {
  const state = await checkedLiveState(policy, identity, receipt, reader);
  return state ? Date.parse(state.updated_at) : undefined;
}

/** No cached authorization is reused between privileged effects. */
export function operationFence(
  policy: OperationControlPolicy,
  identity: OperationIdentity,
  receipt: string,
  reader: Reader
): () => Promise<void> {
  return () => recheckOperation(policy, identity, receipt, reader);
}

function trustedPolicy(): OperationControlPolicy {
  try {
    // Relative to trusted control checkout, never cwd/target/source files.
    return parseOperationControlPolicy(JSON.parse(
      readFileSync(new URL("../policies/global-operation-control.json", import.meta.url), "utf8")
    ));
  } catch {
    throw new CliError("Global operation control policy missing or invalid.", 77);
  }
}

function runtimeContext(operation: ControlledOperation) {
  const policy = trustedPolicy();
  const token = process.env[operationControlReadCredential] ?? "";
  // The dedicated read credential is not passed to subprocesses/product entrypoints.
  delete process.env[operationControlReadCredential];
  const identity: OperationIdentity = {
    operation,
    run_id: process.env.GITHUB_RUN_ID ?? "",
    run_attempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
  };
  const reader: Reader = {
    async get(path) {
      if (process.env.GITHUB_REPOSITORY !== defaultControlRepository || !token) {
        throw new CliError("Dedicated operation-control variable read credential required.", 77);
      }
      // No fallback to write credentials, untrusted API URL, or stale job vars.
      return await new GithubReader("https://api.github.com", token, {
        attemptLimit: 1,
        timeoutMs: 5000,
      }).get(path);
    },
  };
  return { policy, identity, reader };
}

// Deployment deliberately keeps the original product execution step free of
// control credentials (including environment-bound secrets). A trusted control
// step reads the live authority immediately before secret staging, and transfers
// one short-lived local checkpoint. The product runner verifies it twice.
const checkpointMaxAgeMs = 30_000;
type CheckpointOperation = "deploy" | "mirror-dispatch";
type OperationCheckpoint = { schema_version: 1; checked_at_ms: number; receipt: string };

export function assertFreshOperationCheckpoint(
  identity: OperationIdentity,
  value: unknown,
  now = Date.now()
): void {
  requireIdentity(identity);
  if (
    (identity.operation !== "deploy" && identity.operation !== "mirror-dispatch") ||
    !Number.isSafeInteger(now) ||
    !isJsonRecord(value) ||
    !exactKeys(value, ["schema_version", "checked_at_ms", "receipt"]) ||
    value.schema_version !== 1 ||
    typeof value.checked_at_ms !== "number" ||
    !Number.isSafeInteger(value.checked_at_ms) ||
    value.checked_at_ms > now ||
    now - value.checked_at_ms > checkpointMaxAgeMs ||
    typeof value.receipt !== "string"
  ) {
    throw new CliError("Global operation control checkpoint missing, stale or invalid.", 75);
  }
  decodeReceipt(value.receipt, identity);
}

export function assertFreshDeployCheckpoint(identity: OperationIdentity, value: unknown, now = Date.now()): void {
  if (identity.operation !== "deploy") throw new CliError("Deploy checkpoint operation mismatch.", 77);
  assertFreshOperationCheckpoint(identity, value, now);
}

function operationCheckpointPath(identity: OperationIdentity): string {
  requireIdentity(identity);
  if ((identity.operation !== "deploy" && identity.operation !== "mirror-dispatch") || !process.env.RUNNER_TEMP) {
    throw new CliError("Global operation control checkpoint requires trusted RUNNER_TEMP.", 77);
  }
  return join(process.env.RUNNER_TEMP, `aw-global-operation-${identity.operation}-${identity.run_id}-${identity.run_attempt}.json`);
}

function checkpointIdentity(operation: CheckpointOperation): OperationIdentity {
  return {
    operation,
    run_id: process.env.GITHUB_RUN_ID ?? "",
    run_attempt: process.env.GITHUB_RUN_ATTEMPT ?? "",
  };
}

async function issueOperationCheckpoint(operation: CheckpointOperation): Promise<void> {
  const { policy, identity, reader } = runtimeContext(operation);
  const receipt = process.env.AW_GLOBAL_CONTROL_RECEIPT ?? "";
  if (policy.enforcement === "staged") return;
  await recheckOperation(policy, identity, receipt, reader);
  const checkpoint: OperationCheckpoint = { schema_version: 1, checked_at_ms: Date.now(), receipt };
  // Exclusive creation disallows overwrites/replays and symlink following.
  writeFileSync(operationCheckpointPath(identity), JSON.stringify(checkpoint), { flag: "wx", mode: 0o600 });
}

export function runtimeOperationCheckpoint(operation: CheckpointOperation): () => void {
  const policy = trustedPolicy();
  const identity = checkpointIdentity(operation);
  return () => {
    if (policy.enforcement === "staged") return;
    let fd: number | undefined;
    try {
      if (process.env.GITHUB_REPOSITORY !== defaultControlRepository) throw new Error("Invalid control repository");
      // The existing mirror observation step intentionally uses always(). A
      // failed/skipped checkpoint step must never allow a prior local file.
      if (operation === "mirror-dispatch" && process.env.AW_GLOBAL_CONTROL_CHECKPOINT_READY !== "true") {
        throw new Error("Mirror checkpoint step did not succeed");
      }
      fd = openSync(operationCheckpointPath(identity), constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 2048 || (info.mode & 0o077) !== 0) {
        throw new Error("Unsafe checkpoint");
      }
      assertFreshOperationCheckpoint(identity, JSON.parse(readFileSync(fd, "utf8")));
    } catch {
      reportControlBlocked();
      throw new CliError("Global operation control checkpoint missing, stale or invalid.", 75);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
}

export function runtimeDeployCheckpoint(): () => void {
  return runtimeOperationCheckpoint("deploy");
}

let blockedReported = false;
function reportControlBlocked(): void {
  if (blockedReported) return;
  blockedReported = true;
  // The automatic-merge job is operational and may be tolerated by its workflow.
  // Do not emit a success verdict: expose explicit BLOCKED evidence without
  // changing any existing CI/PR status or recovery semantics.
  console.error("::error::GLOBAL_OPERATION_CONTROL=BLOCKED");
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    try {
      appendFileSync(summary, "Global operation control: **BLOCKED** (no new authorization).\n", "utf8");
    } catch {
      // The original refusal wins even if the local summary cannot be written.
    }
  }
}

/** Preserve the existing staged wire format; only trusted, checked dispatchers add freshness metadata. */
export function withDispatchControlReceipt(body: string, receipt: string | undefined): string {
  if (!receipt || receipt === "staged") return body;
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(receipt)) {
    throw new CliError("Global operation control dispatch receipt is invalid.", 77);
  }
  const event: unknown = JSON.parse(body);
  if (!isJsonRecord(event) || !isJsonRecord(event.client_payload) ||
      Object.hasOwn(event.client_payload, "global_control_receipt")) {
    throw new CliError("Global operation control dispatch payload is invalid.", 77);
  }
  return JSON.stringify({ ...event, client_payload: { ...event.client_payload, global_control_receipt: receipt } });
}

export function runtimeOperationFence(operation: ControlledOperation): (() => Promise<void>) & {
  notBefore(): Promise<number | undefined>;
} {
  const { policy, identity, reader } = runtimeContext(operation);
  const receipt = process.env.AW_GLOBAL_CONTROL_RECEIPT ?? "";
  // Do not pass even the non-secret control receipt to subprocesses.
  delete process.env.AW_GLOBAL_CONTROL_RECEIPT;
  const beforePrivilege = operationFence(policy, identity, receipt, reader);
  return Object.assign(async () => {
    try {
      await beforePrivilege();
    } catch (error) {
      reportControlBlocked();
      throw error;
    }
  }, {
    async notBefore(): Promise<number | undefined> {
      try {
        return await operationNotBefore(policy, identity, receipt, reader);
      } catch (error) {
        reportControlBlocked();
        throw error;
      }
    },
  });
}

async function main(): Promise<void> {
  const [command, operation] = process.argv.slice(2);
  if (process.argv.length !== 4 || !isOperation(operation) ||
      (command !== "admit" && command !== "admit-dispatch" && command !== "recheck" && command !== "deploy-checkpoint" && command !== "mirror-checkpoint") ||
      (command === "admit-dispatch" && operation !== "release" && operation !== "npm-release" && operation !== "deploy" && operation !== "scheduler-dispatch" && operation !== "task-execution") ||
      (command === "deploy-checkpoint" && operation !== "deploy") ||
      (command === "mirror-checkpoint" && operation !== "mirror-dispatch")) {
    throw new CliError("Usage: global-operation-control.ts <admit|admit-dispatch|recheck|deploy-checkpoint|mirror-checkpoint> <controlled-operation>", 64);
  }
  if (command === "admit" || command === "admit-dispatch") {
    const { policy, identity, reader } = runtimeContext(operation);
    if (!process.env.GITHUB_OUTPUT) {
      throw new CliError("Global operation control admission requires GITHUB_OUTPUT.", 77);
    }
    let receipt: string;
    if (command === "admit-dispatch" && policy.enforcement === "enforced") {
      if (process.env.GITHUB_EVENT_NAME !== "repository_dispatch" || !process.env.GITHUB_EVENT_PATH) {
        throw new CliError("Global operation control requires the original GitHub dispatch event.", 77);
      }
      const event: unknown = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      receipt = await admitDispatchedOperation(policy, identity, reader, event);
    } else {
      receipt = await admitOperation(policy, identity, reader);
    }
    await appendLines(process.env.GITHUB_OUTPUT, [`receipt=${receipt}`]);
    console.log(policy.enforcement === "staged"
      ? "GLOBAL_OPERATION_CONTROL=STAGED_NOT_ENFORCED"
      : "Global operation control: admitted; existing governance still required.");
  } else if (command === "deploy-checkpoint") {
    await issueOperationCheckpoint("deploy");
  } else if (command === "mirror-checkpoint") {
    await issueOperationCheckpoint("mirror-dispatch");
  } else {
    await runtimeOperationFence(operation)();
  }
}
if (isMain(import.meta.url)) main().catch(error => {
  reportControlBlocked();
  handleError(error);
});
