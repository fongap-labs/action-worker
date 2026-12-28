import {
  assertOrdinaryTarget,
  defaultBranch,
  governedBranch,
  readBranchPolicy,
} from "./branch-publication-policy.ts";
import { defaultControlRepository, type JsonReader } from "./ci-evidence.ts";
import {
  type PrCiScope,
  prCiScopeDescription,
  readCurrentPrCiScope,
} from "./ci-scope-receipt.ts";
import { requireToken } from "./control-token.ts";
import { getGithubJson, getJsonString, isJsonRecord, runGithubCli } from "./github-api.ts";
import {
  gateContextsForBranch,
  loadGateContract,
  requiredGateContexts,
} from "./governance-gate-contract.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { isPullMergeQueueEnabled, squashManagedPull } from "./managed-pr-squash.ts";
import { isApprovedPrivateCiCallerBootstrapPull } from "./private-ci-evidence.ts";
import { enqueueVerifiedQueue } from "./merge-queue-execution.ts";
import { verifyReusablePrCiForQueue } from "./merge-group-evidence.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { hasRepositoryCapability, readRepositoryPolicyText } from "./repository-policy.ts";
import { isReservedMergeSourceRef } from "./resolve-pr-facts.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import {
  latestAttestedStatus,
  originalStatusDescription,
  signedStatusDescription,
} from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const gateContract = loadGateContract();

function isTrustedControlRunUrl(value: string, controlRepository: string): boolean {
  if (!REPOSITORY.test(controlRepository)) return false;
  const prefix = "https://github.com/" + controlRepository + "/actions/runs/";
  return value.startsWith(prefix) && /^[1-9]\d*$/.test(value.slice(prefix.length));
}

// All paths use the same cryptographically attested current-head and title checks.
// GitHub changes the observed base SHA after a PR merges; only the *open* path
// requires the original base SHA, while completed merges verify the exact head
// and completed merge identity without trusting that mutable field.
function assertSignedMergeGates(
  pull: Record<string, unknown>,
  statuses: unknown,
  repository: string,
  headSha: string,
  governanceRunUrl: string,
  targetBranch: string,
  scope?: PrCiScope
): void {
  const target = governedBranch(repository, targetBranch);
  if (!target) {
    throw new CliError("Automatic merge target branch is not governed.", 64);
  }
  const contexts = gateContextsForBranch(gateContract, repository, targetBranch);
  const required = requiredGateContexts(gateContract, repository, targetBranch);
  for (const context of required) {
    const status = latestAttestedStatus(statuses, { repository, sha: headSha, context });
    if (status?.state !== "success") {
      throw new CliError(
        `Automatic merge refused: ${context} lacks a current-head signed success.`,
        75
      );
    }
    if (context === contexts.pr_governance || context === contexts.merge_validation) {
      const title = getJsonString(pull, "title");
      const description = originalStatusDescription(status);
      const expected = `title-sha256=${prTitleFingerprint(title)} `;
      if (!title || !description.startsWith(expected)) {
        throw new CliError(
          `Automatic merge refused: ${context} was not validated for the current PR title.`,
          75
        );
      }
    }
    if (
      !target.isDefault &&
      context === contexts.ci_evidence &&
      (!scope || originalStatusDescription(status) !== prCiScopeDescription(scope))
    ) {
      throw new CliError(
        "Automatic merge refused: Next CI Evidence does not attest the exact PR snapshot.",
        75
      );
    }
    if (
      context !== contexts.ci_evidence &&
      getJsonString(status, "target_url") !== governanceRunUrl
    ) {
      throw new CliError(
        `Automatic merge refused: ${context} belongs to another governance run.`,
        75
      );
    }
  }
}

// A completed advisory AI review is never part of merge admission. Only the
// current-head, cryptographically attested deterministic gates can authorize it.
export function assertReadyForAutomaticMerge(
  pull: unknown,
  statuses: unknown,
  repository: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  governanceRunUrl: string,
  controlRepository: string,
  targetBranch: string,
  scope?: PrCiScope
): void {
  const target = governedBranch(repository, targetBranch);
  if (
    !REPOSITORY.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha) ||
    !isTrustedControlRunUrl(governanceRunUrl, controlRepository) ||
    !target ||
    (!target.isDefault &&
      (!scope ||
        scope.repository !== repository ||
        scope.prNumber !== prNumber ||
        scope.targetBranch !== targetBranch ||
        scope.baseSha !== baseSha ||
        scope.headSha !== headSha ||
        !SHA.test(scope.mergeSha)))
  ) {
    throw new CliError("Invalid immutable automatic-merge identity.", 64);
  }
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    pull.merged === true ||
    pull.draft !== false ||
    pull.number !== prNumber
  ) {
    throw new CliError("Automatic merge requires the exact open, non-draft pull request.", 75);
  }
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const base = isJsonRecord(pull.base) ? pull.base : {};
  if (
    getJsonString(head, "sha") !== headSha ||
    getJsonString(base, "sha") !== baseSha ||
    getJsonString(base, "ref") !== targetBranch ||
    (!target.isDefault && getJsonString(head.repo, "full_name") !== repository)
  ) {
    throw new CliError("Pull request head or base changed since central CI; revalidate first.", 75);
  }
  if (isReservedMergeSourceRef(getJsonString(head, "ref"))) {
    throw new CliError("Managed branch transfer requires separate human authorization.", 75);
  }
  assertSignedMergeGates(
    pull,
    statuses,
    repository,
    headSha,
    governanceRunUrl,
    targetBranch,
    scope
  );
}

export function mustRefreshBehindBranch(
  pull: unknown,
  repository: string,
  targetBranch = defaultBranch(repository)
): boolean {
  if (!isJsonRecord(pull) || pull.mergeable_state !== "behind") return false;
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const headRepo = isJsonRecord(head.repo) ? head.repo : {};
  const baseRepo = isJsonRecord(base.repo) ? base.repo : {};
  return (
    !isReservedMergeSourceRef(getJsonString(head, "ref")) &&
    governedBranch(repository, targetBranch) !== undefined &&
    getJsonString(base, "ref") === targetBranch &&
    getJsonString(headRepo, "full_name") === repository &&
    getJsonString(baseRepo, "full_name") === repository
  );
}

/**
 * A base advance after CI invalidates the validated snapshot even when GitHub has not
 * computed "behind" yet (mergeable_state may be null/unknown). Refreshing the unchanged
 * head is a guarded branch update, never a merge of old CI.
 */
export function mustRefreshAdvancedBase(
  pull: unknown,
  headSha: string,
  baseSha: string,
  targetBranch: string
): boolean {
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    pull.merged !== false ||
    pull.draft !== false ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha)
  ) {
    return false;
  }
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const base = isJsonRecord(pull.base) ? pull.base : {};
  return (
    getJsonString(head, "sha") === headSha &&
    getJsonString(base, "ref") === targetBranch &&
    getJsonString(base, "sha") !== baseSha &&
    !isReservedMergeSourceRef(getJsonString(head, "ref"))
  );
}

/**
 * A base advance after CI may turn a previously approved PR into "behind".
 * This authorizes only a guarded update-branch write, never a merge of old CI.
 * The resulting new head must go through CI and governance again.
 */
export function authorizeAdvancedBaseRefresh(
  pull: unknown,
  statuses: unknown,
  repository: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  governanceRunUrl: string,
  controlRepository = defaultControlRepository
): boolean {
  if (
    !REPOSITORY.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha) ||
    !isTrustedControlRunUrl(governanceRunUrl, controlRepository) ||
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    pull.merged !== false ||
    pull.draft !== false ||
    pull.number !== prNumber ||
    !mustRefreshBehindBranch(pull, repository)
  ) {
    return false;
  }
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const currentBaseSha = getJsonString(base, "sha");
  if (
    getJsonString(head, "sha") !== headSha ||
    getJsonString(base, "ref") !== defaultBranch(repository) ||
    !SHA.test(currentBaseSha) ||
    currentBaseSha === baseSha
  ) {
    return false;
  }
  // Signed current-head security/governance/CI proof is still required even
  // for this non-merge branch refresh. No stale result can authorize a merge.
  assertSignedMergeGates(
    pull,
    statuses,
    repository,
    headSha,
    governanceRunUrl,
    defaultBranch(repository)
  );
  return true;
}

// A second merge attempt can race with a GitHub auto-merge already approved
// for the same immutable head. A complete, exact signed-gate match is required
// before treating this as an idempotent success.
export function isApprovedCompletedMerge(
  pull: unknown,
  statuses: unknown,
  repository: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  governanceRunUrl: string,
  controlRepository = defaultControlRepository,
  targetBranch = defaultBranch(repository),
  scope?: PrCiScope
): boolean {
  const target = governedBranch(repository, targetBranch);
  if (
    !REPOSITORY.test(repository) ||
    !target ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha) ||
    !isTrustedControlRunUrl(governanceRunUrl, controlRepository) ||
    !isJsonRecord(pull) ||
    pull.state !== "closed" ||
    pull.merged !== true ||
    pull.number !== prNumber ||
    !SHA.test(getJsonString(pull, "merge_commit_sha")) ||
    getJsonString(pull.head, "sha") !== headSha ||
    isReservedMergeSourceRef(getJsonString(pull.head, "ref")) ||
    getJsonString(pull.base, "ref") !== targetBranch ||
    (!target.isDefault &&
      (!scope ||
        scope.repository !== repository ||
        scope.prNumber !== prNumber ||
        scope.targetBranch !== targetBranch ||
        scope.baseSha !== baseSha ||
        scope.headSha !== headSha ||
        !SHA.test(scope.mergeSha) ||
        getJsonString(isJsonRecord(pull.head) ? pull.head.repo : undefined, "full_name") !==
          repository))
  ) {
    return false;
  }
  const mergedAt = Date.parse(getJsonString(pull, "merged_at"));
  if (!Number.isFinite(mergedAt)) return false;
  // A completed PR exposes today's main tip as base.sha, not necessarily the
  // original immutable base used by this run. Require the exact signed head,
  // merge identity, and all approvals *before* the merge instead.
  for (const context of requiredGateContexts(gateContract, repository, targetBranch)) {
    const status = latestAttestedStatus(statuses, { repository, sha: headSha, context });
    const approvedAt = Date.parse(getJsonString(status, "created_at"));
    if (!Number.isFinite(approvedAt) || approvedAt > mergedAt) return false;
  }
  try {
    assertSignedMergeGates(
      pull,
      statuses,
      repository,
      headSha,
      governanceRunUrl,
      targetBranch,
      scope
    );
    return true;
  } catch {
    return false;
  }
}

// GitHub may briefly return the pre-merge PR snapshot after an external merge
// has completed. A single immediate read can misclassify that expected race as
// an unauthorized merge and poison Main Write Guard for subsequent main writes.
// Poll only after our merge command fails; never retry the merge write itself.
// A successful read must still prove the immutable head and all signed gates.
export async function waitForApprovedCompletedMerge(
  readPull: () => Promise<unknown>,
  statuses: unknown,
  identity: {
    repository: string;
    prNumber: number;
    headSha: string;
    baseSha: string;
    governanceRunUrl: string;
    controlRepository?: string;
    targetBranch?: string;
    scope?: PrCiScope;
  },
  wait: (milliseconds: number) => Promise<void> = sleep,
  maxChecks = 5
): Promise<boolean> {
  if (!Number.isSafeInteger(maxChecks) || maxChecks < 1 || maxChecks > 5) {
    throw new CliError("Invalid bounded concurrent-merge verification attempts.", 64);
  }
  for (let check = 0; check < maxChecks; check += 1) {
    if (check > 0) await wait(1_000);
    const pull = await readPull();
    if (
      isApprovedCompletedMerge(
        pull,
        statuses,
        identity.repository,
        identity.prNumber,
        identity.headSha,
        identity.baseSha,
        identity.governanceRunUrl,
        identity.controlRepository,
        identity.targetBranch ?? defaultBranch(identity.repository),
        identity.scope
      )
    ) {
      return true;
    }
    // A completed but different merge is not an eventually consistent open
    // snapshot. Stop immediately rather than treating it as a timing race.
    if (isJsonRecord(pull) && pull.state === "closed") return false;
  }
  return false;
}

/**
 * An independent operational callback can arrive after a non-default PR was
 * already squashed by GitHub. This is a read-only no-op, not merge admission
 * or a fresh CI verdict. Require the exact PR identity, actual squash tree,
 * original base parent and reachability on its governed target branch.
 */
export async function resolveCompletedMergeNoop(
  reader: JsonReader,
  pull: unknown,
  identity: {
    repository: string;
    prNumber: number;
    headSha: string;
    baseSha: string;
    governanceRunUrl: string;
    targetBranch: string;
  }
): Promise<"SKIPPED_ALREADY_MERGED" | undefined> {
  const { repository, prNumber, headSha, baseSha, governanceRunUrl, targetBranch } = identity;
  const target = governedBranch(repository, targetBranch);
  if (
    !target ||
    target.isDefault ||
    !REPOSITORY.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha) ||
    !isTrustedControlRunUrl(governanceRunUrl, defaultControlRepository) ||
    !isJsonRecord(pull) ||
    pull.state !== "closed" ||
    pull.merged !== true ||
    pull.number !== prNumber ||
    !Number.isFinite(Date.parse(getJsonString(pull, "merged_at"))) ||
    !isJsonRecord(pull.head) ||
    !isJsonRecord(pull.base) ||
    getJsonString(pull.head, "sha") !== headSha ||
    getJsonString(pull.head.repo, "full_name") !== repository ||
    !getJsonString(pull.head, "ref") ||
    isReservedMergeSourceRef(getJsonString(pull.head, "ref")) ||
    getJsonString(pull.base, "sha") !== baseSha ||
    getJsonString(pull.base, "ref") !== targetBranch ||
    getJsonString(pull.base.repo, "full_name") !== repository
  ) {
    return undefined;
  }
  const mergeSha = getJsonString(pull, "merge_commit_sha");
  if (!SHA.test(mergeSha) || [headSha, baseSha].includes(mergeSha)) return undefined;

  const prefix = `repos/${repository}`;
  const [merge, head, branch] = await Promise.all([
    reader.get(`${prefix}/git/commits/${mergeSha}`),
    reader.get(`${prefix}/git/commits/${headSha}`),
    reader.get(`${prefix}/branches/${encodeURIComponent(targetBranch)}`),
  ]);
  if (
    !isJsonRecord(merge) ||
    !isJsonRecord(head) ||
    !isJsonRecord(branch) ||
    getJsonString(merge, "sha") !== mergeSha ||
    getJsonString(head, "sha") !== headSha ||
    getJsonString(branch, "name") !== targetBranch ||
    !Array.isArray(merge.parents) ||
    merge.parents.length !== 1 ||
    getJsonString(merge.parents[0], "sha") !== baseSha ||
    !SHA.test(getJsonString(merge.tree, "sha")) ||
    getJsonString(merge.tree, "sha") !== getJsonString(head.tree, "sha")
  ) {
    return undefined;
  }
  const branchSha = getJsonString(branch.commit, "sha");
  if (!SHA.test(branchSha)) return undefined;
  if (branchSha !== mergeSha) {
    const relation = await reader.get(`${prefix}/compare/${mergeSha}...${branchSha}`);
    if (
      !isJsonRecord(relation) ||
      relation.status !== "ahead" ||
      getJsonString(relation.base_commit, "sha") !== mergeSha ||
      getJsonString(relation.merge_base_commit, "sha") !== mergeSha
    ) {
      return undefined;
    }
  }
  return "SKIPPED_ALREADY_MERGED";
}

export function isOpenDraftPull(pull: unknown, prNumber: number): boolean {
  return (
    isJsonRecord(pull) &&
    pull.state === "open" &&
    pull.merged === false &&
    pull.draft === true &&
    pull.number === prNumber
  );
}

export type NativeAutoMergeArm = "armed" | "already-armed" | "already-merged" | "unsupported";

const AUTO_MERGE_MUTATION =
  "mutation($id:ID!,$method:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method}){pullRequest{number}}}";

/**
 * Arms GitHub's server-side auto-merge so the merge survives API quota
 * exhaustion: GitHub performs it once the required checks pass. The exact head
 * is still enforced by the required signed gate on that head. A completed or
 * already-armed request is reported without another write.
 */
export async function armNativeAutoMerge(
  pull: unknown,
  run: (args: readonly string[], token: string) => Promise<string>,
  token: string,
  readPull: () => Promise<unknown>
): Promise<NativeAutoMergeArm> {
  if (!isJsonRecord(pull)) return "unsupported";
  if (pull.merged === true) return "already-merged";
  const nodeId = getJsonString(pull, "node_id");
  if (!/^PR_[A-Za-z0-9_]+$/.test(nodeId)) return "unsupported";
  if (pull.auto_merge !== null && pull.auto_merge !== undefined) return "already-armed";
  try {
    await run(
      [
        "api",
        "graphql",
        "-f",
        `query=${AUTO_MERGE_MUTATION}`,
        "-f",
        `id=${nodeId}`,
        "-f",
        "method=SQUASH",
      ],
      token
    );
    return "armed";
  } catch (error) {
    const latest = await readPull();
    if (isJsonRecord(latest) && latest.merged === true) return "already-merged";
    if (isJsonRecord(latest) && latest.auto_merge !== null && latest.auto_merge !== undefined) {
      return "already-armed";
    }
    if (error instanceof Error && /rate limit|abuse detection/i.test(error.message)) {
      throw new CliError(`Native auto-merge could not be armed: ${error.message}`, 75);
    }
    return "unsupported";
  }
}

/** Final write admission: a signed head alone is never sufficient for a new merge. */
export async function assertCurrentMergeCiScope(
  reader: JsonReader,
  statuses: unknown,
  repository: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  targetBranch = defaultBranch(repository)
): Promise<void> {
  const scope = await readCurrentPrCiScope(reader, repository, prNumber, headSha, targetBranch);
  const status = latestAttestedStatus(statuses, {
    repository,
    sha: headSha,
    context: gateContextsForBranch(gateContract, repository, targetBranch).ci_evidence,
  });
  if (
    !scope ||
    scope.baseSha !== baseSha ||
    status?.state !== "success" ||
    originalStatusDescription(status) !== prCiScopeDescription(scope)
  ) {
    throw new CliError("Automatic merge refused: CI snapshot scope changed; revalidate first.", 75);
  }
}

/**
 * Ordinary targets need no API read for stable branches. Only a rejected
 * ordinary target needs the approved-bootstrap probe, so checking the probe
 * first burned several requests on every merge in the control repository.
 */
export async function verifyAutomaticMergeTarget(
  repository: string,
  targetBranch: string,
  get: (path: string) => Promise<unknown>,
  approvedBootstrap: () => Promise<boolean>
): Promise<"ordinary" | "approved-bootstrap"> {
  try {
    await assertOrdinaryTarget(get, repository, targetBranch, readBranchPolicy());
    return "ordinary";
  } catch (error) {
    if (await approvedBootstrap()) return "approved-bootstrap";
    throw error;
  }
}

/** Central policy selects the queue; until central settings enable it, live protection decides. */
async function usesMergeQueue(
  pull: unknown,
  repository: string,
  readToken: string,
  targetBranch: string
): Promise<boolean> {
  if (repository === defaultControlRepository) return false;
  const grants: unknown = JSON.parse(readRepositoryPolicyText());
  if (!hasRepositoryCapability(repository, grants, "merge-queue")) return false;
  if (!(await isPullMergeQueueEnabled(getJsonString(pull, "node_id"), readToken))) {
    console.warn(
      `::warning::The ${targetBranch} merge queue is not live yet; using the protected direct squash merge.`
    );
    return false;
  }
  return true;
}

/**
 * The queue merges a combined commit, so its gate is released only while the current PR head
 * still carries every signed approval and central CI attests the exact queued snapshot.
 */
async function enqueueThroughQueue(
  reader: JsonReader,
  identity: {
    repository: string;
    prNumber: number;
    headSha: string;
    baseSha: string;
    governanceRunUrl: string;
    targetBranch: string;
  },
  writeToken: string
): Promise<void> {
  const { repository, prNumber, headSha, baseSha, governanceRunUrl, targetBranch } = identity;
  const statusPath = `repos/${repository}/commits/${headSha}/status`;
  const readApproved = async (): Promise<PrCiScope> => {
    const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
    const statuses = await reader.get(statusPath);
    const scope = await readCurrentPrCiScope(reader, repository, prNumber, headSha, targetBranch);
    if (!scope || scope.baseSha !== baseSha) {
      throw new CliError("Merge queue requires the exact current CI snapshot.", 75);
    }
    assertReadyForAutomaticMerge(
      pull,
      statuses,
      repository,
      prNumber,
      headSha,
      baseSha,
      governanceRunUrl,
      defaultControlRepository,
      targetBranch,
      scope
    );
    await assertCurrentMergeCiScope(
      reader,
      statuses,
      repository,
      prNumber,
      headSha,
      baseSha,
      targetBranch
    );
    return scope;
  };
  const approved = await readApproved();
  const requireCurrent = async (): Promise<PrCiScope> => {
    const current = await readApproved();
    if (prCiScopeDescription(current) !== prCiScopeDescription(approved)) {
      throw new CliError("The pull request snapshot changed while it was queued.", 75);
    }
    return current;
  };
  await enqueueVerifiedQueue(reader, approved, writeToken, requireCurrent);
  // The central queue scan intentionally skips repeating CI for a queued tree
  // identical to verified PR CI. In that reusable path the merge gate must be
  // published here; otherwise no central merge-group run would be dispatched.
  const current = await requireCurrent();
  const reusable = await verifyReusablePrCiForQueue(reader, current, defaultControlRepository);
  if (!reusable) {
    console.log(
      `Enqueued ${repository}#${prNumber}; central CI will validate the merge group and publish its gate.`
    );
    return;
  }
  const context = gateContextsForBranch(gateContract, repository, targetBranch).merge_validation;
  const gate = latestAttestedStatus(await reader.get(statusPath), {
    repository,
    sha: headSha,
    context,
  });
  const description = originalStatusDescription(gate);
  if (gate?.state !== "success" || !description) {
    throw new CliError("Merge queue requires the current signed head gate.", 75);
  }
  const status = {
    repository,
    sha: reusable.headSha,
    state: "success" as const,
    context,
    description,
    targetUrl: governanceRunUrl,
  };
  await postGithubCommitStatus({
    ...status,
    token: requireToken("status"),
    description: signedStatusDescription(status),
  });
  console.log(
    `Published signed merge-group gate for reusable CI tree ${repository}#${prNumber}@${reusable.headSha}.`
  );
}

async function main(): Promise<void> {
  const [repository = "", number = "", headSha = "", baseSha = "", governanceRunUrl = ""] =
    process.argv.slice(2);
  const readToken = process.env.AW_MERGE_READ_TOKEN ?? "";
  const writeToken = process.env.AW_MERGE_WRITE_TOKEN ?? "";
  const targetBranch = process.env.AW_PR_TARGET_BRANCH ?? defaultBranch(repository);
  if (process.argv.length !== 7 || !readToken || !writeToken || !/^[1-9]\d*$/.test(number)) {
    throw new CliError(
      "Usage: auto-merge-pr.ts <repo> <number> <head-sha> <base-sha> <governance-run-url> (scoped read/write tokens required)",
      64
    );
  }
  const target = governedBranch(repository, targetBranch);
  if (!target) {
    throw new CliError("Automatic merge target branch is not governed.", 64);
  }
  const pullPath = `repos/${repository}/pulls/${number}`;
  const pull = await getGithubJson(pullPath, readToken);
  // The PR may have become Draft after the workflow eligibility check.
  // Respect that transition before fetching proof or attempting any write.
  if (isOpenDraftPull(pull, Number(number))) {
    console.log(`Skipped automatic merge for Draft PR: ${repository}#${number}.`);
    return;
  }
  const reader = { get: (path: string) => getGithubJson(path, readToken) };
  const completedNoop = await resolveCompletedMergeNoop(reader, pull, {
    repository,
    prNumber: Number(number),
    headSha,
    baseSha,
    governanceRunUrl,
    targetBranch,
  });
  if (completedNoop) {
    console.log(`${completedNoop}: ${repository}#${number}@${headSha}; operation already completed elsewhere, no merge write or new CI verdict.`);
    return;
  }
  const statuses = await getGithubJson(`repos/${repository}/commits/${headSha}/status`, readToken);
  // A competing GitHub auto-merge may have finished between the signed gate
  // publication and this job; the exact approved head still must be proven.
  if (
    target.isDefault &&
    isApprovedCompletedMerge(
      pull,
      statuses,
      repository,
      Number(number),
      headSha,
      baseSha,
      governanceRunUrl
    )
  ) {
    console.log(`Already merged exact CI-approved head: ${repository}#${number}@${headSha}.`);
    return;
  }
  const scope =
    !target.isDefault
      ? await readCurrentPrCiScope(
          { get: (path) => getGithubJson(path, readToken) },
          repository,
          Number(number),
          headSha,
          targetBranch
        )
      : undefined;
  if (!target.isDefault && (!scope || scope.baseSha !== baseSha)) {
    throw new CliError("Next merge admission requires the exact current CI snapshot.", 75);
  }
  const targetApproval = await verifyAutomaticMergeTarget(
    repository,
    targetBranch,
    (path) => getGithubJson(path, readToken),
    async () =>
      target.isDefault &&
      isApprovedPrivateCiCallerBootstrapPull(reader, repository, Number(number))
  );
  const callerBootstrap = targetApproval === "approved-bootstrap";
  const advancedBaseNeedsRefresh =
    target.isDefault &&
    authorizeAdvancedBaseRefresh(
      pull,
      statuses,
      repository,
      Number(number),
      headSha,
      baseSha,
      governanceRunUrl
    );
  // Refreshing a behind branch is not a merge, and does not reuse old-base CI.
  // When main advanced during CI, the old base no longer matches; require signed
  // evidence for the unchanged head before performing only the branch refresh.
  if (!advancedBaseNeedsRefresh) {
    assertReadyForAutomaticMerge(
      pull,
      statuses,
      repository,
      Number(number),
      headSha,
      baseSha,
      governanceRunUrl,
      defaultControlRepository,
      targetBranch,
      scope
    );
  }
  // A protected main may require this PR branch to include the current base.
  // GitHub's update-branch endpoint atomically checks the old head SHA; this
  // creates a new PR head and triggers fresh CI, rather than merging stale code.
  if (mustRefreshBehindBranch(pull, repository, targetBranch)) {
    await runGithubCli(
      [
        "api",
        "--method",
        "PUT",
        `repos/${repository}/pulls/${number}/update-branch`,
        "-f",
        `expected_head_sha=${headSha}`,
      ],
      writeToken
    );
    console.log(
      `Refreshed behind PR branch for ${repository}#${number}; awaiting fresh CI before merge.`
    );
    return;
  }
  // mergeable_state may still be unknown while the base has already advanced. A stale
  // snapshot must never be merged: refresh the unchanged head and let CI run again.
  const latestPull = await getGithubJson(pullPath, readToken);
  if (mustRefreshAdvancedBase(latestPull, headSha, baseSha, targetBranch)) {
    await runGithubCli(
      [
        "api",
        "--method",
        "PUT",
        `repos/${repository}/pulls/${number}/update-branch`,
        "-f",
        `expected_head_sha=${headSha}`,
      ],
      writeToken
    );
    console.log(
      `Base advanced for ${repository}#${number}; refreshed the unchanged head for fresh CI.`
    );
    return;
  }
  await assertCurrentMergeCiScope(
    { get: (path) => getGithubJson(path, readToken) },
    statuses,
    repository,
    Number(number),
    headSha,
    baseSha,
    targetBranch
  );
  // GitHub still applies protected branch rules. Matching the exact PR head
  // prevents a newer revision from being merged by this older governance run.
  if (!callerBootstrap) {
    await assertOrdinaryTarget(
      (path) => getGithubJson(path, readToken),
      repository,
      targetBranch,
      readBranchPolicy()
    );
  }
  if (await usesMergeQueue(pull, repository, readToken, targetBranch)) {
    await enqueueThroughQueue(
      reader,
      { repository, prNumber: Number(number), headSha, baseSha, governanceRunUrl, targetBranch },
      writeToken
    );
    console.log(
      `Enqueued CI-approved pull request ${repository}#${number}@${headSha}; the GitHub merge queue completes validation and merge.`
    );
    return;
  }
  // Arm server-side auto-merge before any direct merge attempt. If this run
  // then loses the API quota, GitHub still completes the merge once the
  // required checks pass; the armed request is the durable recovery marker.
  const autoMergePull = await getGithubJson(pullPath, readToken);
  const armed = await armNativeAutoMerge(
    autoMergePull,
    (args, token) => runGithubCli(args, token),
    writeToken,
    () => getGithubJson(pullPath, readToken)
  );
  if (armed === "already-merged") {
    if (
      !isApprovedCompletedMerge(
        autoMergePull,
        statuses,
        repository,
        Number(number),
        headSha,
        baseSha,
        governanceRunUrl,
        defaultControlRepository,
        targetBranch,
        scope
      )
    ) {
      throw new CliError(
        "Native auto-merge merged a revision that does not match the approved head.",
        75
      );
    }
    console.log(`Verified server-side merge: ${repository}#${number}@${headSha}.`);
    return;
  }
  if (armed === "armed" || armed === "already-armed") {
    if (
      await waitForApprovedCompletedMerge(
        () => getGithubJson(pullPath, readToken),
        statuses,
        {
          repository,
          prNumber: Number(number),
          headSha,
          baseSha,
          governanceRunUrl,
          targetBranch,
          scope,
        },
        sleep,
        3
      )
    ) {
      console.log(`Verified server-side merge: ${repository}#${number}@${headSha}.`);
      return;
    }
    console.log(
      `Armed GitHub native auto-merge for ${repository}#${number}; GitHub merges it when required checks pass.`
    );
    return;
  }
  try {
    await squashManagedPull(repository, Number(number), headSha, writeToken);
  } catch (error) {
    // Do not convert an ordinary merge failure into success. Only a separately
    // verified, already-completed merge of this exact approved PR head qualifies.
    if (
      !(await waitForApprovedCompletedMerge(() => getGithubJson(pullPath, readToken), statuses, {
        repository,
        prNumber: Number(number),
        headSha,
        baseSha,
        governanceRunUrl,
        targetBranch,
        scope,
      }))
    ) {
      throw error;
    }
    console.log(
      `Concurrent merge completed exact CI-approved head: ${repository}#${number}@${headSha}.`
    );
    return;
  }
  const after = await getGithubJson(pullPath, readToken);
  if (
    !isJsonRecord(after) ||
    after.merged !== true ||
    getJsonString(after.head, "sha") !== headSha ||
    getJsonString(after.base, "ref") !== targetBranch
  ) {
    throw new CliError("GitHub did not confirm the requested immutable-head merge.", 75);
  }
  console.log(`Verified CI-only squash merge: ${repository}#${number}@${headSha}.`);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
