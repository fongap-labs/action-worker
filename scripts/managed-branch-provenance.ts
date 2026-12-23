import { getJsonArray, getJsonNumber, getJsonString, isJsonRecord } from "./github-api.ts";
import { isGovernedBranch, supportsChannel } from "./branch-publication-policy.ts";
import { isReservedMergeSourceRef, stagedTransferSource } from "./resolve-pr-facts.ts";
import { CliError } from "./runtime-command.ts";

export type ManagedBranch = string;

export function managedBranchLabel(repository: string, branch: ManagedBranch): "Main" {
  if (isGovernedBranch(repository, branch)) return "Main";
  throw new CliError("Invalid managed branch.", 65);
}

export function managedBranchWriteContext(repository: string, branch: ManagedBranch): string {
  return `${managedBranchLabel(repository, branch)} Write Guard`;
}

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function baseRef(value: unknown): string {
  return isJsonRecord(value) ? getJsonString(value.base, "ref") : "";
}

function headSha(value: unknown): string {
  return isJsonRecord(value) ? getJsonString(value.head, "sha") : "";
}

function commitTree(value: unknown): string {
  const commit = isJsonRecord(value) ? value.commit : undefined;
  const tree = isJsonRecord(commit) ? commit.tree : undefined;
  return getJsonString(tree, "sha");
}

function commitParent(value: unknown): string {
  const parents = isJsonRecord(value) ? getJsonArray(value, "parents") : [];
  return getJsonString(parents[0], "sha");
}

function isMergedPull(value: unknown, prNumber: number, targetBranch: string): boolean {
  return (
    isJsonRecord(value) &&
    getJsonString(value, "merged_at") !== "" &&
    shaPattern.test(getJsonString(value, "merge_commit_sha")) &&
    baseRef(value) === targetBranch &&
    getJsonNumber(value, "number") === prNumber
  );
}

/** A merge queue may replay a merged pull request onto a newer base, so the branch commit is not
 * the pull request's recorded merge SHA. Accept the rewrite only when the tree transition is
 * identical: the write and its parent have the same trees as the recorded merge and its parent. */
async function rewrittenMergeMatches(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  writeCommit: unknown,
  mergedCommit: unknown
): Promise<boolean> {
  const writeTree = commitTree(writeCommit);
  if (!writeTree || writeTree !== commitTree(mergedCommit)) return false;
  const oneParent = (value: unknown) =>
    isJsonRecord(value) && getJsonArray(value, "parents").length === 1;
  if (!oneParent(writeCommit) || !oneParent(mergedCommit)) return false;
  const writeParent = commitParent(writeCommit);
  const mergedParent = commitParent(mergedCommit);
  if (!shaPattern.test(writeParent) || !shaPattern.test(mergedParent)) return false;
  const readTree = async (sha: string) =>
    commitTree(await reader.get(`repos/${repository}/commits/${sha}`));
  const writeParentTree = await readTree(writeParent);
  return writeParentTree !== "" && writeParentTree === (await readTree(mergedParent));
}

/**
 * GitHub may omit a valid squash-merge commit from commits/{sha}/pulls.
 * The final "(#number)" in the signed commit subject is only a lookup hint.
 * The referenced PR must independently prove the exact merge SHA and base branch.
 */
function mergedPrNumberHint(commit: unknown): number | null {
  const details = isJsonRecord(commit) ? commit.commit : undefined;
  const subject = getJsonString(details, "message").split("\n", 1)[0] ?? "";
  const match = /\(#([1-9][0-9]*)\)$/.exec(subject);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? number : null;
}

/** Only proves merge attribution. Callers must independently enforce branch-specific CI and authorization. */
export async function resolveManagedBranchMerge(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  targetBranch: ManagedBranch,
  writeSha: string,
  commit: unknown
): Promise<{ pr_number: number; pr_head_sha: string; managed_source?: ManagedBranch }> {
  if (
    !repositoryPattern.test(repository) ||
    !isGovernedBranch(repository, targetBranch) ||
    !shaPattern.test(writeSha) ||
    getJsonString(commit, "sha") !== writeSha
  ) {
    throw new CliError("::error::Invalid managed branch merge attribution input.", 65);
  }
  const associated = getJsonArray(
    await reader.get(`repos/${repository}/commits/${writeSha}/pulls?per_page=100`)
  );
  const isExactMerge = (value: unknown): boolean =>
    isJsonRecord(value) &&
    getJsonString(value, "merged_at") !== "" &&
    getJsonString(value, "merge_commit_sha") === writeSha &&
    baseRef(value) === targetBranch &&
    getJsonNumber(value, "number") > 0;
  const candidates = associated.filter(isExactMerge);

  // The reverse association API sometimes omits freshly merged squash commits.
  // Never infer trust from the commit subject alone: verify the claimed PR via
  // its own endpoint and require an exact, immutable merge SHA match.
  let fallbackPr: unknown;
  let isRewrittenMerge = false;
  if (candidates.length === 0) {
    // The association endpoint may return an open PR for another target branch
    // while omitting the already-merged PR. Only exact target-branch merges count.
    const hint = mergedPrNumberHint(commit);
    if (hint !== null) {
      fallbackPr = await reader.get(`repos/${repository}/pulls/${hint}`);
      // The push can arrive before the PR endpoint reflects the merge.
      // Retry only a recent, still-open candidate. Never trust the hint itself.
      const details = isJsonRecord(commit) ? commit.commit : undefined;
      const committer = isJsonRecord(details) ? details.committer : undefined;
      const age = Date.now() - Date.parse(getJsonString(committer, "date"));
      if (age >= 0 && age < 60_000) {
        for (const delay of [2_000, 5_000, 10_000]) {
          if (getJsonNumber(fallbackPr, "number") !== hint ||
              baseRef(fallbackPr) !== targetBranch ||
              getJsonString(fallbackPr, "state") !== "open") break;
          await new Promise((resolve) => setTimeout(resolve, delay));
          fallbackPr = await reader.get(`repos/${repository}/pulls/${hint}`);
        }
      }
      if (isExactMerge(fallbackPr) && getJsonNumber(fallbackPr, "number") === hint) {
        candidates.push(fallbackPr);
      } else if (isMergedPull(fallbackPr, hint, targetBranch)) {
        const mergedCommit = await reader.get(
          `repos/${repository}/commits/${getJsonString(fallbackPr, "merge_commit_sha")}`
        );
        if (await rewrittenMergeMatches(reader, repository, commit, mergedCommit)) {
          candidates.push(fallbackPr);
          isRewrittenMerge = true;
        }
      }
    }
  }

  if (candidates.length !== 1) {
    throw new CliError(
      `::error::${managedBranchLabel(repository, targetBranch)} SHA is not uniquely attributable to a merged pull request: ${repository}@${writeSha}.`,
      65
    );
  }

  const associatedPr = candidates[0];
  const prNumber = getJsonNumber(associatedPr, "number");
  // GitHub's commit-associated merged PR already contains the exact merge SHA,
  // base branch, and PR head. Re-fetch only if the head is missing/invalid.
  // The commit-message fallback still requires a separate, exact PR GET.
  const pr =
    fallbackPr ??
    (shaPattern.test(headSha(associatedPr))
      ? associatedPr
      : await reader.get(`repos/${repository}/pulls/${prNumber}`));
  const prHeadSha = headSha(pr);
  if (
    getJsonNumber(pr, "number") !== prNumber ||
    getJsonString(pr, "merged_at") === "" ||
    (!isRewrittenMerge && getJsonString(pr, "merge_commit_sha") !== writeSha) ||
    baseRef(pr) !== targetBranch ||
    !shaPattern.test(prHeadSha)
  ) {
    throw new CliError(
      `::error::Merged pull request facts do not match the ${targetBranch} write.`,
      65
    );
  }

  const source = isJsonRecord(pr) ? getJsonString(pr.head, "ref") : "";
  const managedSource = supportsChannel(repository, source, "stable")
    ? source
    : stagedTransferSource(source);
  if (isReservedMergeSourceRef(source) && !managedSource) {
    throw new CliError(
      "Invalid reserved transfer source; ordinary write attribution is forbidden.",
      65
    );
  }
  return {
    pr_number: prNumber,
    pr_head_sha: prHeadSha,
    ...(managedSource ? { managed_source: managedSource } : {}),
  };
}
