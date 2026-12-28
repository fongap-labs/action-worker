import { requireToken } from "./control-token.ts";
import { runGithubCli } from "./github-api.ts";
import { defaultBranch, isDefaultBranch, isGovernedBranch } from "./branch-publication-policy.ts";
import {
  type GateContract,
  type GateRole,
  gateContextsForBranch,
  gateRoles,
  loadGateContract,
} from "./governance-gate-contract.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { signedStatusDescription } from "./status-attestation.ts";
import { retryTransientStatusWrite } from "./status-write-retry.ts";

/**
 * The gate role this invocation publishes. The role vocabulary is the gate
 * contract's own schema, never a branch or context name.
 */
function configuredRole(): GateRole {
  const requested = process.env.PR_STATUS_ROLE ?? "";
  if (!requested) return "pr_governance";
  if (!(gateRoles as readonly string[]).includes(requested)) {
    throw new CliError("Invalid PR status role.", 65);
  }
  return requested as GateRole;
}

/** The role that owns a context anywhere in the contract, if it is a gate context. */
function roleForContext(contract: GateContract, context: string): GateRole | undefined {
  for (const branches of Object.values(contract.branch_status_contexts)) {
    for (const contexts of Object.values(branches)) {
      const role = gateRoles.find((candidate) => contexts[candidate] === context);
      if (role) return role;
    }
  }
  return undefined;
}

/**
 * Resolve the status context to publish. A gate role always resolves through
 * the branch record of the target branch. An explicitly requested context is
 * mapped through its role when it is a declared gate context; any other
 * tool-specific context may be written verbatim on the default branch only.
 */
export function resolveStatusContext(
  contract: GateContract,
  repository: string,
  branch: string,
  role: GateRole,
  requested = ""
): string {
  const contexts = gateContextsForBranch(contract, repository, branch);
  if (!requested) return contexts[role];
  const requestedRole = roleForContext(contract, requested);
  if (requestedRole) return contexts[requestedRole];
  if (isDefaultBranch(repository, branch)) return requested;
  throw new CliError("Invalid PR status role.", 65);
}

/**
 * The previous bridge notification context is an advisory alias, not a gate.
 * It is allowed only for a default branch that does not own that context as
 * any authoritative role in this repository. Never map the alias through a
 * role from another repository.
 */
export function notificationStatusContext(
  contract: GateContract,
  repository: string,
  branch: string,
  requested: string,
): string | undefined {
  if (!requested) return undefined;
  const contexts = gateContextsForBranch(contract, repository, branch);
  if (
    !isDefaultBranch(repository, branch) ||
    roleForContext(contract, requested) !== "pr_governance"
  ) {
    throw new CliError("Invalid PR notification alias.", 65);
  }
  if (requested === contexts.pr_governance) return undefined;
  const owned = Object.values(
    contract.branch_status_contexts[repository] ?? {},
  ).some((record) =>
    gateRoles.some(
      (role) => record[role].toLowerCase() === requested.toLowerCase(),
    ),
  );
  if (owned)
    throw new CliError(
      "PR notification alias overlaps an authoritative gate.",
      65,
    );
  return requested;
}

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
  const branch = process.env.AW_PR_TARGET_BRANCH ?? defaultBranch(repository);
  if (!isGovernedBranch(repository, branch)) {
    throw new CliError("Invalid PR target branch.", 65);
  }
  const contract = loadGateContract();
  const role = configuredRole();
  const context = resolveStatusContext(
    contract,
    repository,
    branch,
    role,
    process.env.PR_STATUS_CONTEXT ?? "",
  );
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new CliError("::error::Invalid commit SHA.", 64);
  }
  if (!["pending", "success", "failure", "error"].includes(state)) {
    throw new CliError(`::error::Invalid commit status state: ${state}.`, 64);
  }
  const alias = notificationStatusContext(
    contract,
    repository,
    branch,
    process.env.PR_STATUS_NOTIFICATION_CONTEXT ?? "",
  );
  if (
    alias &&
    (role !== "pr_governance" ||
      context !==
        gateContextsForBranch(contract, repository, branch).pr_governance)
  ) {
    throw new CliError(
      "Only the authoritative PR governance verdict can publish its notification alias.",
      65,
    );
  }
  const token = requireToken("status");
  for (const statusContext of [context, ...(alias ? [alias] : [])]) {
    const signedDescription = signedStatusDescription({
      repository,
      sha,
      state: state as "pending" | "success" | "failure" | "error",
      context: statusContext,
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
      `context=${statusContext}`,
      "-f",
      `description=${signedDescription}`,
    ];
    if (targetUrl) {
      command.push("-f", `target_url=${targetUrl}`);
    }
    await retryTransientStatusWrite(() => runGithubCli(command, token));
    console.log(
      `PR status updated: ${repository}@${sha} ${statusContext}=${state}`,
    );
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
