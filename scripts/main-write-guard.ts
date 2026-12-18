import {
  completedPrRunReader,
  controlRepositoryOf,
  hasVerifiedCiEvidence,
  hasVerifiedControlStatus,
  mainWriteGuardWorkflowPaths,
  postMergeRemediationStatusPrefix,
  prGateWorkflowPaths,
  trustedControlRunId,
  type VerificationTrace,
  verificationRecorder,
} from "./ci-evidence.ts";
import { isDeltaCleanRootTarget, verifyDeltaCleanRootCommit } from "./delta-clean-root.ts";
import {
  type GithubReader,
  getJsonArray,
  getJsonString,
  isJsonRecord,
  type JsonRecord,
} from "./github-api.ts";
import type { MergeGroupCiScope } from "./ci-scope-receipt.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { assertNoOpenMainWriteIncidents } from "./main-write-incidents.ts";
import { defaultBranch, isGovernedBranch } from "./branch-publication-policy.ts";
import {
  managedBranchWriteContext,
  resolveManagedBranchMerge,
} from "./managed-branch-provenance.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { CliError } from "./runtime-command.ts";
import { latestAttestedStatus, originalStatusDescription } from "./status-attestation.ts";

export type MainWriteRequest = {
  schema_version: "1";
  request_id: string;
  repository: string;
  before_sha: string;
  head_sha: string;
  event: "push";
};

export type MainWriteProvenance = {
  repository: string;
  main_sha: string;
  pr_number: number;
  pr_head_sha: string;
  source?: "delta-clean-root";
};

/**
 * A valid status can be published before its Action Worker run finishes.
 * This is not yet trusted, but it is also not evidence of an untrusted write.
 */
export class MainWriteVerificationPendingError extends CliError {}

export function mainWriteEvidenceError(
  context: "PR Governance" | "CI Evidence" | "validate-merge",
  reason: string
): CliError {
  const message = `::error::Merged PR head has no successful Action Worker ${context} status (${reason}).`;
  return reason === "run-still-running"
    ? new MainWriteVerificationPendingError(message, 75)
    : new CliError(message, 65);
}

const requestPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;

function getControlRepository(): string {
  // The control plane runs this script, so the repository it runs in is the control repository.
  return controlRepositoryOf();
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return (
    actual.length === expected.length && actual.every((item, index) => item === expected[index])
  );
}

export function parseMainWriteRequest(value: unknown): MainWriteRequest {
  if (
    !isJsonRecord(value) ||
    !exactKeys(value, [
      "before_sha",
      "event",
      "head_sha",
      "repository",
      "request_id",
      "schema_version",
    ]) ||
    value.schema_version !== "1" ||
    typeof value.request_id !== "string" ||
    !requestPattern.test(value.request_id) ||
    typeof value.repository !== "string" ||
    !repositoryPattern.test(value.repository) ||
    typeof value.before_sha !== "string" ||
    !shaPattern.test(value.before_sha) ||
    typeof value.head_sha !== "string" ||
    !shaPattern.test(value.head_sha) ||
    value.event !== "push" ||
    value.before_sha === value.head_sha
  ) {
    throw new CliError("::error::Main write request is invalid.", 64);
  }
  return value as MainWriteRequest;
}

function appSlug(value: unknown): string {
  return isJsonRecord(value) ? getJsonString(value.app, "slug") : "";
}

/**
 * The run id of the workflow that is asking, when it runs inside GitHub Actions.
 */
function currentControlRunId(): number | null {
  const raw = process.env.GITHUB_RUN_ID ?? "";
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

/**
 * A gate status is only a claim: any account that can write commit statuses can name a run
 * that does not exist. The status counts only when the control repository really holds a
 * successful run of the workflow that publishes it, and the status was written while that run
 * was executing.
 *
 * A main write may be attested more than once (intake, central CI, a release, or the deploy
 * that is validating it). Attestations of an immutable main write are cumulative, so the
 * newest VERIFIED one wins: walk them newest first, skip the asking run's own attestation, and
 * accept the first one whose control run already ended successfully. A deploy attests its
 * source immediately before it validates it, so without this its own still-running status
 * would shadow an earlier completed attestation and every automatic deploy after a merge would
 * fail with "has not been attested yet".
 */
export async function hasVerifiedMainWriteGuard(
  reader: GithubReader,
  value: unknown,
  repository: string,
  sha: string,
  trace: VerificationTrace = () => undefined
): Promise<boolean> {
  const controlRepository = getControlRepository();
  const selfRunId = currentControlRunId();
  const context = managedBranchWriteContext(repository, defaultBranch(repository));
  const statuses = getJsonArray(value, "statuses")
    .filter(isJsonRecord)
    .filter((item) => getJsonString(item, "context") === context)
    .filter(
      (item) =>
        selfRunId === null ||
        trustedControlRunId(getJsonString(item, "target_url"), controlRepository) !== selfRunId
    )
    .sort(
      (left, right) =>
        Date.parse(getJsonString(right, "created_at")) -
        Date.parse(getJsonString(left, "created_at"))
    );
  for (const status of statuses) {
    // Post-merge repair changes the historical display status but never establishes source trust.
    if (originalStatusDescription(status).startsWith(postMergeRemediationStatusPrefix)) {
      trace("post-merge-remediation-not-source-proof", { repository, sha });
      continue;
    }
    if (
      await hasVerifiedControlStatus(reader, { statuses: [status] }, context, {
        controlRepository,
        targetRepository: repository,
        targetSha: sha,
        workflowPaths: mainWriteGuardWorkflowPaths,
        // The outer caller (assertTrustedMainWrite) owns the waiting window.
        runAttempts: 1,
        trace,
      })
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The combined status exposes only the newest status per context, so a later untrusted
 * "pending" write can hide an earlier successful governance attestation. Read the bounded
 * status history instead; every candidate is still verified before it can count.
 */
export async function commitStatusHistory(
  reader: Pick<GithubReader, "get">,
  repository: string,
  sha: string
): Promise<{ statuses: JsonRecord[] }> {
  const statuses: JsonRecord[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await reader.get(
      `repos/${repository}/commits/${sha}/statuses?per_page=100&page=${page}`
    );
    if (!Array.isArray(response)) {
      throw new CliError("::error::Invalid commit status history response.", 65);
    }
    statuses.push(...response.filter(isJsonRecord));
    if (response.length < 100) return { statuses };
  }
  throw new CliError("::error::Commit status history exceeded supported pagination.", 65);
}

async function requireCentralPrEvidence(
  reader: GithubReader,
  repository: string,
  prHeadSha: string
): Promise<void> {
  const status = await commitStatusHistory(reader, repository, prHeadSha);
  const controlRepository = getControlRepository();
  const runReader = completedPrRunReader(reader, controlRepository);
  const label = `${repository}@${prHeadSha.slice(0, 12)}`;
  const gateContexts = gateContextsForBranch(
    loadGateContract(),
    repository,
    defaultBranch(repository)
  );
  const governance = verificationRecorder(`PR Governance ${label}`);
  if (
    !(await hasVerifiedControlStatus(runReader, status, gateContexts.pr_governance, {
      controlRepository,
      targetRepository: repository,
      targetSha: prHeadSha,
      workflowPaths: prGateWorkflowPaths,
      trace: governance.trace,
    }))
  ) {
    throw mainWriteEvidenceError("PR Governance", governance.lastFailure());
  }
  const evidence = verificationRecorder(`CI Evidence ${label}`);
  if (
    !(await hasVerifiedCiEvidence(runReader, status, {
      controlRepository,
      targetRepository: repository,
      targetSha: prHeadSha,
      trace: evidence.trace,
    }))
  ) {
    throw mainWriteEvidenceError("CI Evidence", evidence.lastFailure());
  }
  const mergeGate = verificationRecorder(`validate-merge ${label}`);
  if (
    !(await hasVerifiedControlStatus(runReader, status, gateContexts.merge_validation, {
      controlRepository,
      targetRepository: repository,
      targetSha: prHeadSha,
      workflowPaths: prGateWorkflowPaths,
      trace: mergeGate.trace,
    }))
  ) {
    throw mainWriteEvidenceError("validate-merge", mergeGate.lastFailure());
  }
}

export async function hasVerifiedMergeQueueMainWrite(
  reader: Pick<GithubReader, "get">,
  repository: string,
  targetBranch: string,
  mainSha: string,
  commit: unknown,
  prNumber: number,
  prHeadSha: string
): Promise<boolean> {
  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  if (
    !isJsonRecord(pull) ||
    pull.state !== "closed" ||
    pull.merged !== true ||
    pull.number !== prNumber ||
    getJsonString(pull, "merge_commit_sha") !== mainSha ||
    getJsonString(isJsonRecord(pull.base) ? pull.base : null, "ref") !== targetBranch ||
    getJsonString(isJsonRecord(pull.head) ? pull.head : null, "sha") !== prHeadSha
  ) {
    return false;
  }
  const title = getJsonString(pull, "title");
  const parents =
    isJsonRecord(commit) && Array.isArray(commit.parents) ? commit.parents : [];
  const baseSha = getJsonString(parents[0], "sha");
  if (!title || !shaPattern.test(baseSha) || baseSha === mainSha) return false;
  const contexts = gateContextsForBranch(loadGateContract(), repository, targetBranch);
  const statusResponse = await reader.get(`repos/${repository}/commits/${mainSha}/status`);
  const queueScope: MergeGroupCiScope = {
    repository,
    targetBranch,
    headRef: `refs/heads/gh-readonly-queue/${targetBranch}/pr-${prNumber}-${baseSha}`,
    baseSha,
    headSha: mainSha,
  };
  // The merge queue merges exactly the combined commit whose queue-scoped CI and
  // signed gate passed. Require both signed statuses to attest that same commit.
  if (
    !(await hasVerifiedControlStatus(reader, statusResponse, contexts.ci_evidence, {
      controlRepository: getControlRepository(),
      targetRepository: repository,
      targetSha: mainSha,
      expectedMergeGroupScope: queueScope,
      runAttempts: 1,
      retryDelayMs: 0,
    }))
  ) {
    return false;
  }
  const gate = latestAttestedStatus(statusResponse, {
    repository,
    sha: mainSha,
    context: contexts.merge_validation,
  });
  if (
    !gate ||
    getJsonString(gate, "state") !== "success" ||
    trustedControlRunId(getJsonString(gate, "target_url"), getControlRepository()) === null
  ) {
    return false;
  }
  // The queue publisher may sign just the digest, with no display suffix.
  return originalStatusDescription(gate).split(" ", 1)[0] ===
    `title-sha256=${prTitleFingerprint(title)}`;
}

// A merged PR head can carry more than one validate-merge run: the push-triggered
// run is skipped, the pull_request run passes, and a re-run may still be in
// progress when main is updated. The gate passed if ANY run on this immutable head
// succeeded. A still-running run is pending, never an untrusted write: the merge
// can legitimately land before its own self-CI finishes.
async function requireLocalMergeCheck(
  reader: GithubReader,
  repository: string,
  prHeadSha: string
): Promise<void> {
  const checks: JsonRecord[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await reader.get(
      `repos/${repository}/commits/${prHeadSha}/check-runs?per_page=100&page=${page}`
    );
    const pageChecks = getJsonArray(response, "check_runs").filter(isJsonRecord);
    checks.push(...pageChecks);
    if (pageChecks.length < 100) break;
    if (page === 10) {
      throw new CliError("::error::PR head check-run search exceeded supported pagination.", 65);
    }
  }
  const mergeGates = checks.filter(
    (item) => getJsonString(item, "name") === "validate-merge" && appSlug(item) === "github-actions"
  );
  const mergeGatePassed = mergeGates.some(
    (item) =>
      getJsonString(item, "status") === "completed" &&
      getJsonString(item, "conclusion") === "success"
  );
  if (mergeGatePassed) return;
  const mergeGateRunning = mergeGates.some(
    (item) => getJsonString(item, "status") !== "completed" && getJsonString(item, "status") !== ""
  );
  if (mergeGateRunning) {
    throw new MainWriteVerificationPendingError(
      "::error::PR head has no successful local validate-merge check yet: validate-merge is still running.",
      75
    );
  }
  throw new CliError("::error::PR head has no successful local validate-merge check.", 65);
}

/** Immutable audit snapshot captured from one main-branch read; no CI/status evidence. */
export type MainWriteAuditSnapshot = Readonly<{
  repositoryValue: unknown;
  mainCommit: unknown;
}>;

export async function validateMainWriteProvenance(
  reader: GithubReader,
  repository: string,
  mainSha: string,
  isCentralStatusRequired: boolean,
  auditSnapshot?: MainWriteAuditSnapshot
): Promise<MainWriteProvenance> {
  if (!repositoryPattern.test(repository) || !shaPattern.test(mainSha)) {
    throw new CliError("::error::Main write provenance input is invalid.", 64);
  }

  const repositoryValue =
    auditSnapshot?.repositoryValue ?? (await reader.get(`repos/${repository}`));
  const defaultBranchName = getJsonString(repositoryValue, "default_branch");
  if (!isGovernedBranch(repository, defaultBranchName)) {
    throw new CliError(
      `::error::Managed repository default branch must be governed: ${repository}/${defaultBranchName}.`,
      65
    );
  }

  const commit =
    auditSnapshot?.mainCommit ?? (await reader.get(`repos/${repository}/commits/${mainSha}`));
  if (getJsonString(commit, "sha") !== mainSha) {
    throw new CliError("::error::Main write commit could not be resolved exactly.", 65);
  }

  // Exactly this deliberately recreated two-file root is a reviewed initialization,
  // not a merged PR or a general direct-write exception. Any other SHA still fails.
  if (isDeltaCleanRootTarget(repository, mainSha)) {
    if (!isJsonRecord(repositoryValue) || repositoryValue.private !== false) {
      throw new CliError(
        "::error::Delta clean-root exception requires a verified public repository.",
        65
      );
    }
    verifyDeltaCleanRootCommit(repository, mainSha, commit);
    return {
      repository,
      main_sha: mainSha,
      pr_number: 0,
      pr_head_sha: mainSha,
      source: "delta-clean-root",
    };
  }

  const {
    pr_number: prNumber,
    pr_head_sha: prHeadSha,
    managed_source: managedSource,
  } = await resolveManagedBranchMerge(reader, repository, defaultBranchName, mainSha, commit);

  if (managedSource) {
    throw new CliError("Invalid protected main transfer source.", 65);
  } else if (isCentralStatusRequired) {
    try {
      await requireCentralPrEvidence(reader, repository, prHeadSha);
    } catch (error) {
      // A merge-queue merge commits the combined queue commit itself; its PR head
      // gates may already be invalidated after the base advanced, while the signed
      // queue CI evidence and merge gate on the merged commit stay authoritative.
      if (
        !(await hasVerifiedMergeQueueMainWrite(
          reader,
          repository,
          defaultBranchName,
          mainSha,
          commit,
          prNumber,
          prHeadSha
        ))
      ) {
        throw error;
      }
    }
  } else {
    await requireLocalMergeCheck(reader, repository, prHeadSha);
  }

  return {
    repository,
    main_sha: mainSha,
    pr_number: prNumber,
    pr_head_sha: prHeadSha,
  };
}

export async function assertTrustedMainWrite(
  reader: GithubReader,
  repository: string,
  mainSha: string,
  isCentralStatusRequired = true
): Promise<MainWriteProvenance> {
  const provenance = await validateMainWriteProvenance(
    reader,
    repository,
    mainSha,
    isCentralStatusRequired
  );
  await assertNoOpenMainWriteIncidents(reader, repository);
  const label = `Main Write Guard ${repository}@${mainSha.slice(0, 12)}`;
  const guard = verificationRecorder(label);
  let observed: JsonRecord[] = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    // The combined status endpoint keeps only the newest status per context, so a deploy's own
    // attestation would hide every earlier one. The full list keeps them all.
    const status = {
      statuses: getJsonArray(
        await reader.get(`repos/${repository}/statuses/${mainSha}?per_page=100`)
      ),
    };
    if (await hasVerifiedMainWriteGuard(reader, status, repository, mainSha, guard.trace)) {
      return provenance;
    }
    observed = getJsonArray(status, "statuses")
      .filter(isJsonRecord)
      .filter((item) => getJsonString(item, "context") === "Main Write Guard");
    const guardStates = observed.map((item) => getJsonString(item, "state"));
    if (guardStates.includes("failure") || guardStates.includes("error")) {
      throw new CliError(
        `::error::Source SHA failed Main Write Guard: ${repository}@${mainSha.slice(0, 12)} did not come from a merged pull request with passing Action Worker checks, so it is not trusted. Change main only by merging a pull request that passed validate-merge; the next such merge makes main trusted again.`,
        65
      );
    }
    if (attempt + 1 < 12) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
  console.log(
    `verification ${label} observed ${JSON.stringify(
      observed.map((item) => ({
        state: getJsonString(item, "state"),
        target_url: getJsonString(item, "target_url"),
        created_at: getJsonString(item, "created_at"),
      }))
    )}`
  );
  throw new CliError(
    `::error::Source SHA has no successful Main Write Guard status: ${repository}@${mainSha.slice(0, 12)} has not been attested yet. Intake attests every managed main automatically within minutes; start this workflow again in a few minutes. If it repeats, the Main write audit job of the latest Intake run says why. Last check: ${guard.lastFailure()}.`,
    65
  );
}

