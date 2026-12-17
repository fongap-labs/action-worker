import { hasVerifiedCiEvidence, hasVerifiedControlStatus, type JsonReader } from "./ci-evidence.ts";
import {
  type MergeGroupSnapshot,
  parseManagedQueueHead,
  type PrCiScope,
  verifyMergeGroupSnapshot,
} from "./ci-scope-receipt.ts";
import { getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";

const shaPattern = /^[0-9a-f]{40}$/;

/** Queue refs GitHub currently holds for one PR; a ref name alone proves nothing. */
export async function listPullQueueRefs(
  reader: JsonReader,
  approved: PrCiScope
): Promise<MergeGroupSnapshot[]> {
  const prefix = `heads/gh-readonly-queue/${approved.targetBranch}/pr-${approved.prNumber}-`;
  const refs = await getGithubJsonIfExists(
    `repos/${approved.repository}/git/matching-refs/${prefix}`,
    (path) => reader.get(path)
  );
  if (!Array.isArray(refs)) return [];
  const groups: MergeGroupSnapshot[] = [];
  for (const item of refs) {
    if (!isJsonRecord(item)) continue;
    const headRef = getJsonString(item, "ref");
    const headSha = getJsonString(item.object, "sha");
    if (
      parseManagedQueueHead(headRef)?.target_branch !== approved.targetBranch ||
      !headRef.startsWith(`refs/${prefix}`) ||
      getJsonString(item.object, "type") !== "commit" ||
      !shaPattern.test(headSha)
    ) {
      continue;
    }
    groups.push({
      baseRef: `refs/heads/${approved.targetBranch}`,
      baseSha: approved.baseSha,
      headRef,
      headSha,
    });
  }
  return groups;
}

/**
 * A merge queue combined commit has the exact same tree as the already-verified PR merge snapshot.
 * When the PR head carries a verified CI Evidence status for that snapshot, the queue candidate is
 * already tested and does not need a second full CI run.
 */
export async function verifyReusablePrCiForQueue(
  reader: JsonReader,
  approved: PrCiScope,
  controlRepository: string
): Promise<MergeGroupSnapshot | undefined> {
  const groups = await listPullQueueRefs(reader, approved);
  if (groups.length === 0) return undefined;
  const headStatuses = await getGithubJsonIfExists(
    `repos/${approved.repository}/commits/${approved.headSha}/status`,
    (path) => reader.get(path)
  );
  if (headStatuses === undefined) return undefined;
  const verified = await hasVerifiedCiEvidence(reader, headStatuses, {
    controlRepository,
    targetRepository: approved.repository,
    targetSha: approved.headSha,
    expectedPrScope: approved,
    runAttempts: 1,
    retryDelayMs: 0,
  });
  if (!verified) return undefined;
  for (const group of groups) {
    if (await verifyMergeGroupSnapshot(reader, approved, group, async () => approved)) {
      return group;
    }
  }
  return undefined;
}

/** Cheap precheck: is there a queue-scoped success status without verifying the full snapshot? */
export async function queueEvidenceVerdictAvailable(
  reader: JsonReader,
  approved: PrCiScope
): Promise<boolean> {
  const context = gateContextsForBranch(loadGateContract(), approved.targetBranch).ci_evidence;
  for (const group of await listPullQueueRefs(reader, approved)) {
    const statuses = await getGithubJsonIfExists(
      `repos/${approved.repository}/commits/${group.headSha}/status`,
      (path) => reader.get(path)
    );
    if (statuses === undefined) continue;
    const entries =
      isJsonRecord(statuses) && Array.isArray(statuses.statuses) ? statuses.statuses : [];
    if (
      entries.some(
        (item) =>
          isJsonRecord(item) &&
          item.context === context &&
          item.state === "success" &&
          typeof item.description === "string" &&
          item.description.includes("queue-v1=")
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Central queue CI is accepted only for the combined commit GitHub still queues for this exact
 * approved PR snapshot, and only through CI Evidence bound to that queue scope.
 */
export async function verifyCentralMergeGroupEvidence(
  reader: JsonReader,
  approved: PrCiScope,
  controlRepository: string,
  readCurrent: () => Promise<PrCiScope | undefined>
): Promise<MergeGroupSnapshot | undefined> {
  const context = gateContextsForBranch(loadGateContract(), approved.targetBranch).ci_evidence;
  for (const group of await listPullQueueRefs(reader, approved)) {
    // A dequeued combined commit may vanish; a missing status list is simply no evidence.
    // Check for a queue-scoped success before expensive snapshot and run verification reads.
    const statuses = await getGithubJsonIfExists(
      `repos/${approved.repository}/commits/${group.headSha}/status`,
      (path) => reader.get(path)
    );
    if (statuses === undefined) continue;
    const entries =
      isJsonRecord(statuses) && Array.isArray(statuses.statuses) ? statuses.statuses : [];
    const queueReady = entries.some(
      (item) =>
        isJsonRecord(item) &&
        item.context === context &&
        item.state === "success" &&
        typeof item.description === "string" &&
        item.description.includes("queue-v1=")
    );
    if (!queueReady) continue;
    if (!(await verifyMergeGroupSnapshot(reader, approved, group, readCurrent, true))) continue;
    const verified = await hasVerifiedControlStatus(reader, statuses, context, {
      controlRepository,
      targetRepository: approved.repository,
      targetSha: group.headSha,
      expectedMergeGroupScope: {
        repository: approved.repository,
        targetBranch: approved.targetBranch,
        headRef: group.headRef,
        baseSha: group.baseSha,
        headSha: group.headSha,
      },
      runAttempts: 1,
    });
    if (verified) return group;
  }
  return undefined;
}
