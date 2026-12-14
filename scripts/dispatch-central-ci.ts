import { hasVerifiedCiEvidence, latestCiStatus } from "./ci-evidence.ts";
import {
  decideCiFailureRetry,
  hasActiveCiEvidenceReservation,
  hasStaleCiEvidenceFailure,
  hasUnresolvedCiEvidenceFailure,
} from "./ci-failure-budget.ts";
import { type PrCiScope, prCiScopeDescription, readCurrentPrCiScope } from "./ci-scope-receipt.ts";
import { requireToken } from "./control-token.ts";
import {
  getJsonString,
  githubEnvironment,
  isJsonRecord,
  runGithubCli,
  statusAwareReader,
} from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { branchNameForRole, branchRoleOf } from "./branch-publication-policy.ts";
import { hasAdmittedPrivateDevCi } from "./private-ci-evidence.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  parseJson,
  readJson,
  runText,
} from "./runtime-command.ts";
import { hasValidStatusAttestation, signedStatusDescription } from "./status-attestation.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;

export async function assertDevCiDispatchSource(
  reader: { get(path: string): Promise<unknown> },
  scope: PrCiScope
): Promise<void> {
  const { repository, prNumber, baseSha, headSha } = scope;
  const source = await reader.get(`repos/${repository}`);
  if (
    !isJsonRecord(source) ||
    typeof source.private !== "boolean" ||
    getJsonString(source, "full_name") !== repository
  ) {
    throw new CliError("Dev CI dispatch requires a verified repository with known visibility.", 75);
  }
  if (
    source.private &&
    !(await hasAdmittedPrivateDevCi(reader, repository, prNumber, baseSha, headSha))
  ) {
    throw new CliError("Private dev CI dispatch requires an approved source-owned CI caller.", 75);
  }
}

export function isPrivateCiCompletionWake(requestId: string): boolean {
  return /^private-ci-completed-[1-9][0-9]*-[1-9][0-9]*-[1-9][0-9]*-[1-9][0-9]*$/.test(requestId);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 6 && args.length !== 7) {
    throw new CliError(
      "Usage: dispatch-central-ci.ts <repository> <pr-number> <request-id> <head-sha> <run-url> <policy-file> [managed-branch]",
      64
    );
  }

  const [
    repository = "",
    prNumber = "",
    requestId = "",
    headSha = "",
    runUrl = "",
    policyPath = "",
    targetBranch = branchNameForRole("stable"),
  ] = args;
  const targetRole = branchRoleOf(targetBranch);
  if (!targetRole) throw new CliError("Central CI target is not a managed branch.", 65);
  const branchContext = gateContextsForBranch(loadGateContract(), targetBranch).ci_evidence;
  if (!repositoryPattern.test(repository)) {
    throw new CliError("::error::Invalid central CI repository.", 64);
  }
  if (!/^\d+$/.test(prNumber) || Number(prNumber) < 1) {
    throw new CliError("::error::Invalid central CI PR number.", 64);
  }
  if (!requestId || requestId.length > 128) {
    throw new CliError("::error::Invalid central CI request id.", 64);
  }
  if (!shaPattern.test(headSha)) {
    throw new CliError("::error::Invalid central CI head SHA.", 64);
  }

  const repositoryPolicy = parseJson(
    readRepositoryPolicyText() ?? "",
    "::error::AW_REPOSITORY_POLICY must be valid JSON.",
    65
  );
  validateRepositoryCapability(repository, repositoryPolicy, "pr");

  const policy = await readJson(policyPath);
  const ci = isJsonRecord(policy) && isJsonRecord(policy.ci) ? policy.ci : {};
  const context =
    targetRole !== "stable"
      ? branchContext
      : typeof ci.status_context === "string" && ci.status_context
        ? ci.status_context
        : branchContext;
  const statusToken = requireToken("status");
  const controlToken = requireToken("control");
  const dispatchToken = requireToken("dispatch");
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  if (!repositoryPattern.test(controlRepository)) {
    throw new CliError("::error::Central CI control credentials are unavailable.", 65);
  }

  // Only a success that a real control run produced may skip CI; a status that merely names a
  // control run URL is a claim anyone with status write access can make.
  const reader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    controlToken,
    statusToken
  );
  const currentStatus = await reader.get(`repos/${repository}/commits/${headSha}/status`);
  const expectedPrScope =
    targetRole !== "stable" || latestCiStatus(currentStatus, context)?.state === "success"
      ? await readCurrentPrCiScope(reader, repository, Number(prNumber), headSha, targetBranch)
      : undefined;
  if (targetRole === "development") {
    if (!expectedPrScope) {
      throw new CliError("Dev CI dispatch requires a current PR merge snapshot.", 75);
    }
    await assertDevCiDispatchSource(reader, expectedPrScope);
  }
  if (
    expectedPrScope &&
    (await hasVerifiedCiEvidence(reader, currentStatus, {
      controlRepository,
      targetRepository: repository,
      targetSha: headSha,
      expectedPrScope,
    }))
  ) {
    console.log(`Central CI already satisfied: ${repository}@${headSha}`);
    return;
  }

  const privateCiCompletionWake = isPrivateCiCompletionWake(requestId);
  if (
    !privateCiCompletionWake &&
    (await hasActiveCiEvidenceReservation(
      currentStatus,
      reader,
      controlRepository,
      repository,
      headSha,
      Date.now(),
      branchContext
    ))
  ) {
    console.log(`Central CI already active or reserved: ${repository}@${headSha}`);
    await appendLines(process.env.GITHUB_OUTPUT, ["deferred=true"]);
    return;
  }

  if (privateCiCompletionWake) {
    console.log(`Private CI completion wake-up; re-verifying ${repository}#${prNumber}.`);
  }

  if (
    await hasUnresolvedCiEvidenceFailure(
      currentStatus,
      reader,
      controlRepository,
      repository,
      headSha,
      process.env.GITHUB_SHA ?? "",
      branchContext
    )
  ) {
    console.log(
      `Central CI has an unresolved failure for this control revision: ${repository}@${headSha}`
    );
    return;
  }

  const staleControlFailure = await hasStaleCiEvidenceFailure(
    currentStatus,
    reader,
    controlRepository,
    repository,
    headSha,
    process.env.GITHUB_SHA ?? "",
    branchContext
  );
  if (staleControlFailure) {
    console.log(
      `Previous CI failure used an older control revision; validating with current control: ${repository}@${headSha}`
    );
  } else {
    const retryDecision =
      targetRole === "development"
        ? "stop"
        : await decideCiFailureRetry(currentStatus, reader, controlRepository, repository, headSha);
    if (
      retryDecision !== "retry" &&
      currentStatusHasFailure(currentStatus, repository, headSha, branchContext)
    ) {
      console.log(`Central CI failure is not eligible for another run: ${repository}@${headSha}`);
      return;
    }
  }

  if (targetRole !== "stable") {
    const fresh = await readCurrentPrCiScope(reader, repository, Number(prNumber), headSha, targetBranch);
    if (
      !fresh ||
      !expectedPrScope ||
      prCiScopeDescription(fresh) !== prCiScopeDescription(expectedPrScope)
    ) {
      throw new CliError("Dev CI dispatch scope changed before reservation.", 75);
    }
  }

  const statusArgs = [
    "api",
    "--method",
    "POST",
    `repos/${repository}/statuses/${headSha}`,
    "-f",
    "state=pending",
    "-f",
    `context=${context}`,
    "-f",
    `description=${signedStatusDescription({
      repository,
      sha: headSha,
      state: "pending",
      context,
      description: "Central CI in progress",
      targetUrl: runUrl,
    })}`,
  ];
  if (runUrl) {
    statusArgs.push("-f", `target_url=${runUrl}`);
  }
  await runGithubCli(statusArgs, statusToken);

  const payload = JSON.stringify({
    event_type: "run-central-ci",
    client_payload: {
      schema_version: "1",
      request_id: requestId,
      repository,
      pr_number: Number(prNumber),
      head_sha: headSha,
      ...(targetRole !== "stable" ? { target_branch: targetBranch } : {}),
    },
  });

  await runText(
    "gh",
    ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
    {
      env: githubEnvironment(dispatchToken),
      input: payload,
    }
  );
  await appendLines(process.env.GITHUB_OUTPUT, ["deferred=true"]);
  console.log(`Central CI dispatched: ${repository}#${prNumber}`);
}

function currentStatusHasFailure(
  value: unknown,
  repository: string,
  sha: string,
  context: string
): boolean {
  const latest = latestCiStatus(value, context);
  return (
    (latest?.state === "failure" || latest?.state === "error") &&
    hasValidStatusAttestation(latest, { repository, sha, context })
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
