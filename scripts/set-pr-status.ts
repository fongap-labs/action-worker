import { requireToken } from "./control-token.ts";
import { runGithubCli } from "./github-api.ts";
import {
  defaultBranch,
  isDefaultBranch,
  isGovernedBranch,
} from "./branch-publication-policy.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { signedStatusDescription } from "./status-attestation.ts";
import { retryTransientStatusWrite } from "./status-write-retry.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length < 4 || args.length > 5) {
    throw new CliError(
      "Usage: set-pr-status.ts <repository> <sha> <state> <description> [target-url]",
      64
    );
  }
  const [repository = "", sha = "", state = "", description = "", targetUrl = ""] = args;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new CliError(`::error::Invalid repository: ${repository}.`, 64);
  }
  const contract = loadGateContract();
  const branch = process.env.AW_PR_TARGET_BRANCH ?? defaultBranch(repository);
  if (!isGovernedBranch(repository, branch)) {
    throw new CliError("Invalid PR target branch.", 65);
  }
  const contexts = gateContextsForBranch(contract, repository, branch);
  const defaultContexts = gateContextsForBranch(contract, repository, defaultBranch(repository));
  const requested = process.env.PR_STATUS_CONTEXT ?? defaultContexts.pr_governance;
  let context = requested;
  if (!isDefaultBranch(repository, branch)) {
    if (requested === defaultContexts.pr_governance) context = contexts.pr_governance;
    else if (requested === defaultContexts.merge_validation) {
      context = contexts.merge_validation;
    } else {
      throw new CliError("Invalid PR status role.", 65);
    }
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new CliError("::error::Invalid commit SHA.", 64);
  }
  if (!["pending", "success", "failure", "error"].includes(state)) {
    throw new CliError(`::error::Invalid commit status state: ${state}.`, 64);
  }
  const token = requireToken("status");
  const signedDescription = signedStatusDescription({
    repository,
    sha,
    state: state as "pending" | "success" | "failure" | "error",
    context,
    description,
    targetUrl,
  });
  const command = [
    "api",
    "--method",
    "POST",
    `repos/${repository}/statuses/${sha}`,
    "-f",
    `state=${state}`,
    "-f",
    `context=${context}`,
    "-f",
    `description=${signedDescription}`,
  ];
  if (targetUrl) {
    command.push("-f", `target_url=${targetUrl}`);
  }
  await retryTransientStatusWrite(() => runGithubCli(command, token));
  console.log(`PR status updated: ${repository}@${sha} ${context}=${state}`);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
