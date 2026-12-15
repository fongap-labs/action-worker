import { mergeGroupCiScopeDescription, prCiScopeDescription } from "./ci-scope-receipt.ts";
import { requireToken } from "./control-token.ts";
import {
  branchNameForRole,
  branchRoleOf,
  branchRoles,
} from "./branch-publication-policy.ts";
import {
  gateContextsForBranch,
  gateContextsForRole,
  gateRoles,
  loadGateContract,
} from "./governance-gate-contract.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { signedStatusDescription } from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

export function resolveCiSuccessDescription(
  repository: string,
  sha: string,
  context: string,
  description: string,
  env: NodeJS.ProcessEnv
): string {
  const contract = loadGateContract();
  const ciContexts = branchRoles.map(
    (role) => gateContextsForRole(contract, role).ci_evidence
  );
  const number = env.AW_CI_SCOPE_PR_NUMBER;
  const queueRef = env.AW_CI_SCOPE_MERGE_GROUP_REF ?? "";
  // A queue commit's merge gate is bound to the same queue scope as its CI Evidence.
  const gates = branchRoles.map((role) => gateContextsForRole(contract, role).merge_validation);
  if (!ciContexts.includes(context) && !(queueRef && gates.includes(context))) {
    return description;
  }
  if (queueRef) {
    if (number !== undefined && number !== "0") {
      throw new CliError("Merge group CI evidence cannot carry a PR snapshot scope.", 65);
    }
    const targetBranch = env.AW_CI_SCOPE_BRANCH ?? "";
    const branchContexts = gateContextsForBranch(contract, targetBranch);
    if (branchContexts.ci_evidence !== context && branchContexts.merge_validation !== context) {
      throw new CliError("CI status context does not match the target branch.", 65);
    }
    return mergeGroupCiScopeDescription({
      repository,
      targetBranch,
      headRef: queueRef,
      baseSha: env.AW_CI_SCOPE_BASE_SHA ?? "",
      headSha: sha,
    });
  }
  if (number === undefined || number === "0") {
    // A bare branch push has no PR snapshot. Stable head evidence attests the main write and
    // Beta head evidence is the release source proof, so both are consumed unscoped.
    // Development evidence is only read with an explicit PR or merge-group scope; publishing
    // an unscoped success would leave a pending status that no gate can ever accept.
    const targetBranch = env.AW_CI_SCOPE_BRANCH || branchNameForRole("stable");
    const targetRole = branchRoleOf(targetBranch);
    if (
      targetRole === "development" ||
      context === gateContextsForRole(contract, "development").ci_evidence
    ) {
      throw new CliError("Dev CI success requires an explicit PR snapshot scope.", 65);
    }
    if (!targetRole || context !== gateContextsForRole(contract, targetRole).ci_evidence) {
      throw new CliError("CI status context does not match the target branch.", 65);
    }
    return description;
  }
  if (!/^[1-9][0-9]*$/.test(number)) {
    throw new CliError("Invalid CI evidence scope PR number.", 65);
  }
  const targetBranch = env.AW_CI_SCOPE_BRANCH ?? "";
  if (gateContextsForBranch(contract, targetBranch).ci_evidence !== context) {
    throw new CliError("CI status context does not match the target branch.", 65);
  }
  return prCiScopeDescription({
    repository,
    prNumber: Number(number),
    targetBranch,
    baseSha: env.AW_CI_SCOPE_BASE_SHA ?? "",
    headSha: sha,
    mergeSha: env.AW_CI_SCOPE_MERGE_SHA ?? "",
  });
}

async function main(): Promise<void> {
  const [repository = "", sha = "", rawState = "", context = "", description = "", targetUrl = ""] =
    process.argv.slice(2);
  if (!repository || !sha || !context || !description || !targetUrl) {
    throw new CliError(
      "Usage: write-commit-status.ts <repository> <sha> <state> <context> <description> <target-url>",
      64
    );
  }
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    !["pending", "success", "failure", "error"].includes(rawState)
  ) {
    throw new CliError("Invalid commit status subject or state.", 64);
  }
  const state = rawState as "pending" | "success" | "failure" | "error";
  const contract = loadGateContract();
  const targetBranch =
    process.env.AW_CI_SCOPE_BRANCH ?? process.env.TARGET_BRANCH ?? branchNameForRole("stable");
  const targetContexts = gateContextsForBranch(contract, targetBranch);
  const requestedRole = gateRoles.find(
    (role) =>
      context === role ||
      branchRoles.some((branchRole) => gateContextsForRole(contract, branchRole)[role] === context)
  );
  const resolvedContext = requestedRole ? targetContexts[requestedRole] : context;
  const apiToken = requireToken("status");
  const failureFingerprint = process.env.AW_CI_FAILURE_FINGERPRINT ?? "";
  let statusDescription =
    state === "failure" &&
    resolvedContext === targetContexts.ci_evidence &&
    /^[RN](?:\d{1,5})?:[0-9a-f]{62}$/.test(failureFingerprint)
      ? failureFingerprint
      : description;
  if (state === "success") {
    statusDescription = resolveCiSuccessDescription(
      repository,
      sha,
      resolvedContext,
      statusDescription,
      process.env
    );
  }
  const signedDescription = signedStatusDescription({
    repository,
    sha,
    state,
    context: resolvedContext,
    description: statusDescription,
    targetUrl,
  });
  await postGithubCommitStatus({
    repository,
    sha,
    token: apiToken,
    state,
    context: resolvedContext,
    description: signedDescription,
    targetUrl,
  });
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
