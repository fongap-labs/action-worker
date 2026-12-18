import {
  hasVerifiedCiEvidence,
  hasVerifiedControlStatus,
  trustedCiStatus,
  type JsonReader,
} from "./ci-evidence.ts";
import {
  type MergeGroupCiScope,
  type MergeGroupSnapshot,
  mergeGroupCiScopeDescription,
  parseManagedQueueHead,
  type PrCiScope,
  verifyMergeGroupSnapshot,
} from "./ci-scope-receipt.ts";
import { getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { originalStatusDescription } from "./status-attestation.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const queueRefPattern =
  /^refs\/heads\/gh-readonly-queue\/([^/]+)\/pr-([1-9][0-9]*)-([0-9a-f]{40})$/;

export type LiveQueueGateEvidenceOptions = {
  repository: string;
  targetBranch: string;
  prNumber: number;
  prHeadSha: string;
  baseSha: string;
  headSha: string;
  mergeGroupRef: string;
  controlRepository: string;
  activeControlRunUrl?: string;
};

/**
 * Verify the exact live queue ref and combined commit, then accept only a signed
 * queue-scoped CI Evidence status on that commit. Non-reusable queue entries
 * (base advanced, or a combined multi-PR group) have no current PR snapshot
 * bound to the new base, so GitHub's live queue ref is the authority that the
 * tested commit is still queued for this PR.
 */
export async function verifyLiveQueuedMergeGroupEvidence(
  reader: JsonReader,
  options: LiveQueueGateEvidenceOptions
): Promise<{ targetUrl: string } | undefined> {
  const identity = queueRefPattern.exec(options.mergeGroupRef);
  if (
    !identity ||
    identity[1] !== options.targetBranch ||
    Number(identity[2]) !== options.prNumber ||
    !shaPattern.test(options.prHeadSha) ||
    !shaPattern.test(options.baseSha) ||
    !shaPattern.test(options.headSha) ||
    options.baseSha === options.headSha
  ) {
    return undefined;
  }
  const prefix = `repos/${options.repository}`;
  const refPath = `${prefix}/git/ref/${options.mergeGroupRef.slice("refs/".length)}`;
  const readLiveRef = async (): Promise<boolean> => {
    const ref = await getGithubJsonIfExists(refPath, (path) => reader.get(path));
    return (
      isJsonRecord(ref) &&
      ref.ref === options.mergeGroupRef &&
      getJsonString(ref.object, "type") === "commit" &&
      getJsonString(ref.object, "sha") === options.headSha
    );
  };
  if (!(await readLiveRef())) return undefined;
  const branchRef = await getGithubJsonIfExists(
    `${prefix}/git/ref/heads/${options.targetBranch}`,
    (path) => reader.get(path)
  );
  const branchHead = isJsonRecord(branchRef) ? getJsonString(branchRef.object, "sha") : "";
  if (!shaPattern.test(branchHead)) return undefined;
  if (branchHead !== options.baseSha) {
    // In a multi-PR merge queue group, base_sha may be the previous queue commit,
    // which must be built on top of the live target branch (branch head ancestor).
    const comparison = await getGithubJsonIfExists(
      `${prefix}/compare/${branchHead}...${options.baseSha}`,
      (path) => reader.get(path)
    );
    if (
      !isJsonRecord(comparison) ||
      comparison.status !== "ahead" ||
      getJsonString(comparison.merge_base_commit, "sha") !== branchHead
    ) {
      return undefined;
    }
  }
  const commit = await getGithubJsonIfExists(`${prefix}/git/commits/${options.headSha}`, (path) =>
    reader.get(path)
  );
  if (
    !isJsonRecord(commit) ||
    commit.sha !== options.headSha ||
    !Array.isArray(commit.parents) ||
    commit.parents.length < 1 ||
    commit.parents.length > 2
  ) {
    return undefined;
  }
  const firstParent = getJsonString(commit.parents[0], "sha");
  if (!shaPattern.test(firstParent)) return undefined;
  if (firstParent === options.baseSha) {
    if (
      commit.parents.length === 2 &&
      getJsonString(commit.parents[1], "sha") !== options.prHeadSha
    ) {
      return undefined;
    }
  } else {
    if (
      commit.parents.length !== 2 ||
      getJsonString(commit.parents[1], "sha") !== options.prHeadSha
    ) {
      return undefined;
    }
    const comparison = await getGithubJsonIfExists(
      `${prefix}/compare/${options.baseSha}...${firstParent}`,
      (path) => reader.get(path)
    );
    if (
      !isJsonRecord(comparison) ||
      comparison.status !== "ahead" ||
      getJsonString(comparison.merge_base_commit, "sha") !== options.baseSha
    ) {
      return undefined;
    }
  }
  if (!(await readLiveRef())) return undefined;
  const statuses = await getGithubJsonIfExists(
    `${prefix}/commits/${options.headSha}/status`,
    (path) => reader.get(path)
  );
  if (statuses === undefined) return undefined;
  const context = gateContextsForBranch(
    loadGateContract(),
    options.repository,
    options.targetBranch
  ).ci_evidence;
  const queueScope: MergeGroupCiScope = {
    repository: options.repository,
    targetBranch: options.targetBranch,
    headRef: options.mergeGroupRef,
    baseSha: options.baseSha,
    headSha: options.headSha,
  };
  const verified = await hasVerifiedControlStatus(reader, statuses, context, {
    controlRepository: options.controlRepository,
    targetRepository: options.repository,
    targetSha: options.headSha,
    expectedMergeGroupScope: queueScope,
    runAttempts: 1,
    retryDelayMs: 0,
    activeControlRunUrl: options.activeControlRunUrl,
  });
  if (!verified) return undefined;
  const status = trustedCiStatus(statuses, context, options.controlRepository);
  const targetUrl = getJsonString(status, "target_url");
  if (
    !targetUrl ||
    originalStatusDescription(status) !== mergeGroupCiScopeDescription(queueScope)
  ) {
    return undefined;
  }
  return { targetUrl };
}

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
  const context = gateContextsForBranch(
    loadGateContract(),
    approved.repository,
    approved.targetBranch
  ).ci_evidence;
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
  const context = gateContextsForBranch(
    loadGateContract(),
    approved.repository,
    approved.targetBranch
  ).ci_evidence;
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
