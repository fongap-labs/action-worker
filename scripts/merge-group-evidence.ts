import {
  hasVerifiedControlStatus,
  trustedCiStatus,
  trustedControlRunId,
  type JsonReader,
} from "./ci-evidence.ts";
import {
  type MergeGroupCiScope,
  type MergeGroupSnapshot,
  mergeGroupCiScopeDescription,
  parseManagedQueueHead,
  type PrCiScope,
} from "./ci-scope-receipt.ts";
import { getGithubJsonIfExists, getJsonNumber, getJsonString, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { originalStatusDescription, statusRunAttempt } from "./status-attestation.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";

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
 * Native merge_group notifications and intake can request the same queue job.
 * Reuse only its already completed, identical execution scope, not a PR verdict
 * for a different commit or control checkout. Called after live queue validation
 * and under the existing repository/base/head workflow concurrency group.
 */
export async function hasCompletedQueueDelivery(
  reader: JsonReader,
  scope: MergeGroupCiScope,
  controlRepository: string,
  controlSha: string,
  currentRunId: number,
  statusResponse: unknown,
): Promise<boolean> {
  const identity = queueRefPattern.exec(scope.headRef);
  if (
    !identity || identity[1] !== scope.targetBranch || !shaPattern.test(controlSha) ||
    !Number.isSafeInteger(currentRunId) || currentRunId <= 0
  ) return false;
  const contexts = gateContextsForBranch(loadGateContract(), scope.repository, scope.targetBranch);
  const evidence = trustedCiStatus(statusResponse, contexts.ci_evidence, controlRepository);
  const gate = trustedCiStatus(statusResponse, contexts.merge_validation, controlRepository);
  const runUrl = getJsonString(evidence, "target_url");
  const runId = trustedControlRunId(runUrl, controlRepository);
  if (
    !runId || runId === currentRunId ||
    evidence?.state !== "success" || gate?.state !== "success" ||
    originalStatusDescription(evidence) !== mergeGroupCiScopeDescription(scope) ||
    getJsonString(gate, "target_url") !== runUrl
  ) return false;
  const run = await getGithubJsonIfExists(
    `repos/${controlRepository}/actions/runs/${runId}`,
    (path) => reader.get(path)
  );
  if (
    !isJsonRecord(run) || run.head_sha !== controlSha ||
    run.path !== ".github/workflows/central-ci-dispatch.yml" ||
    run.event !== "repository_dispatch" ||
    run.status !== "completed" || run.conclusion !== "success" ||
    statusRunAttempt(evidence) !== getJsonNumber(run, "run_attempt") ||
    statusRunAttempt(gate) !== getJsonNumber(run, "run_attempt")
  ) return false;
  const pull = await getGithubJsonIfExists(
    `repos/${scope.repository}/pulls/${identity[2]}`, (path) => reader.get(path)
  );
  if (
    !isJsonRecord(pull) || getJsonNumber(pull, "number") !== Number(identity[2]) ||
    pull.state !== "open" || pull.draft !== false || pull.merged === true ||
    getJsonString(pull.base, "ref") !== scope.targetBranch
  ) return false;
  const title = getJsonString(pull, "title");
  if (!title || originalStatusDescription(gate) !== `title-sha256=${prTitleFingerprint(title)}`) return false;
  if (!(await hasVerifiedControlStatus(reader, statusResponse, contexts.merge_validation, {
    controlRepository,
    targetRepository: scope.repository,
    targetSha: scope.headSha,
    workflowPaths: [".github/workflows/central-ci-dispatch.yml"],
    runAttempts: 1,
    retryDelayMs: 0
  }))) return false;
  // Re-read the live ref, branch ancestry, commit parents, signed CI scope and
  // successful publisher together. A queue rebuild invalidates this proof.
  const live = await verifyLiveQueuedMergeGroupEvidence(reader, {
    repository: scope.repository,
    targetBranch: scope.targetBranch,
    prNumber: Number(identity[2]),
    prHeadSha: getJsonString(pull.head, "sha"),
    baseSha: scope.baseSha,
    headSha: scope.headSha,
    mergeGroupRef: scope.headRef,
    controlRepository,
  });
  if (live?.targetUrl !== runUrl) return false;
  // A concurrent status update must not leave an obsolete result authoritative.
  const latest = await reader.get(`repos/${scope.repository}/commits/${scope.headSha}/status`);
  const latestRun = await getGithubJsonIfExists(
    `repos/${controlRepository}/actions/runs/${runId}`, (path) => reader.get(path)
  );
  return (
    isJsonRecord(latestRun) && latestRun.head_sha === controlSha &&
    latestRun.status === "completed" && latestRun.conclusion === "success" &&
    getJsonNumber(latestRun, "run_attempt") === getJsonNumber(run, "run_attempt") &&
    JSON.stringify(trustedCiStatus(latest, contexts.ci_evidence, controlRepository)) === JSON.stringify(evidence) &&
    JSON.stringify(trustedCiStatus(latest, contexts.merge_validation, controlRepository)) === JSON.stringify(gate)
  );
}
