import { hasVerifiedCiEvidence, latestCiStatus, trustedControlRunId } from "./ci-evidence.ts";
import { type PrCiScope, readCurrentPrCiScope } from "./ci-scope-receipt.ts";
import { requireStatusToken } from "./control-token.ts";
import { getJsonString, isJsonRecord, statusAwareReader } from "./github-api.ts";
import {
  findDefaultBranch,
  governedBranch,
  isDefaultBranch,
  isGovernedBranch,
  supportsChannel,
  supportsNonDefaultPrCi,
} from "./branch-publication-policy.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import { isGovernedPullDirection } from "./resolve-pr-facts.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";
import { hasValidStatusAttestation } from "./status-attestation.ts";

export type FollowUpRequest = {
  repository: string;
  head_sha: string;
  pr_number: number;
  ci_run_id: number;
  target_branch?: string;
};

/** CI-only lines may publish security findings, never deployment evidence. */
export function supportsPushSecurityFollowUp(repository: string, targetBranch: string): boolean {
  return supportsChannel(repository, targetBranch, "stable") ||
    governedBranch(repository, targetBranch)?.ciOnly === true;
}

export function parseFollowUpRequest(value: unknown): FollowUpRequest {
  if (!isJsonRecord(value)) {
    throw new CliError("Invalid asynchronous CI follow-up request.", 65);
  }
  const repository = typeof value.repository === "string" ? value.repository : "";
  const targetBranch =
    typeof value.target_branch === "string"
      ? value.target_branch
      : findDefaultBranch(repository) ?? "";
  if (
    ![
      "ci_run_id,head_sha,pr_number,repository",
      "ci_run_id,head_sha,pr_number,repository,target_branch",
    ].includes(Object.keys(value).sort().join(",")) ||
    (value.target_branch !== undefined && typeof value.target_branch !== "string") ||
    !isGovernedBranch(repository, targetBranch) ||
    (!supportsPushSecurityFollowUp(repository, targetBranch) && value.pr_number === 0) ||
    typeof value.repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.repository) ||
    typeof value.head_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(value.head_sha) ||
    typeof value.pr_number !== "number" ||
    !Number.isSafeInteger(value.pr_number) ||
    value.pr_number < 0 ||
    typeof value.ci_run_id !== "number" ||
    !Number.isSafeInteger(value.ci_run_id) ||
    value.ci_run_id < 1
  ) {
    throw new CliError("Invalid asynchronous CI follow-up request.", 65);
  }
  return value as FollowUpRequest;
}

export function matchesFollowUpEvidence(
  combined: unknown,
  controlRepository: string,
  runId: number,
  repository: string,
  sha: string,
  targetBranch: string = findDefaultBranch(repository) ?? ""
): boolean {
  const context = gateContextsForBranch(loadGateContract(), repository, targetBranch).ci_evidence;
  const status = latestCiStatus(combined, context);
  return (
    getJsonString(status, "state") === "success" &&
    trustedControlRunId(getJsonString(status, "target_url"), controlRepository) === runId &&
    hasValidStatusAttestation(status, { repository, sha, context })
  );
}

// A beta follow-up may only wake an open, public same-repository pull request.
function isBetaFollowUpTarget(target: unknown, repository: string): boolean {
  if (!isJsonRecord(target) || target.state !== "open") return false;
  const base = isJsonRecord(target.base) ? target.base : {};
  const head = isJsonRecord(target.head) ? target.head : {};
  return (
    isJsonRecord(base.repo) &&
    base.repo.full_name === repository &&
    base.repo.private === false &&
    getJsonString(head.repo, "full_name") === repository &&
    /^[a-f0-9]{40}$/.test(getJsonString(head, "sha"))
  );
}

export function isCurrentFollowUpTarget(
  request: FollowUpRequest,
  target: unknown,
  targetBranch = request.target_branch ?? findDefaultBranch(request.repository) ?? ""
): boolean {
  if (!isJsonRecord(target)) return false;
  if (request.pr_number === 0) {
    return (
      isGovernedBranch(request.repository, targetBranch) &&
      supportsPushSecurityFollowUp(request.repository, targetBranch) &&
      getJsonString(target, "sha") === request.head_sha
    );
  }
  return (
    getJsonString(target, "state") === "open" &&
    isGovernedPullDirection(target, request.repository, targetBranch) &&
    (!(supportsChannel(request.repository, targetBranch, "beta") || supportsNonDefaultPrCi(request.repository, targetBranch)) ||
      isBetaFollowUpTarget(target, request.repository)) &&
    isJsonRecord(target.head) &&
    getJsonString(target.head, "sha") === request.head_sha
  );
}

async function skipStaleFollowUp(request: FollowUpRequest): Promise<void> {
  console.log(
    `::notice::Skipping superseded CI follow-up for ${request.repository}@${request.head_sha}; no security scan or deployment will be dispatched.`
  );
  await appendLines(process.env.GITHUB_OUTPUT, ["current=false"]);
}

async function main(): Promise<void> {
  const rawRequest = process.env.CI_FOLLOW_UP_REQUEST_JSON ?? "";
  const rawPolicy = readRepositoryPolicyText() ?? "";
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const statusToken = requireStatusToken();
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";

  if (
    !controlToken ||
    !rawPolicy ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(controlRepository)
  ) {
    throw new CliError("CI follow-up control credentials are unavailable.", 77);
  }
  const request = parseFollowUpRequest(parseJson(rawRequest, "Invalid CI follow-up payload.", 65));
  validateRepositoryCapability(
    request.repository,
    parseJson(rawPolicy, "Invalid repository policy.", 65),
    "pr"
  );

  const reader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    controlToken,
    statusToken
  );
  const targetBranch = request.target_branch ?? findDefaultBranch(request.repository) ?? "";
  const ciOnly = governedBranch(request.repository, targetBranch)?.ciOnly === true;
  if (ciOnly && request.pr_number === 0) {
    const repository = await reader.get(`repos/${request.repository}`);
    if (!isJsonRecord(repository) || repository.private !== false) {
      throw new CliError("CI-only push security follow-up requires a public repository.", 65);
    }
  }
  let expectedPrScope: PrCiScope | undefined;
  if (request.pr_number > 0) {
    const pull = await reader.get(`repos/${request.repository}/pulls/${request.pr_number}`);
    if (!isCurrentFollowUpTarget(request, pull, targetBranch)) {
      await skipStaleFollowUp(request);
      return;
    }
    expectedPrScope = await readCurrentPrCiScope(
      reader,
      request.repository,
      request.pr_number,
      request.head_sha,
      targetBranch
    );
    if (!expectedPrScope) {
      await skipStaleFollowUp(request);
      return;
    }
  }
  const status = await reader.get(`repos/${request.repository}/commits/${request.head_sha}/status`);
  if (
    !matchesFollowUpEvidence(
      status,
      controlRepository,
      request.ci_run_id,
      request.repository,
      request.head_sha,
      targetBranch
    )
  ) {
    throw new CliError("CI follow-up does not own the successful CI Evidence status.", 65);
  }
  if (
    !(await hasVerifiedCiEvidence(reader, status, {
      controlRepository,
      targetRepository: request.repository,
      targetSha: request.head_sha,
      expectedPrScope,
      expectedBranch: targetBranch,
      workflowPaths: [".github/workflows/central-ci-dispatch.yml"],
      runAttempts: 18,
      retryDelayMs: 5_000,
    }))
  ) {
    throw new CliError("CI follow-up requires a completed, successful and trusted CI run.", 65);
  }
  if (request.pr_number > 0) {
    const pull = await reader.get(`repos/${request.repository}/pulls/${request.pr_number}`);
    if (!isJsonRecord(pull) || !isJsonRecord(pull.head)) {
      throw new CliError("CI follow-up received invalid PR revision facts.", 65);
    }
    if (!isCurrentFollowUpTarget(request, pull)) {
      await skipStaleFollowUp(request);
      return;
    }
  } else {
    // Push follow-ups are bound to the explicit governed target branch, not
    // to whichever branch is currently the repository default.
    if (!isGovernedBranch(request.repository, targetBranch)) {
      await skipStaleFollowUp(request);
      return;
    }
    const currentCommit = await reader.get(
      `repos/${request.repository}/commits/${encodeURIComponent(targetBranch)}`
    );
    if (
      !isJsonRecord(currentCommit) ||
      !/^[0-9a-f]{40}$/.test(getJsonString(currentCommit, "sha"))
    ) {
      throw new CliError("CI follow-up received an invalid target-branch head SHA.", 65);
    }
    if (!isCurrentFollowUpTarget(request, currentCommit, targetBranch)) {
      await skipStaleFollowUp(request);
      return;
    }
  }
  await appendLines(process.env.GITHUB_OUTPUT, [
    "current=true",
    `target_branch=${targetBranch}`,
    `target_is_default=${isDefaultBranch(request.repository, targetBranch)}`,
    `target_ci_only=${ciOnly}`,
    `target_now_governed=${isGovernedBranch(request.repository, targetBranch)}`,
  ]);
  console.log(
    `Verified CI follow-up: ${request.repository}@${request.head_sha} run=${request.ci_run_id}`
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
