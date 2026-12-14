import { requireToken } from "./control-token.ts";
import {
  getGithubJson,
  getJsonArray,
  getJsonString,
  isJsonRecord,
  runGithubCli,
} from "./github-api.ts";
import {
  type GateContract,
  gateContextsForBranch,
  gateContextsForRole,
  loadGateContract,
} from "./governance-gate-contract.ts";
import { isGovernedPullDirection } from "./resolve-pr-facts.ts";
import { branchNameForRole, branchRoleOf } from "./branch-publication-policy.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { hasValidStatusAttestation, signedStatusDescription } from "./status-attestation.ts";

const description = "Action Worker PR governance did not complete for this head";
const defaultPrGovernanceContext = gateContextsForRole(loadGateContract(), "stable").pr_governance;

// The newest status for the requested governance context, read from its combined status.
export function unfinishedGateContexts(contract: GateContract, branch: string): readonly string[] {
  const contexts = gateContextsForBranch(contract, branch);
  return branchRoleOf(branch) === "development"
    ? [contexts.pr_governance, contexts.merge_validation]
    : [contexts.pr_governance];
}
export function latestGovernanceStatus(
  combined: unknown,
  repository: string,
  sha: string,
  context = defaultPrGovernanceContext
): { state: string; target: string } | null {
  const statuses = getJsonArray(combined, "statuses")
    .filter((item) => isJsonRecord(item) && getJsonString(item, "context") === context)
    .sort((left, right) =>
      getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
    );
  const latest = statuses[0];
  if (!isJsonRecord(latest) || !hasValidStatusAttestation(latest, { repository, sha, context })) {
    return null;
  }
  return { state: getJsonString(latest, "state"), target: getJsonString(latest, "target_url") };
}

// The run a status points at, when it points at a run of the control repository.
export function targetRunId(target: string, controlRepository: string): number | null {
  const match = new RegExp(
    `^https://github\\.com/${controlRepository.replace(/[.]/g, "\\.")}/actions/runs/([0-9]+)$`
  ).exec(target);
  return match ? Number(match[1]) : null;
}

// A pending status is unfinished when its owner can no longer finish it: the run that owns it is
// this run (which has already ended without marking the head), or the run it names has completed.
// A pending status of a run still in progress belongs to that run and is left alone.
export function isUnfinished(
  status: { state: string; target: string } | null,
  ownRunUrl: string,
  isTargetRunCompleted: boolean
): boolean {
  if (status === null || status.state !== "pending") {
    return false;
  }
  return status.target === ownRunUrl || isTargetRunCompleted;
}

async function main(): Promise<void> {
  const [repository = "", prNumber = "", ownRunUrl = ""] = process.argv.slice(2);
  const controlRepository = process.env.CONTROL_REPOSITORY ?? "";
  const branch = process.env.AW_PR_TARGET_BRANCH ?? branchNameForRole("stable");
  const contract = loadGateContract();
  const branchContexts = gateContextsForBranch(contract, branch);
  const contexts = unfinishedGateContexts(contract, branch);
  const controlToken = requireToken("control");
  const statusToken = requireToken("status");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[0-9]+$/.test(prNumber)) {
    throw new CliError("::error::Invalid repository or pull request number.", 64);
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(controlRepository) || !ownRunUrl) {
    throw new CliError("::error::Control repository and run URL are required.", 64);
  }

  const pull = await getGithubJson(`repos/${repository}/pulls/${prNumber}`, controlToken);
  if (!isGovernedPullDirection(pull, branch)) {
    console.log(
      `Skipping unfinished PR governance: ${repository}#${prNumber} does not target the managed branch from a feature branch.`
    );
    return;
  }
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? getJsonString(pull.head, "sha") : "";
  if (!/^[0-9a-f]{40}$/.test(head)) {
    throw new CliError(`::error::Pull request ${repository}#${prNumber} has no head commit.`, 65);
  }
  if (branchRoleOf(branch) === "development" && head !== process.env.AW_EXPECTED_PR_HEAD) return;
  const combined = await getGithubJson(`repos/${repository}/commits/${head}/status`, statusToken);
  for (const context of contexts) {
    const status = latestGovernanceStatus(combined, repository, head, context);
    const runId = status ? targetRunId(status.target, controlRepository) : null;
    const isTargetRunCompleted =
      runId === null
        ? false
        : getJsonString(
            await getGithubJson(`repos/${controlRepository}/actions/runs/${runId}`, controlToken),
            "status"
          ) === "completed";
    if (!isUnfinished(status, ownRunUrl, isTargetRunCompleted)) {
      console.log(
        `PR governance context ${context} for ${repository}@${head} is not left unfinished.`
      );
      continue;
    }
    const statusDescription =
      context === branchContexts.merge_validation
        ? "Action Worker merge validation did not complete for this head"
        : description;
    await runGithubCli(
      [
        "api",
        "--method",
        "POST",
        `repos/${repository}/statuses/${head}`,
        "-f",
        "state=failure",
        "-f",
        `context=${context}`,
        "-f",
        `description=${signedStatusDescription({
          repository,
          sha: head,
          state: "failure",
          context,
          description: statusDescription,
          targetUrl: ownRunUrl,
        })}`,
        "-f",
        `target_url=${ownRunUrl}`,
      ],
      statusToken
    );
    console.log(`Resolved unfinished ${context} for ${repository}@${head} as failure.`);
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
