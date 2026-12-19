// Only signed, pending CI evidence on PR-only commits can justify cancellation.

import {
  GithubReader,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { trustedCiStatus } from "./ci-evidence.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import { hasValidStatusAttestation } from "./status-attestation.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// compare(base, parent): only these relations prove the parent is not on the base branch.
const prOnlyRelations = new Set(["ahead", "diverged"]);
// Bound the number of independent status reads per PR.
const SUPERSEDED_SCAN_LIMIT = 5;

export type SupersededInputs = {
  commits: readonly string[];
  headSha: string;
  reader: Pick<GithubReader, "get">;
  repository: string;
  targetBranch: string;
  ciContext: string;
  controlRepository: string;
  attest: (status: unknown, sha: string, context: string) => boolean;
};

export async function supersededHeadShas(input: SupersededInputs): Promise<string[]> {
  const { reader, repository, targetBranch, ciContext, controlRepository } = input;
  // A stale dispatch or truncated page must never cancel a newer revision.
  if (input.commits.at(-1) !== input.headSha) return [];
  const commits = [...new Set(input.commits)]
    .filter((sha) => shaPattern.test(sha) && sha !== input.headSha)
    .slice(-SUPERSEDED_SCAN_LIMIT);
  const pending = await Promise.all(commits.map(async (sha) => {
    const response = await reader.get(`repos/${repository}/commits/${sha}/status`);
    if (!isJsonRecord(response) || !Array.isArray(response.statuses)) return false;
    const status = trustedCiStatus(response, ciContext, controlRepository);
    return status?.state === "pending" && input.attest(status, sha, ciContext);
  }));
  const candidates = commits.filter((_, i) => pending[i]);
  if (!candidates.length) return [];

  // Only pay for ancestry checks when a cancellation is still possible.
  const tip = await reader.get(`repos/${repository}/branches/${targetBranch}`);
  const targetTip = isJsonRecord(tip) ? getJsonString(tip.commit, "sha") : "";
  if (!shaPattern.test(targetTip)) {
    throw new CliError("Target branch tip is unavailable for superseded head discovery.", 75);
  }
  const heads: string[] = [];
  for (const sha of candidates) {
    if (sha === targetTip) continue;
    const comparison = await reader.get(`repos/${repository}/compare/${targetTip}...${sha}`);
    if (prOnlyRelations.has(getJsonString(comparison, "status"))) heads.push(sha);
  }
  return heads;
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
  const commitsValue = await reader.get(
    `repos/${repository}/pulls/${prNumber}/commits?per_page=100`
  );
  const heads = await supersededHeadShas({
    commits: Array.isArray(commitsValue) ? commitsValue.map((c) => getJsonString(c, "sha")) : [],
    headSha,
    reader,
    repository,
    targetBranch,
    ciContext: gateContextsForBranch(loadGateContract(), repository, targetBranch).ci_evidence,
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
