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
const shard = "toolchain-discovery";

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
    if (observation.decision !== "candidate" || observation.candidate_id === null) continue;
    const requestId = `toolchain:candidate:${observation.tool}:${observation.candidate_id}`;
    if (lookupDedupe(next, requestId, nowMs)) continue;
    next = recordDedupe(
      next,
      requestId,
      observation.candidate_id,
      new Date(nowMs + candidateRetentionMs).toISOString(),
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

export function createToolchainDiscoveryStateStore(): StateLedgerStore | null {
  const namespace = process.env.AW_STATE_NAMESPACE || process.env.GITHUB_REPOSITORY || "";
  const readToken = process.env.AW_STATE_READ_TOKEN ?? "";
  const writeToken = process.env.AW_STATE_WRITE_TOKEN ?? "";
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
  if (!repositoryPattern.test(namespace) || !readToken || !writeToken || (!rawKey && !rawKeyring)) {
    throw new CliError("Toolchain discovery state requires namespace, read/write tokens, and a ledger key.", 77);
  }
  const key = rawKey ? parseStateLedgerKey(rawKey) : deriveStateLedgerKeyFromStatusKeyring(rawKeyring);
  const transport = createGithubContentsTransport({
    repository: namespace,
    branch: process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH,
    readToken,
    writeToken,
    apiUrl: process.env.GITHUB_API_URL,
  });
  return new StateLedgerStore({ key, namespace, transport });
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
