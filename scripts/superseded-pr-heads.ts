// Finds superseded pull request heads whose Central CI run may still be active.
//
// A parent of the current head that is not contained in the target branch tip is
// a previous head of this pull request. Only a signed central gate status binds
// the cancellation to a run this governance created, so an arbitrary status
// cannot cancel unrelated work.

import {
  GithubReader,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { trustedControlRunId } from "./ci-evidence.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import { hasValidStatusAttestation } from "./status-attestation.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// compare(base, parent): only these relations prove the parent is not on the base branch.
const prOnlyRelations = new Set(["ahead", "diverged"]);
// The chain is scanned newest-first; a longer superseded chain is already inactive.
const SUPERSEDED_SCAN_LIMIT = 5;

export type SupersededInputs = {
  parents: readonly string[];
  targetTip: string;
  /** parent -> compare(targetTip, parent) status */
  comparisons: ReadonlyMap<string, string>;
  /** parent -> commit status response */
  statuses: ReadonlyMap<string, unknown>;
  gateContexts: ReadonlySet<string>;
  controlRepository: string;
  attest: (status: unknown, sha: string, context: string) => boolean;
};

/**
 * Returns the PR-only parents that carry a signed central gate status.
 *
 * A parent that is contained in the target tip is shared base history (for
 * example a merge of main into the branch) and must never be cancelled.
 */
export function supersededHeadShas(input: SupersededInputs): string[] {
  const heads: string[] = [];
  for (const parent of input.parents) {
    if (!shaPattern.test(parent) || parent === input.targetTip) continue;
    if (!prOnlyRelations.has(input.comparisons.get(parent) ?? "")) continue;
    const statuses = input.statuses.get(parent);
    if (!isJsonRecord(statuses) || !Array.isArray(statuses.statuses)) continue;
    const matched = statuses.statuses.some((item) => {
      if (!isJsonRecord(item)) return false;
      const context = getJsonString(item, "context");
      return (
        input.gateContexts.has(context) &&
        trustedControlRunId(getJsonString(item, "target_url"), input.controlRepository) !== null &&
        input.attest(item, parent, context)
      );
    });
    if (matched) heads.push(parent);
  }
  return [...new Set(heads)];
}

async function main(): Promise<void> {
  const repository = process.env.REPOSITORY ?? "";
  const headSha = process.env.HEAD_SHA ?? "";
  const prNumber = Number(process.env.PR_NUMBER ?? "");
  const targetBranch = process.env.TARGET_BRANCH ?? "";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "";
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  if (
    !repositoryPattern.test(repository) ||
    !repositoryPattern.test(controlRepository) ||
    !shaPattern.test(headSha) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !targetBranch ||
    !token
  ) {
    throw new CliError(
      "Superseded head discovery requires repository, pull request, head, target branch and token.",
      64
    );
  }
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
  // The pull request commit list is the authoritative superseded chain: it still contains
  // revisions that a force push or a rebuilt queue removed from the current head ancestry.
  const commitsValue = await reader.get(
    `repos/${repository}/pulls/${prNumber}/commits?per_page=100`
  );
  const parents = (Array.isArray(commitsValue) ? commitsValue : [])
    .map((commit) => getJsonString(commit, "sha"))
    .filter((sha) => shaPattern.test(sha) && sha !== headSha)
    .slice(-SUPERSEDED_SCAN_LIMIT);
  if (parents.length === 0) {
    await appendLines(process.env.GITHUB_OUTPUT, ["heads=[]"]);
    return;
  }
  const tipValue = await reader.get(`repos/${repository}/branches/${targetBranch}`);
  const targetTip = isJsonRecord(tipValue) ? getJsonString(tipValue.commit, "sha") : "";
  if (!shaPattern.test(targetTip)) {
    throw new CliError("Target branch tip is unavailable for superseded head discovery.", 75);
  }
  const comparisons = new Map<string, string>();
  const statuses = new Map<string, unknown>();
  for (const parent of parents) {
    const comparison = await reader.get(`repos/${repository}/compare/${targetTip}...${parent}`);
    comparisons.set(parent, isJsonRecord(comparison) ? getJsonString(comparison, "status") : "");
    statuses.set(parent, await reader.get(`repos/${repository}/commits/${parent}/status`));
  }
  const gateContexts = new Set(
    Object.values(gateContextsForBranch(loadGateContract(), repository, targetBranch))
  );
  const heads = supersededHeadShas({
    parents,
    targetTip,
    comparisons,
    statuses,
    gateContexts,
    controlRepository,
    attest: (status, sha, context) =>
      hasValidStatusAttestation(status, { repository, sha, context }),
  });
  console.log(`Superseded pull request heads with signed central runs: ${heads.length}`);
  await appendLines(process.env.GITHUB_OUTPUT, [`heads=${JSON.stringify(heads)}`]);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
