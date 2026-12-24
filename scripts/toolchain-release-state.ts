import {
  createEmptyLedger,
  createGithubContentsTransport,
  deriveStateLedgerKeyFromStatusKeyring,
  parseStateLedgerKey,
  recordDedupe,
  lookupDedupe,
  StateLedgerStore,
  STATE_LEDGER_BRANCH,
  type StateLedgerDocument,
} from "./state-ledger.ts";
import { CliError } from "./runtime-command.ts";
import type { ToolchainReleaseReport } from "./toolchain-release-discovery.ts";

const candidateRetentionMs = 180 * 24 * 60 * 60 * 1000;
const failureRetentionMs = 30 * 24 * 60 * 60 * 1000;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const exactVersionPattern = /^\d+\.\d+\.\d+$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const shard = "toolchain-discovery";

export type ToolchainCandidateFact = {
  tool: string;
  current_version: string;
  candidate_version: string;
  policy_sha256: string;
  candidate_id: string;
  expires_at: string;
};

function encodeCandidateFact(
  tool: string,
  currentVersion: string,
  candidateVersion: string,
  policyHash: string,
): string {
  const value = [tool, currentVersion, candidateVersion, policyHash].join("|");
  if (
    value.length > 128 ||
    tool.includes("|") ||
    !exactVersionPattern.test(currentVersion) ||
    !exactVersionPattern.test(candidateVersion) ||
    !sha256Pattern.test(policyHash)
  ) {
    throw new CliError("Toolchain candidate facts are invalid or exceed the existing ledger field limit.", 65);
  }
  return value;
}

/** Read unexpired candidate facts from the existing encrypted dedupe ledger. */
export function listToolchainDiscoveryCandidateFacts(
  document: StateLedgerDocument,
  now: string,
): ToolchainCandidateFact[] {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs) || !/^\d{4}-\d{2}-\d{2}T/u.test(now)) {
    throw new CliError("Toolchain discovery state timestamp is invalid.", 65);
  }
  const facts: ToolchainCandidateFact[] = [];
  for (const [requestId, entry] of Object.entries(document.dedupe)) {
    if (!requestId.startsWith("toolchain:candidate:")) continue;
    if (Date.parse(entry.expires_at) <= nowMs) continue;
    const suffix = requestId.slice("toolchain:candidate:".length);
    const separator = suffix.lastIndexOf(":");
    const tool = suffix.slice(0, separator);
    const candidateId = suffix.slice(separator + 1);
    const [factTool, currentVersion, candidateVersion, policyHash, ...extra] = entry.task_id.split("|");
    if (
      separator <= 0 ||
      !sha256Pattern.test(candidateId) ||
      extra.length !== 0 ||
      factTool !== tool ||
      !currentVersion ||
      !exactVersionPattern.test(currentVersion) ||
      !candidateVersion ||
      !exactVersionPattern.test(candidateVersion) ||
      !policyHash ||
      !sha256Pattern.test(policyHash)
    ) {
      throw new CliError("Durable toolchain candidate facts are invalid; refusing to validate an incomplete candidate.", 65);
    }
    facts.push({
      tool,
      current_version: currentVersion,
      candidate_version: candidateVersion,
      policy_sha256: policyHash,
      candidate_id: candidateId,
      expires_at: entry.expires_at,
    });
  }
  return facts.sort((left, right) => left.tool.localeCompare(right.tool) || left.candidate_version.localeCompare(right.candidate_version));
}

export function recordToolchainDiscoveryDedupe(
  document: StateLedgerDocument,
  report: ToolchainReleaseReport,
  now: string,
): StateLedgerDocument {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs) || !/^\d{4}-\d{2}-\d{2}T/u.test(now)) {
    throw new CliError("Toolchain discovery state timestamp is invalid.", 65);
  }

  let next = document;
  for (const observation of report.observations) {
    if (
      observation.decision !== "candidate" ||
      observation.candidate_id === null ||
      observation.candidate_version === null
    ) continue;
    const requestId = `toolchain:candidate:${observation.tool}:${observation.candidate_id}`;
    const existing = lookupDedupe(next, requestId, nowMs);
    const taskId = encodeCandidateFact(
      observation.tool,
      observation.current_version,
      observation.candidate_version,
      report.policy_sha256,
    );
    if (existing?.task_id === taskId) continue;
    next = recordDedupe(
      next,
      requestId,
      taskId,
      existing?.expires_at ?? new Date(nowMs + candidateRetentionMs).toISOString(),
      nowMs,
    );
  }
  for (const failure of report.failures) {
    const requestId = `toolchain:failure:${failure.tool}:${failure.fingerprint}`;
    if (lookupDedupe(next, requestId, nowMs)) continue;
    next = recordDedupe(
      next,
      requestId,
      failure.fingerprint,
      new Date(nowMs + failureRetentionMs).toISOString(),
      nowMs,
    );
  }
  for (const check of report.security_checks) {
    for (const advisoryId of check.advisory_ids) {
      const requestId = `toolchain:advisory:${check.tool}:${advisoryId}:${report.policy_sha256}`;
      if (lookupDedupe(next, requestId, nowMs)) continue;
      next = recordDedupe(
        next,
        requestId,
        `${check.tool}:${advisoryId}`,
        new Date(nowMs + candidateRetentionMs).toISOString(),
        nowMs,
      );
    }
  }
  return next;
}

function createToolchainDiscoveryStore(readOnly: boolean): StateLedgerStore | null {
  const namespace = process.env.AW_STATE_NAMESPACE || process.env.GITHUB_REPOSITORY || "";
  const readToken = process.env.AW_STATE_READ_TOKEN ?? "";
  const writeToken = readOnly ? "" : process.env.AW_STATE_WRITE_TOKEN ?? "";
  const rawKey = process.env.AW_STATE_LEDGER_KEY ?? "";
  const rawKeyring = process.env.AW_STATUS_KEYRING ?? "";
  if (
    !process.env.AW_STATE_NAMESPACE &&
    !readToken &&
    !writeToken &&
    !rawKey &&
    process.env.GITHUB_ACTIONS !== "true"
  ) {
    return null;
  }
  if (
    !repositoryPattern.test(namespace) ||
    !readToken ||
    (!readOnly && !writeToken) ||
    (!rawKey && !rawKeyring)
  ) {
    throw new CliError(
      readOnly
        ? "Toolchain discovery state reading requires namespace, a read token, and a ledger key."
        : "Toolchain discovery state requires namespace, read/write tokens, and a ledger key.",
      77,
    );
  }
  const key = rawKey ? parseStateLedgerKey(rawKey) : deriveStateLedgerKeyFromStatusKeyring(rawKeyring);
  const transport = createGithubContentsTransport({
    repository: namespace,
    branch: process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH,
    readToken,
    ...(writeToken ? { writeToken } : {}),
    apiUrl: process.env.GITHUB_API_URL,
  });
  return new StateLedgerStore({ key, namespace, transport });
}

export function createToolchainDiscoveryStateStore(): StateLedgerStore | null {
  return createToolchainDiscoveryStore(false);
}

export function createToolchainDiscoveryReadStore(): StateLedgerStore | null {
  return createToolchainDiscoveryStore(true);
}

export async function persistToolchainDiscoveryDedupe(
  store: StateLedgerStore,
  report: ToolchainReleaseReport,
  now: string,
): Promise<"updated" | "unchanged"> {
  const hasEntries = report.observations.some(
    (observation) => observation.decision === "candidate" && observation.candidate_id !== null,
  ) || report.failures.length > 0 || report.security_checks.some((check) => check.advisory_ids.length > 0);
  if (!hasEntries) return "unchanged";

  const result = await store.update(
    shard,
    (current) =>
      recordToolchainDiscoveryDedupe(
        current ?? createEmptyLedger(shard, now),
        report,
        now,
      ),
    "Record central toolchain discovery dedupe",
  );
  return result.written ? "updated" : "unchanged";
}
