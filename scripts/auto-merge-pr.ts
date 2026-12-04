import { assertOrdinaryDevelopmentTarget, readBranchPolicy } from "./branch-publication-policy.ts";
import { defaultControlRepository, type JsonReader } from "./ci-evidence.ts";
import {
  nextGovernanceReceipt,
  type PrCiScope,
  prCiScopeDescription,
  readCurrentPrCiScope,
} from "./ci-scope-receipt.ts";
import { getGithubJson, getJsonString, isJsonRecord, runGithubCli } from "./github-api.ts";
import {
  gateContextsForBranch,
  loadGateContract,
  requiredGateContexts,
} from "./governance-gate-contract.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { squashManagedPull } from "./managed-pr-squash.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { isReservedMergeSourceRef } from "./resolve-pr-facts.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { latestAttestedStatus, originalStatusDescription } from "./status-attestation.ts";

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
  targetBranch: "main" | "next",
  scope?: PrCiScope
): void {
  const contexts = gateContextsForBranch(gateContract, targetBranch);
  const required = requiredGateContexts(gateContract, targetBranch);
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
      const expected =
        targetBranch === "next" && scope
          ? nextGovernanceReceipt(scope, prTitleFingerprint(title))
          : `title-sha256=${prTitleFingerprint(title)} `;
      if (
        !title ||
        (targetBranch === "next" ? description !== expected : !description.startsWith(expected))
      ) {
        throw new CliError(
          `Automatic merge refused: ${context} was not validated for the current PR title.`,
          75
        );
      }
    }
    if (
      targetBranch === "next" &&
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
  controlRepository = defaultControlRepository,
  targetBranch: "main" | "next" = "main",
  scope?: PrCiScope
): void {
  if (
    !REPOSITORY.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !SHA.test(headSha) ||
    !SHA.test(baseSha) ||
    !isTrustedControlRunUrl(governanceRunUrl, controlRepository) ||
    (targetBranch === "next" &&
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
    (targetBranch === "next" && getJsonString(head.repo, "full_name") !== repository)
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
  targetBranch = "main"
): boolean {
  if (!isJsonRecord(pull) || pull.mergeable_state !== "behind") return false;
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const headRepo = isJsonRecord(head.repo) ? head.repo : {};
  const baseRepo = isJsonRecord(base.repo) ? base.repo : {};
  return (
    !isReservedMergeSourceRef(getJsonString(head, "ref")) &&
    targetBranch === "main" &&
    getJsonString(base, "ref") === targetBranch &&
    getJsonString(headRepo, "full_name") === repository &&
    getJsonString(baseRepo, "full_name") === repository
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
    getJsonString(base, "ref") !== "main" ||
    !SHA.test(currentBaseSha) ||
    currentBaseSha === baseSha
  ) {
    return false;
  }
  // Signed current-head security/governance/CI proof is still required even
  // for this non-merge branch refresh. No stale result can authorize a merge.
  assertSignedMergeGates(pull, statuses, repository, headSha, governanceRunUrl, "main");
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
  targetBranch: "main" | "next" = "main",
  scope?: PrCiScope
): boolean {
  if (
    !REPOSITORY.test(repository) ||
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
    (targetBranch === "next" &&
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
  for (const context of requiredGateContexts(gateContract, targetBranch)) {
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
    targetBranch?: "main" | "next";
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
        identity.targetBranch ?? "main",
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

export function isOpenDraftPull(pull: unknown, prNumber: number): boolean {
  return (
    isJsonRecord(pull) &&
    pull.state === "open" &&
    pull.merged === false &&
    pull.draft === true &&
    pull.number === prNumber
  );
}

/** Final write admission: a signed head alone is never sufficient for a new merge. */
export async function assertCurrentMergeCiScope(
  reader: JsonReader,
  statuses: unknown,
  repository: string,
  prNumber: number,
  headSha: string,
  baseSha: string,
  targetBranch: "main" | "next" = "main"
): Promise<void> {
  const scope = await readCurrentPrCiScope(reader, repository, prNumber, headSha, targetBranch);
  const status = latestAttestedStatus(statuses, {
    repository,
    sha: headSha,
    context: gateContextsForBranch(gateContract, targetBranch).ci_evidence,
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

async function main(): Promise<void> {
  const [repository = "", number = "", headSha = "", baseSha = "", governanceRunUrl = ""] =
    process.argv.slice(2);
  const readToken = process.env.AW_MERGE_READ_TOKEN ?? "";
  const writeToken = process.env.AW_MERGE_WRITE_TOKEN ?? "";
  const targetBranch = process.env.AW_PR_TARGET_BRANCH ?? "main";
  if (process.argv.length !== 7 || !readToken || !writeToken || !/^[1-9]\d*$/.test(number)) {
    throw new CliError(
      "Usage: auto-merge-pr.ts <repo> <number> <head-sha> <base-sha> <governance-run-url> (scoped read/write tokens required)",
      64
    );
  }
  if (targetBranch !== "main" && targetBranch !== "next") {
    throw new CliError("Automatic merge target must be main or next.", 64);
  }
  const pullPath = `repos/${repository}/pulls/${number}`;
  const pull = await getGithubJson(pullPath, readToken);
  // The PR may have become Draft after the workflow eligibility check.
  // Respect that transition before fetching proof or attempting any write.
  if (isOpenDraftPull(pull, Number(number))) {
    console.log(`Skipped automatic merge for Draft PR: ${repository}#${number}.`);
    return;
  }
  const statuses = await getGithubJson(`repos/${repository}/commits/${headSha}/status`, readToken);
  // A competing GitHub auto-merge may have finished between the signed gate
  // publication and this job; the exact approved head still must be proven.
  if (
    targetBranch === "main" &&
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
    targetBranch === "next"
      ? await readCurrentPrCiScope(
          { get: (path) => getGithubJson(path, readToken) },
          repository,
          Number(number),
          headSha,
          targetBranch
        )
      : undefined;
  if (targetBranch === "next" && (!scope || scope.baseSha !== baseSha)) {
    throw new CliError("Next merge admission requires the exact current CI snapshot.", 75);
  }
  await assertOrdinaryDevelopmentTarget(
    (path) => getGithubJson(path, readToken),
    repository,
    targetBranch,
    readBranchPolicy()
  );
  const advancedBaseNeedsRefresh =
    targetBranch === "main" &&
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
  await assertOrdinaryDevelopmentTarget(
    (path) => getGithubJson(path, readToken),
    repository,
    targetBranch,
    readBranchPolicy()
  );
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
