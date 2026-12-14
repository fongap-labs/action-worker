import {
  branchNameForRole,
  branchRoleOf,
} from "./branch-publication-policy.ts";
import { hasVerifiedControlStatus, type JsonReader } from "./ci-evidence.ts";
import { gateContextsForRole, loadGateContract } from "./governance-gate-contract.ts";
import { getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;

/** Shared immutable Beta source proof. Channel-specific authorization remains with each caller. */
export async function verifyCurrentBetaSource(
  reader: JsonReader,
  repository: string,
  sha: string,
  controlRepository: string,
  checkChannel?: () => Promise<void>,
  isPrivateAllowed = false,
  _repositoryPolicy?: unknown,
  branch = branchNameForRole("beta")
): Promise<void> {
  if (
    !repositoryPattern.test(repository) ||
    !repositoryPattern.test(controlRepository) ||
    !shaPattern.test(sha) ||
    repository.toLowerCase() === controlRepository.toLowerCase()
  ) {
    throw new CliError("Invalid Beta source identity.", 65);
  }
  if (branchRoleOf(branch) !== "beta") {
    throw new CliError("Beta source must use the managed beta branch.", 77);
  }
  const source = await reader.get(`repos/${repository}`);
  if (
    !isJsonRecord(source) ||
    (source.private !== false && !(isPrivateAllowed && source.private === true)) ||
    source.full_name !== repository ||
    source.default_branch !== branchNameForRole("stable")
  ) {
    throw new CliError(
      isPrivateAllowed
        ? "Beta source requires an authorized managed repository."
        : "Beta source requires a public managed repository.",
      75
    );
  }
  const assertCurrent = async () => {
    const head = await reader.get(`repos/${repository}/commits/${branch}`);
    if (getJsonString(head, "sha") !== sha) {
      throw new CliError(`Beta source is no longer the current ${branch} HEAD.`, 75);
    }
  };
  await assertCurrent();
  await checkChannel?.();
  const statuses = await reader.get(`repos/${repository}/commits/${sha}/status`);
  const context = gateContextsForRole(loadGateContract(), "beta").ci_evidence;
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
