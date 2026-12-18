import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  decodeGithubContent,
  getGithubJsonIfExists,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import {
  isGovernedPullDirection,
  isManagedBranchRef,
  isStagedTransferDirection,
} from "./resolve-pr-facts.ts";
import { branchNameForRole, branchRoleOf } from "./branch-publication-policy.ts";
import { CliError } from "./runtime-command.ts";

export type PrCiScope = {
  repository: string;
  prNumber: number;
  targetBranch: string;
  baseSha: string;
  headSha: string;
  mergeSha: string;
};

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// The complete immutable scope is represented by a fixed-length digest inside the
// signed GitHub status description. It fits even the maximum signing key ID.
export function prCiScopeDescription(scope: PrCiScope): string {
  if (
    !repositoryPattern.test(scope.repository) ||
    !Number.isSafeInteger(scope.prNumber) ||
    scope.prNumber < 1 ||
    branchRoleOf(scope.targetBranch) === undefined ||
    ![scope.baseSha, scope.headSha, scope.mergeSha].every((sha) => shaPattern.test(sha))
  ) {
    throw new CliError("Invalid PR CI snapshot scope.", 65);
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "action-worker-pr-ci-scope-v1",
        scope.repository.toLowerCase(),
        scope.prNumber,
        scope.targetBranch,
        scope.baseSha,
        scope.headSha,
        scope.mergeSha,
      ])
    )
    .digest("base64url");
  return `scope-v1=${digest}`;
}

export function nextGovernanceReceipt(scope: PrCiScope, titleFingerprint: string): string {
  if (branchRoleOf(scope.targetBranch) !== "beta" || !/^[0-9a-f]{64}$/.test(titleFingerprint)) {
    throw new CliError("Invalid next governance receipt scope.", 65);
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(["next-governance-v1", prCiScopeDescription(scope), titleFingerprint]))
    .digest("base64url");
  return `next-v1=${digest}`;
}

/** Resolve the live, independently observed merge snapshot, not a caller-supplied SHA. */
export async function readCurrentPrCiScope(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  headSha: string,
  targetBranch = branchNameForRole("stable")
): Promise<PrCiScope | undefined> {
  return readPrSnapshot(reader, repository, prNumber, headSha, (pull) => {
    if (!isGovernedPullDirection(pull, targetBranch)) return false;
    if (branchRoleOf(targetBranch) === "stable") return true;
    return isJsonRecord(pull.head) && getJsonString(pull.head.repo, "full_name") === repository;
  });
}

export type MergeGroupSnapshot = {
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
};

export type MergeGroupCiScope = {
  repository: string;
  targetBranch: string;
  headRef: string;
  baseSha: string;
  headSha: string;
};

export type ManagedQueueHead = Readonly<{
  target_branch: string;
  pr_number: number;
  head_ref: string;
}>;

/** Queue-ref policy lives in Rust; the CLI is the production parser for JavaScript callers. */
export function parseManagedQueueHead(headRef: string): ManagedQueueHead | undefined {
  const binary =
    process.env.AW_ENGINE_BIN ??
    join(
      process.cwd(),
      "rust-engine",
      "target",
      "debug",
      `aw-engine${process.platform === "win32" ? ".exe" : ""}`
    );
  const result = spawnSync(binary, ["parse-queue-head", headRef], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new CliError("Rust queue-ref parser is unavailable or failed.", 75);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new CliError("Rust queue-ref parser returned invalid JSON.", 65);
  }
  if (parsed === null) return undefined;
  if (
    !isJsonRecord(parsed) ||
    typeof parsed.target_branch !== "string" ||
    !Number.isSafeInteger(parsed.pr_number) ||
    Number(parsed.pr_number) < 1 ||
    parsed.head_ref !== headRef ||
    branchRoleOf(parsed.target_branch) === undefined
  ) {
    throw new CliError("Rust queue-ref parser returned an invalid identity.", 65);
  }
  return parsed as ManagedQueueHead;
}

// Binds queue evidence to the exact combined commit; PR snapshot evidence never matches it.
export function mergeGroupCiScopeDescription(scope: MergeGroupCiScope): string {
  const queueRef =
    /^refs\/heads\/gh-readonly-queue\/([^/]+)\/pr-([1-9][0-9]*)-([0-9a-f]{40})$/.exec(scope.headRef);
  if (
    !repositoryPattern.test(scope.repository) ||
    !queueRef ||
    queueRef[1] !== scope.targetBranch ||
    branchRoleOf(scope.targetBranch) === undefined ||
    !shaPattern.test(scope.baseSha) ||
    !shaPattern.test(scope.headSha) ||
    scope.baseSha === scope.headSha
  ) {
    throw new CliError("Invalid merge group CI scope.", 65);
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "action-worker-merge-group-ci-scope-v1",
        scope.repository.toLowerCase(),
        scope.targetBranch,
        scope.headRef,
        scope.baseSha,
        scope.headSha,
      ])
    )
    .digest("base64url");
  return `queue-v1=${digest}`;
}

export const mergeGroupWorkflowPath = ".github/workflows/notify-action-worker.yml";

export function mergeGroupRunIdentity(repository: string, run: unknown) {
  if (
    !repositoryPattern.test(repository) ||
    !isJsonRecord(run) ||
    !Number.isSafeInteger(run.id) ||
    Number(run.id) < 1 ||
    run.event !== "merge_group" ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    getJsonString(run.repository, "full_name") !== repository ||
    getJsonString(run.head_repository, "full_name") !== repository
  ) {
    return undefined;
  }
  const headBranch = getJsonString(run, "head_branch").replace(/^refs\/heads\//, "");
  const parsedQueueHead = parseManagedQueueHead(`refs/heads/${headBranch}`);
  const prNumber = parsedQueueHead?.pr_number ?? 0;
  const headSha = getJsonString(run, "head_sha");
  const headRef = `refs/heads/${headBranch}`;
  if (
    !parsedQueueHead ||
    !Number.isSafeInteger(prNumber) ||
    !shaPattern.test(headSha) ||
    (run.path !== mergeGroupWorkflowPath && run.path !== `${mergeGroupWorkflowPath}@${headRef}`)
  ) {
    return undefined;
  }
  const targetBranch = parsedQueueHead.target_branch;
  return { targetBranch, prNumber, headRef, headSha };
}

export async function verifyMergeGroupSnapshot(
  reader: { get(path: string): Promise<unknown> },
  approved: PrCiScope,
  group: MergeGroupSnapshot,
  readCurrent = () =>
    readCurrentPrCiScope(
      reader,
      approved.repository,
      approved.prNumber,
      approved.headSha,
      approved.targetBranch
  ),
  allowCombined = false
): Promise<boolean> {
  const expected = prCiScopeDescription(approved);
  const refPrefix = `refs/heads/gh-readonly-queue/${approved.targetBranch}/pr-${approved.prNumber}-`;
  if (
    group.baseRef !== `refs/heads/${approved.targetBranch}` ||
    group.baseSha !== approved.baseSha ||
    !group.headRef.startsWith(refPrefix) ||
    !/^[a-f0-9]{7,64}$/.test(group.headRef.slice(refPrefix.length)) ||
    !shaPattern.test(group.headSha) ||
    [approved.baseSha, approved.headSha, approved.mergeSha].includes(group.headSha)
  ) {
    return false;
  }
  const prefix = `repos/${approved.repository}`;
  const scope = await readCurrent();
  if (!scope || prCiScopeDescription(scope) !== expected) return false;
  const refPath = `${prefix}/git/ref/${group.headRef.slice("refs/".length)}`;
  const queueRef = await getGithubJsonIfExists(refPath, (path) => reader.get(path));
  if (
    !isJsonRecord(queueRef) ||
    queueRef.ref !== group.headRef ||
    getJsonString(queueRef.object, "sha") !== group.headSha
  ) {
    return false;
  }
  const commit = await getGithubJsonIfExists(`${prefix}/git/commits/${group.headSha}`, (path) =>
    reader.get(path)
  );
  const snapshot = await reader.get(`${prefix}/git/commits/${approved.mergeSha}`);
  if (
    !isJsonRecord(commit) ||
    !isJsonRecord(snapshot) ||
    commit.sha !== group.headSha ||
    snapshot.sha !== approved.mergeSha ||
    !Array.isArray(commit.parents) ||
    ![1, 2].includes(commit.parents.length) ||
    (commit.parents.length === 2 && getJsonString(commit.parents[1], "sha") !== approved.headSha) ||
    !shaPattern.test(getJsonString(snapshot.tree, "sha")) ||
    !shaPattern.test(getJsonString(commit.tree, "sha"))
  ) {
    return false;
  }
  const firstParent = getJsonString(commit.parents[0], "sha");
  if (firstParent === approved.baseSha) {
    if (getJsonString(commit.tree, "sha") !== getJsonString(snapshot.tree, "sha")) return false;
  } else {
    // A later queue entry can be based on an earlier queued PR. Only a separately
    // verified CI verdict for the complete group may authorize that different tree.
    if (!allowCombined || commit.parents.length !== 2 || !shaPattern.test(firstParent)) return false;
    const comparison = await getGithubJsonIfExists(
      `${prefix}/compare/${approved.baseSha}...${firstParent}`, (path) => reader.get(path)
    );
    if (!isJsonRecord(comparison) || comparison.status !== "ahead" ||
      getJsonString(comparison.merge_base_commit, "sha") !== approved.baseSha) return false;
  }
  const current = await readCurrent();
  const currentRef = await getGithubJsonIfExists(refPath, (path) => reader.get(path));
  return (
    !!current &&
    prCiScopeDescription(current) === expected &&
    isJsonRecord(currentRef) &&
    currentRef.ref === group.headRef &&
    getJsonString(currentRef.object, "sha") === group.headSha
  );
}

export async function verifyMergeGroupRun(
  reader: { get(path: string): Promise<unknown> },
  approved: PrCiScope,
  run: unknown,
  approvedBridge: string,
  readCurrent?: () => Promise<PrCiScope | undefined>
): Promise<MergeGroupSnapshot | undefined> {
  const identity = mergeGroupRunIdentity(approved.repository, run);
  if (
    !identity ||
    identity.prNumber !== approved.prNumber ||
    identity.targetBranch !== approved.targetBranch
  ) {
    return undefined;
  }
  const group = {
    baseRef: `refs/heads/${identity.targetBranch}`,
    baseSha: approved.baseSha,
    headRef: identity.headRef,
    headSha: identity.headSha,
  };
  const workflow = await getGithubJsonIfExists(
    `repos/${approved.repository}/contents/${mergeGroupWorkflowPath}?ref=${group.headSha}`,
    (path) => reader.get(path)
  );
  if (workflow === undefined || decodeGithubContent(workflow) !== approvedBridge) return undefined;
  return (await verifyMergeGroupSnapshot(reader, approved, group, readCurrent)) ? group : undefined;
}

export async function readCurrentTransferScope(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  headSha: string
): Promise<PrCiScope | undefined> {
  return readPrSnapshot(
    reader,
    repository,
    prNumber,
    headSha,
    (pull) => {
      const head = isJsonRecord(pull.head) ? pull.head : {};
      const base = isJsonRecord(pull.base) ? pull.base : {};
      const source = getJsonString(head, "ref");
      const target = getJsonString(base, "ref");
      return (
        isManagedBranchRef(source) &&
        isManagedBranchRef(target) &&
        source !== target &&
        getJsonString(head.repo, "full_name") === repository
      );
    },
    true
  );
}

export async function readCurrentStagedTransferScope(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  headSha: string,
  ref: string
): Promise<PrCiScope | undefined> {
  return readPrSnapshot(
    reader,
    repository,
    prNumber,
    headSha,
    (pull) =>
      isStagedTransferDirection(pull, repository) && getJsonString(pull.head, "ref") === ref,
    true
  );
}

async function readPrSnapshot(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  headSha: string,
  isDirectionAllowed: (pull: Record<string, unknown>) => boolean,
  isTransfer = false
): Promise<PrCiScope | undefined> {
  if (
    !repositoryPattern.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !shaPattern.test(headSha)
  ) {
    throw new CliError("Invalid PR CI scope request.", 65);
  }
  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    !isDirectionAllowed(pull) ||
    getJsonString(pull.head, "sha") !== headSha ||
    !isJsonRecord(pull.base) ||
    getJsonString(pull.base.repo, "full_name") !== repository
  ) {
    throw new CliError("PR CI scope no longer matches the admitted pull request.", 75);
  }
  const targetBranch = getJsonString(pull.base, "ref");
  if (isTransfer) {
    const source = getJsonString(pull.head, "ref");
    const sourceBranch = await reader.get(
      `repos/${repository}/branches/${encodeURIComponent(source)}`
    );
    if (!isJsonRecord(sourceBranch) || getJsonString(sourceBranch.commit, "sha") !== headSha) {
      return undefined;
    }
  }
  const branch = await reader.get(`repos/${repository}/branches/${targetBranch}`);
  const baseSha = isJsonRecord(branch) ? getJsonString(branch.commit, "sha") : "";
  const mergeRef = await getGithubJsonIfExists(
    `repos/${repository}/git/ref/pull/${prNumber}/merge`,
    (path) => reader.get(path)
  );
  const mergeSha = isJsonRecord(mergeRef) ? getJsonString(mergeRef.object, "sha") : "";
  if (!shaPattern.test(baseSha) || !shaPattern.test(mergeSha)) return undefined;
  const merge = await getGithubJsonIfExists(`repos/${repository}/git/commits/${mergeSha}`, (path) =>
    reader.get(path)
  );
  if (
    !isJsonRecord(merge) ||
    getJsonString(merge, "sha") !== mergeSha ||
    !Array.isArray(merge.parents) ||
    merge.parents.length !== 2 ||
    getJsonString(merge.parents[0], "sha") !== baseSha ||
    getJsonString(merge.parents[1], "sha") !== headSha
  ) {
    return undefined;
  }
  return { repository, prNumber, targetBranch, baseSha, headSha, mergeSha };
}
