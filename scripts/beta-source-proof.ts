import {
  isGovernedBranch,
  repositoryBranches,
  supportsChannel,
} from "./branch-publication-policy.ts";
import { hasVerifiedControlStatus, type JsonReader } from "./ci-evidence.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;

/**
 * Resolve the Beta branch only when the caller did not name it. One Beta line is unambiguous;
 * several lines are matched by the current HEAD of the verified sha, and anything else fails.
 */
async function resolveBetaBranch(
  reader: JsonReader,
  repository: string,
  sha: string
): Promise<string> {
  const beta = repositoryBranches(repository).filter((record) =>
    record.channels.includes("beta")
  );
  if (beta.length === 1) return beta[0]?.branch ?? "";
  const matches: string[] = [];
  for (const record of beta) {
    const head = await reader.get(`repos/${repository}/commits/${record.branch}`);
    if (getJsonString(head, "sha") === sha) matches.push(record.branch);
  }
  return matches.length === 1 ? (matches[0] ?? "") : "";
}

/** Shared immutable Beta source proof. Channel-specific authorization remains with each caller. */
export async function verifyCurrentBetaSource(
  reader: JsonReader,
  repository: string,
  sha: string,
  controlRepository: string,
  checkChannel?: () => Promise<void>,
  isPrivateAllowed = false,
  _repositoryPolicy?: unknown,
  branch?: string
): Promise<void> {
  if (
    !repositoryPattern.test(repository) ||
    !repositoryPattern.test(controlRepository) ||
    !shaPattern.test(sha) ||
    repository.toLowerCase() === controlRepository.toLowerCase()
  ) {
    throw new CliError("Invalid Beta source identity.", 65);
  }
  const betaBranch = branch ?? (await resolveBetaBranch(reader, repository, sha));
  if (!supportsChannel(repository, betaBranch, "beta")) {
    throw new CliError("Beta source must use the managed beta branch.", 77);
  }
  const source = await reader.get(`repos/${repository}`);
  if (
    !isJsonRecord(source) ||
    (source.private !== false && !(isPrivateAllowed && source.private === true)) ||
    source.full_name !== repository ||
    !isGovernedBranch(repository, getJsonString(source, "default_branch"))
  ) {
    throw new CliError(
      isPrivateAllowed
        ? "Beta source requires an authorized managed repository."
        : "Beta source requires a public managed repository.",
      75
    );
  }
  const assertCurrent = async () => {
    const head = await reader.get(`repos/${repository}/commits/${betaBranch}`);
    if (getJsonString(head, "sha") !== sha) {
      throw new CliError(`Beta source is no longer the current ${betaBranch} HEAD.`, 75);
    }
  };
  await assertCurrent();
  await checkChannel?.();
  const statuses = await reader.get(`repos/${repository}/commits/${sha}/status`);
  const context = gateContextsForBranch(loadGateContract(), repository, betaBranch).ci_evidence;
  if (
    !(await hasVerifiedControlStatus(reader, statuses, context, {
      controlRepository,
      targetRepository: repository,
      targetSha: sha,
    }))
  ) {
    throw new CliError("Beta branch lacks verified central CI evidence.", 75);
  }
  await assertCurrent();
}
