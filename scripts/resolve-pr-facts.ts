import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertOrdinaryDevelopmentTarget,
  branchNameForRole,
  branchRoleOf,
  isDevEnabled,
  readBranchPolicy,
} from "./branch-publication-policy.ts";
import { mergeGroupBootstrapRequestMarker } from "./branch-transfer-protocol.ts";
import { getGithubJson, getJsonString, isJsonRecord } from "./github-api.ts";
import {
  hasAdmittedPrivateDevCi,
  isApprovedPrivateCiCallerBootstrapPull,
} from "./private-ci-evidence.ts";
import { appendLines, CliError, handleError, isMain, runText } from "./runtime-command.ts";

type PullFacts = {
  baseSha: string;
  headSha: string;
  title: string;
  body: string;
};

export function isManagedBranchRef(ref: string): boolean {
  const role = branchRoleOf(ref);
  return role === "stable" || role === "development";
}

/** The entire namespace is excluded from ordinary CI and merge paths, including malformed names. */
export function isReservedMergeSourceRef(ref: string): boolean {
  return (
    branchRoleOf(ref) !== undefined ||
    ref === "aw-transfer" ||
    ref.startsWith("aw-transfer/") ||
    ref === "gh-readonly-queue" ||
    ref.startsWith("gh-readonly-queue/")
  );
}

export function stagedTransferSource(ref: string): string | undefined {
  const [namespace, source, prNumber, attempt, extra] = ref.split("/");
  const role = branchRoleOf(source ?? "");
  return namespace === "aw-transfer" &&
    (role === "stable" || role === "development") &&
    /^[1-9][0-9]*$/.test(prNumber ?? "") &&
    /^[1-9][0-9]*$/.test(attempt ?? "") &&
    extra === undefined
    ? source
    : undefined;
}

export function isStagedTransferDirection(pull: unknown, repository: string): boolean {
  if (!isJsonRecord(pull)) return false;
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const source = stagedTransferSource(getJsonString(head, "ref"));
  const target = getJsonString(base, "ref");
  return (
    source !== undefined &&
    isManagedBranchRef(target) &&
    source !== target &&
    getJsonString(head.repo, "full_name") === repository &&
    getJsonString(base.repo, "full_name") === repository
  );
}

export function isManagedTransferDirection(pull: unknown, repository: string): boolean {
  if (!isJsonRecord(pull)) return false;
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const source = getJsonString(head, "ref");
  const target = getJsonString(base, "ref");
  return (
    isManagedBranchRef(source) &&
    isManagedBranchRef(target) &&
    source !== target &&
    getJsonString(head.repo, "full_name") === repository &&
    getJsonString(base.repo, "full_name") === repository
  );
}

/** Explicit, narrowly scoped request to stage the approved merge-group bootstrap workflow. */
export function isMergeGroupBootstrapRequest(pull: unknown, repository: string): boolean {
  if (!isJsonRecord(pull) || pull.state !== "open" || pull.draft !== false) return false;
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  return (
    getJsonString(head, "ref") === branchNameForRole("development") &&
    getJsonString(base, "ref") === branchNameForRole("stable") &&
    getJsonString(head.repo, "full_name") === repository &&
    getJsonString(base.repo, "full_name") === repository &&
    getJsonString(pull, "body").includes(mergeGroupBootstrapRequestMarker)
  );
}

export function hasManagedPullHead(pull: unknown): boolean {
  return isJsonRecord(pull) && isReservedMergeSourceRef(getJsonString(pull.head, "ref"));
}

// The ordinary admission path cannot authorize transfers from a managed branch.
// Its commit statuses are SHA-scoped and must not overwrite protected branch evidence.
export function isGovernedPullDirection(
  pull: unknown,
  targetBranch = branchNameForRole("stable")
): boolean {
  if (!isJsonRecord(pull) || branchRoleOf(targetBranch) === undefined) {
    return false;
  }
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  const headRef = getJsonString(head, "ref");
  return (
    getJsonString(base, "ref") === targetBranch &&
    headRef !== "" &&
    !isReservedMergeSourceRef(headRef)
  );
}

// Governance only works on open pull requests. The advisory AI review may also run for a pull
// request that was merged while it waited, so its caller opts in.
export function legacyDevIntakeWake(pull: unknown, repository: string): boolean {
  const developmentBranch = branchNameForRole("development");
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    !isGovernedPullDirection(pull, developmentBranch)
  ) {
    return false;
  }
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  return (
    isJsonRecord(base.repo) &&
    typeof base.repo.private === "boolean" &&
    base.repo.full_name === repository &&
    getJsonString(head.repo, "full_name") === repository &&
    /^[a-f0-9]{40}$/.test(getJsonString(head, "sha"))
  );
}

export function legacyNextGovernanceWake(pull: unknown, repository: string): boolean {
  const betaBranch = branchNameForRole("beta");
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    !isGovernedPullDirection(pull, betaBranch)
  ) {
    return false;
  }
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  return (
    isJsonRecord(base.repo) &&
    base.repo.full_name === repository &&
    base.repo.private === false &&
    getJsonString(head.repo, "full_name") === repository &&
    /^[a-f0-9]{40}$/.test(getJsonString(head, "sha"))
  );
}

export function pullAllowsFacts(pull: unknown, isMergedAllowed: boolean): boolean {
  if (!isJsonRecord(pull)) {
    return false;
  }
  return pull.state === "open" || (isMergedAllowed && pull.merged === true);
}

/**
 * Keep the PR's reviewed base for change-scope checks. The live branch tip
 * is used only when verifying the synthetic merge checkout.
 */
export function resolvePullDiffBaseSha(base: unknown, repository: string): string {
  const baseRepo =
    isJsonRecord(base) && isJsonRecord(base.repo) ? getJsonString(base.repo, "full_name") : "";
  if (baseRepo !== repository) {
    throw new CliError("::error::PR base repository does not match the request repository.", 65);
  }
  const baseSha = getJsonString(base, "sha");
  if (!/^[0-9a-f]{40}$/.test(baseSha)) {
    throw new CliError("::error::PR diff base SHA is invalid.", 65);
  }
  return baseSha;
}

export async function fetchPullFacts(
  repository: string,
  prNumber: string,
  token: string,
  isMergedAllowed = false,
  targetBranch = branchNameForRole("stable")
): Promise<PullFacts> {
  const policy = readBranchPolicy();
  const role = branchRoleOf(targetBranch, policy);
  if (role === "development" && !isDevEnabled(policy, repository)) {
    throw new CliError("Dev PR governance is disabled for this repository.", 77);
  }
  if (!role) {
    throw new CliError("PR governance target branch is invalid.", 65);
  }
  const pull = await getGithubJson(`repos/${repository}/pulls/${prNumber}`, token);
  if (!isJsonRecord(pull) || !pullAllowsFacts(pull, isMergedAllowed)) {
    throw new CliError("::error::Target PR is not open.", 65);
  }
  if (!isGovernedPullDirection(pull, targetBranch)) {
    throw new CliError(
      `::error::PR governance requires an ordinary task branch targeting ${targetBranch}; managed branch heads require a separate authorization path.`,
      65
    );
  }
  const base = isJsonRecord(pull.base) ? pull.base : {};
  const head = isJsonRecord(pull.head) ? pull.head : {};
  if (
    role !== "stable" &&
    (!isJsonRecord(base.repo) ||
      typeof base.repo.private !== "boolean" ||
      getJsonString(head.repo, "full_name") !== repository)
  ) {
    throw new CliError(
      "Non-main PR governance requires a same-repository PR with known visibility.",
      75
    );
  }
  const baseSha = resolvePullDiffBaseSha(base, repository);
  if (role === "beta" && (!isJsonRecord(base.repo) || base.repo.private !== false)) {
    throw new CliError("Next CI needs a public repo.", 77);
  }
  if (
    role === "development" &&
    isJsonRecord(base.repo) &&
    base.repo.private === true &&
    !(await hasAdmittedPrivateDevCi(
      { get: (path) => getGithubJson(path, token) },
      repository,
      Number(prNumber),
      baseSha,
      getJsonString(head, "sha")
    ))
  ) {
    throw new CliError(
      "Private dev PR requires an approved source-owned CI caller or exact caller initialization.",
      77
    );
  }
  if (pull.state === "open") {
    const callerBootstrap =
      role === "stable" &&
      (await isApprovedPrivateCiCallerBootstrapPull(
        { get: (path) => getGithubJson(path, token) },
        repository,
        Number(prNumber)
      ));
    if (!callerBootstrap) {
      await assertOrdinaryDevelopmentTarget(
        (path) => getGithubJson(path, token),
        repository,
        targetBranch,
        readBranchPolicy()
      );
    }
  }
  const headSha = getJsonString(head, "sha");
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    throw new CliError("::error::PR head SHA is invalid.", 65);
  }
  return {
    baseSha,
    headSha,
    title: getJsonString(pull, "title").replace(/[\r\n]/g, " "),
    body: getJsonString(pull, "body"),
  };
}

async function writeFacts(facts: PullFacts): Promise<void> {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp) {
    throw new CliError("::error::RUNNER_TEMP is required to snapshot the PR description.", 64);
  }
  const bodyPath = join(runnerTemp, "aw-pr-body-" + facts.headSha + ".md");
  await writeFile(bodyPath, facts.body, { encoding: "utf8", mode: 0o600 });
  await appendLines(process.env.GITHUB_OUTPUT, [
    "base_sha=" + facts.baseSha,
    "head_sha=" + facts.headSha,
    "title=" + facts.title,
    "body_path=" + bodyPath,
  ]);
}

async function main(): Promise<void> {
  const stage = process.argv[2] ?? "";
  const repository = process.env.REPOSITORY ?? "";
  const prNumber = process.env.PR_NUMBER ?? "";
  const token = process.env.GH_TOKEN ?? "";
  if (!repository || !prNumber || !token) {
    throw new CliError("::error::Repository, PR number, and GH_TOKEN are required.", 64);
  }
  if (stage === "route-legacy") {
    const pull = await getGithubJson(`repos/${repository}/pulls/${prNumber}`, token);
    const wake =
      isDevEnabled(readBranchPolicy(), repository) && legacyDevIntakeWake(pull, repository);
    const wakeNext = legacyNextGovernanceWake(pull, repository);
    const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : {};
    const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : {};
    await appendLines(process.env.GITHUB_OUTPUT, [
      `wake_dev=${String(wake)}`,
      `wake_next=${String(wakeNext)}`,
      `target_branch=${getJsonString(base, "ref")}`,
      `head_sha=${getJsonString(head, "sha")}`,
      `managed_head=${String(hasManagedPullHead(pull))}`,
      `bootstrap_transfer=${String(isMergeGroupBootstrapRequest(pull, repository))}`,
    ]);
    return;
  }
  if (stage === "check-target") {
    const targetBranch = process.env.AW_CI_TARGET_BRANCH ?? branchNameForRole("stable");
    const callerBootstrap =
      targetBranch === branchNameForRole("stable") &&
      (await isApprovedPrivateCiCallerBootstrapPull(
        { get: (path) => getGithubJson(path, token) },
        repository,
        Number(prNumber)
      ));
    if (!callerBootstrap) {
      await assertOrdinaryDevelopmentTarget(
        (path) => getGithubJson(path, token),
        repository,
        targetBranch,
        readBranchPolicy()
      );
    }
    return;
  }
  if (stage === "fetch") {
    await writeFacts(
      await fetchPullFacts(
        repository,
        prNumber,
        token,
        process.env.ALLOW_MERGED_PR === "true",
        process.env.AW_CI_TARGET_BRANCH ?? branchNameForRole("stable")
      )
    );
    return;
  }
  if (stage !== "resolve") {
    throw new CliError("Usage: resolve-pr-facts.ts <route-legacy|fetch|resolve|check-target>", 64);
  }
  const initialBodyPath = process.env.INITIAL_BODY_PATH ?? "";
  if (!initialBodyPath) {
    throw new CliError("::error::Initial PR description snapshot is missing.", 64);
  }
  const initial: PullFacts = {
    baseSha: process.env.INITIAL_BASE_SHA ?? "",
    headSha: process.env.INITIAL_HEAD_SHA ?? "",
    title: process.env.INITIAL_TITLE ?? "",
    body: await readFile(initialBodyPath, "utf8"),
  };
  const actual = await runText("git", ["-C", "target", "rev-parse", "HEAD"]);
  const targetBranch = process.env.AW_CI_TARGET_BRANCH ?? branchNameForRole("stable");
  const current = await fetchPullFacts(repository, prNumber, token, false, targetBranch);
  if (actual !== current.headSha) {
    throw new CliError(
      "::error::PR head is not synchronized: checkout=" + actual + " current=" + current.headSha,
      65
    );
  }
  if (current.baseSha !== initial.baseSha) {
    throw new CliError("::error::PR base changed after dispatch.", 75);
  }
  if (branchRoleOf(targetBranch) !== "stable") {
    if (
      actual !== initial.headSha ||
      current.headSha !== initial.headSha ||
      current.title !== initial.title ||
      current.body !== initial.body ||
      initial.headSha !== process.env.AW_EXPECTED_PR_HEAD
    ) {
      throw new CliError("Non-main PR snapshot changed after dispatch.", 75);
    }
  } else if (
    current.headSha !== initial.headSha ||
    current.title !== initial.title ||
    current.body !== initial.body
  ) {
    console.log(
      "::notice::PR facts changed after dispatch; governance uses the latest checked snapshot for " +
        current.headSha
    );
  }
  const resolved = current;
  if (!/^[0-9a-f]{40}$/.test(resolved.baseSha) || !/^[0-9a-f]{40}$/.test(resolved.headSha)) {
    throw new CliError("::error::Resolved PR base or head SHA is invalid.", 65);
  }
  await writeFacts(resolved);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
