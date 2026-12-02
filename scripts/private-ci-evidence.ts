import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  decodeGithubContent,
  getGithubJsonIfExists,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { evaluatePrTrust } from "./pr-trust.ts";
import { isPendingPrivateCiRun, PrivateCiPendingError } from "./private-ci-wait.ts";
import { CliError } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const workflowPath = ".github/workflows/private-source-ci.yml";
const prefix = "Private source verification / ";

export type PrivateCiIdentity = {
  repository: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  headBranch: string;
  targetBranch?: "main" | "dev";
  linuxShards: readonly string[];
  hasWindows: boolean;
};

export type VerifiedPrivateCi = { runId: number; runAttempt: number };

function fail(): never {
  throw new CliError("Private source CI evidence is absent, stale or incomplete.", 65);
}

function assertIdentity(identity: PrivateCiIdentity): void {
  if (
    (identity.targetBranch !== undefined &&
      identity.targetBranch !== "main" &&
      identity.targetBranch !== "dev") ||
    !repositoryPattern.test(identity.repository) ||
    !Number.isSafeInteger(identity.prNumber) ||
    identity.prNumber < 1 ||
    !shaPattern.test(identity.baseSha) ||
    !shaPattern.test(identity.headSha) ||
    !/^[A-Za-z0-9._/-]{1,200}$/.test(identity.headBranch) ||
    identity.linuxShards.length < 1 ||
    identity.linuxShards.length > 8 ||
    new Set(identity.linuxShards).size !== identity.linuxShards.length ||
    identity.linuxShards.some((shard) => !/^[a-z][a-z0-9-]{0,31}$/.test(shard))
  ) {
    fail();
  }
}

function expectedRunTitle(identity: PrivateCiIdentity): string {
  const lane = identity.targetBranch === "dev" ? "private-ci-dev" : "private-ci";
  return `${lane}-${identity.prNumber}-${identity.baseSha}-${identity.headSha}`;
}

function matchingPullRequest(value: unknown, identity: PrivateCiIdentity): boolean {
  const pullRequests = getJsonArray(value, "pull_requests");
  if (pullRequests.length === 0) return true;
  return pullRequests.some((pull) => {
    if (!isJsonRecord(pull) || !isJsonRecord(pull.head) || !isJsonRecord(pull.base)) return false;
    return (
      getJsonNumber(pull, "number") === identity.prNumber &&
      getJsonString(pull.head, "sha") === identity.headSha &&
      getJsonString(pull.head, "ref") === identity.headBranch &&
      getJsonString(pull.base, "sha") === identity.baseSha &&
      (identity.targetBranch === undefined ||
        getJsonString(pull.base, "ref") === identity.targetBranch)
    );
  });
}

function matchingRun(value: unknown, identity: PrivateCiIdentity, defaultBranch: string): boolean {
  if (!isJsonRecord(value)) return false;
  const repo = value.repository;
  const repoId = getJsonNumber(repo, "id");
  // GitHub exposes the workflow run-name override in the REST `name` field.
  const runName = getJsonString(value, "name");
  const displayTitle = getJsonString(value, "display_title");
  const path = getJsonString(value, "path");
  const expected = expectedRunTitle(identity);
  const pathMatches =
    path === workflowPath ||
    path === `${workflowPath}@${defaultBranch}` ||
    path === `${workflowPath}@refs/heads/${defaultBranch}`;
  return (
    isJsonRecord(repo) &&
    getJsonString(repo, "full_name") === identity.repository &&
    repoId > 0 &&
    runName === expected &&
    getJsonNumber(value, "workflow_id") > 0 &&
    pathMatches &&
    getJsonString(value, "event") === "pull_request_target" &&
    shaPattern.test(getJsonString(value, "head_sha")) &&
    getJsonNumber(value, "id") > 0 &&
    Number.isSafeInteger(getJsonNumber(value, "id")) &&
    displayTitle === expected &&
    matchingPullRequest(value, identity)
  );
}

function expectedJobNames(identity: PrivateCiIdentity): Set<string> {
  return new Set([
    `${prefix}Verify caller and trusted CI plan`,
    `${prefix}Private security and dependency integrity`,
    ...identity.linuxShards.map((shard) => `${prefix}Private Linux (${shard})`),
    `${prefix}Private Windows`,
  ]);
}

type SelectedPrivateCiRun = VerifiedPrivateCi & { runHeadSha: string };

function selectSuccessfulPrivateCiRun(
  identity: PrivateCiIdentity,
  runsResponse: unknown,
  defaultBranch: string
): SelectedPrivateCiRun {
  assertIdentity(identity);
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(defaultBranch)) fail();
  if (!isJsonRecord(runsResponse) || !Array.isArray(runsResponse.workflow_runs)) fail();
  const runs = getJsonArray(runsResponse, "workflow_runs");
  if (
    typeof runsResponse.total_count !== "number" ||
    !Number.isSafeInteger(runsResponse.total_count) ||
    runsResponse.total_count < 0 ||
    runsResponse.total_count < runs.length
  ) {
    fail();
  }
  const matches = runs.filter((run) => matchingRun(run, identity, defaultBranch));
  if (matches.length === 0) throw new PrivateCiPendingError();
  const run = matches.sort((a, b) => getJsonNumber(b, "id") - getJsonNumber(a, "id"))[0];
  if (!isJsonRecord(run)) fail();
  const status = getJsonString(run, "status");
  if (isPendingPrivateCiRun(status)) throw new PrivateCiPendingError();
  if (status !== "completed" || getJsonString(run, "conclusion") !== "success") fail();
  const runId = getJsonNumber(run, "id");
  const runAttempt = getJsonNumber(run, "run_attempt");
  const runHeadSha = getJsonString(run, "head_sha");
  if (!Number.isSafeInteger(runAttempt) || runAttempt < 1 || !shaPattern.test(runHeadSha)) fail();

  return { runId, runAttempt, runHeadSha };
}

export function verifyPrivateCiEvidence(
  identity: PrivateCiIdentity,
  runsResponse: unknown,
  jobsResponse: unknown,
  defaultBranch = "main"
): VerifiedPrivateCi {
  const { runId, runAttempt } = selectSuccessfulPrivateCiRun(identity, runsResponse, defaultBranch);
  if (!isJsonRecord(jobsResponse)) fail();
  const jobs = getJsonArray(jobsResponse, "jobs");
  if (
    typeof jobsResponse.total_count !== "number" ||
    !Number.isSafeInteger(jobsResponse.total_count) ||
    jobsResponse.total_count < 0 ||
    jobsResponse.total_count !== jobs.length
  ) {
    fail();
  }
  const expected = expectedJobNames(identity);
  // Older approved callers may not expose the aggregate job. If present, it is
  // still part of the evidence and must pass; all underlying jobs remain required.
  const optional = new Set([`${prefix}Private CI / Final gate`]);
  const seen = new Set<string>();
  for (const job of jobs) {
    if (!isJsonRecord(job)) fail();
    const name = getJsonString(job, "name");
    if (
      (!expected.has(name) && !optional.has(name)) ||
      seen.has(name) ||
      getJsonNumber(job, "run_id") !== runId ||
      getJsonString(job, "status") !== "completed"
    ) {
      fail();
    }
    const conclusion = getJsonString(job, "conclusion");
    if (name === `${prefix}Private Windows` && !identity.hasWindows) {
      if (conclusion !== "skipped") fail();
    } else if (conclusion !== "success") {
      fail();
    }
    seen.add(name);
  }
  if ([...expected].some((name) => !seen.has(name))) fail();
  return { runId, runAttempt };
}

export async function hasApprovedPrivateCiCaller(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  baseSha: string
): Promise<boolean> {
  if (!repositoryPattern.test(repository) || !shaPattern.test(baseSha)) return false;
  // A run title is trusted only when its caller is the audited workflow on the exact PR base.
  const [caller, policyText] = await Promise.all([
    getGithubJsonIfExists(`repos/${repository}/contents/${workflowPath}?ref=${baseSha}`, (path) =>
      reader.get(path)
    ),
    readFile("policies/security.json", "utf8"),
  ]);
  const policy: unknown = JSON.parse(policyText);
  if (!isJsonRecord(caller) || !isJsonRecord(policy)) return false;
  if (getJsonString(caller, "path") !== workflowPath || getJsonString(caller, "type") !== "file") {
    return false;
  }
  const matches = getJsonArray(policy, "approved_workflows").filter(
    (item) => isJsonRecord(item) && getJsonString(item, "path") === workflowPath
  );
  const content = decodeGithubContent(caller);
  const actualHash = createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex");
  return matches.some((item) => getJsonString(item, "sha256") === actualHash);
}

export async function isApprovedPrivateCiBootstrap(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  baseSha: string,
  headSha: string,
  isManagedTransfer = false
): Promise<boolean> {
  if (
    !repositoryPattern.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !shaPattern.test(baseSha) ||
    !shaPattern.test(headSha)
  )
    return false;
  const root = `repos/${repository}`;
  const baseCaller = await getGithubJsonIfExists(
    `${root}/contents/${workflowPath}?ref=${baseSha}`,
    (path) => reader.get(path)
  );
  const template = await readFile("templates/bridge/private-source-ci.yml", "utf8");
  const isUpgrade = baseCaller !== undefined;
  if (isUpgrade) {
    if (
      !isJsonRecord(baseCaller) ||
      baseCaller.type !== "file" ||
      !(await hasApprovedPrivateCiCaller(reader, repository, baseSha))
    )
      return false;
    const previous = decodeGithubContent(baseCaller);
    const previousPin = /private-source-ci\.yml@([a-f0-9]{40})/.exec(previous)?.[1];
    if (
      !previousPin ||
      previous === template ||
      previous !==
        template
          .replace(/private-source-ci\.yml@[a-f0-9]{40}/, "private-source-ci.yml@" + previousPin)
          .replace(/action_worker_sha: [a-f0-9]{40}/, "action_worker_sha: " + previousPin)
    )
      return false;
  }
  const pull = await reader.get(`${root}/pulls/${prNumber}`);
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    pull.number !== prNumber ||
    !isJsonRecord(pull.base) ||
    !isJsonRecord(pull.head) ||
    !isJsonRecord(pull.base.repo) ||
    pull.base.repo.private !== true ||
    getJsonString(pull.base.repo, "full_name") !== repository ||
    getJsonString(pull.head.repo, "full_name") !== repository ||
    getJsonString(pull.base, "ref") !== (isManagedTransfer ? "main" : "dev") ||
    getJsonString(pull.base, "sha") !== baseSha ||
    getJsonString(pull.head, "sha") !== headSha ||
    (isManagedTransfer
      ? getJsonString(pull.head, "ref") !== "dev" || pull.draft !== false
      : !getJsonString(pull.head, "ref") ||
        /^(?:main|dev|aw-transfer(?:\/.*)?)$/.test(getJsonString(pull.head, "ref"))) ||
    !evaluatePrTrust(pull, [], headSha).trusted
  )
    return false;
  const commit = await reader.get(`${root}/git/commits/${headSha}`);
  if (!isJsonRecord(commit) || !Array.isArray(commit.parents) || commit.parents.length !== 1) {
    return false;
  }
  const parent = getJsonString(commit.parents[0], "sha");
  if (!shaPattern.test(parent)) return false;
  if (parent !== baseSha) {
    if (!isUpgrade || !isManagedTransfer) return false;
    const [basis, target] = await Promise.all([
      reader.get(`${root}/git/commits/${parent}`),
      reader.get(`${root}/git/commits/${baseSha}`),
    ]);
    const basisTree = isJsonRecord(basis) ? getJsonString(basis.tree, "sha") : "";
    if (
      !isJsonRecord(basis) ||
      basis.sha !== parent ||
      !isJsonRecord(target) ||
      target.sha !== baseSha ||
      !shaPattern.test(basisTree) ||
      getJsonString(target.tree, "sha") !== basisTree
    )
      return false;
  }
  const comparison = await reader.get(`${root}/compare/${parent}...${headSha}`);
  if (
    !isJsonRecord(comparison) ||
    comparison.status !== "ahead" ||
    comparison.ahead_by !== 1 ||
    comparison.behind_by !== 0 ||
    getJsonString(comparison.merge_base_commit, "sha") !== parent ||
    !isJsonRecord(commit) ||
    commit.sha !== headSha ||
    !Array.isArray(commit.parents) ||
    commit.parents.length !== 1 ||
    getJsonString(commit.parents[0], "sha") !== parent ||
    !Array.isArray(comparison.files) ||
    comparison.files.length !== 2
  )
    return false;
  const files = comparison.files;
  if (
    !files.some(
      (file) =>
        isJsonRecord(file) &&
        file.filename === workflowPath &&
        file.status === (isUpgrade ? "modified" : "added")
    ) ||
    !files.some(
      (file) => isJsonRecord(file) && file.filename === "CHANGELOG.md" && file.status === "modified"
    )
  )
    return false;
  const [tree, caller, before, after] = await Promise.all([
    reader.get(`${root}/git/trees/${headSha}?recursive=1`),
    reader.get(`${root}/contents/${workflowPath}?ref=${headSha}`),
    reader.get(`${root}/contents/CHANGELOG.md?ref=${baseSha}`),
    reader.get(`${root}/contents/CHANGELOG.md?ref=${headSha}`),
  ]);
  if (!isJsonRecord(tree) || tree.truncated !== false || !Array.isArray(tree.tree)) return false;
  for (const path of [workflowPath, "CHANGELOG.md"]) {
    if (
      !tree.tree.some(
        (entry) =>
          isJsonRecord(entry) &&
          entry.path === path &&
          entry.type === "blob" &&
          entry.mode === "100644"
      )
    )
      return false;
  }
  if (
    !isJsonRecord(caller) ||
    caller.type !== "file" ||
    !isJsonRecord(before) ||
    before.type !== "file" ||
    !isJsonRecord(after) ||
    after.type !== "file"
  )
    return false;
  const oldLog = decodeGithubContent(before);
  const anchor = "## [Unreleased]\n";
  let entry = isUpgrade
    ? "- 维护: 升级中央批准的私有源码持续集成调用入口。"
    : "- 维护: 初始化中央批准的私有源码持续集成调用入口。";
  const previousEntries = oldLog.split("\n");
  if (isUpgrade && previousEntries.includes(entry)) {
    const pin = /private-source-ci\.yml@([a-f0-9]{40})/.exec(template)?.[1];
    if (!pin) return false;
    entry = `- 维护: 升级中央批准的私有源码持续集成调用入口至 ${pin}。`;
  }
  return (
    decodeGithubContent(caller) === template &&
    (await hasApprovedPrivateCiCaller(reader, repository, headSha)) &&
    oldLog.split(anchor).length === 2 &&
    !previousEntries.includes(entry) &&
    decodeGithubContent(after) === oldLog.replace(anchor, `${anchor}\n${entry}\n`)
  );
}

export async function hasAdmittedPrivateDevCi(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  baseSha: string,
  headSha: string
): Promise<boolean> {
  return (
    (await hasApprovedPrivateCiCaller(reader, repository, baseSha)) ||
    (await isApprovedPrivateCiBootstrap(reader, repository, prNumber, baseSha, headSha))
  );
}

export async function fetchAndVerifyPrivateCiEvidence(
  reader: { get(path: string): Promise<unknown> },
  identity: PrivateCiIdentity
): Promise<VerifiedPrivateCi> {
  assertIdentity(identity);
  const repo = identity.repository;
  const repository = await reader.get(`repos/${repo}`);
  if (!isJsonRecord(repository)) fail();
  const defaultBranch = getJsonString(repository, "default_branch");
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(defaultBranch)) fail();
  if (!(await hasApprovedPrivateCiCaller(reader, repo, identity.baseSha))) fail();

  const defaultBranchInfo = await reader.get(`repos/${repo}/branches/${defaultBranch}`);
  if (!isJsonRecord(defaultBranchInfo) || !isJsonRecord(defaultBranchInfo.commit)) fail();
  const defaultBranchSha = getJsonString(defaultBranchInfo.commit, "sha");
  if (!shaPattern.test(defaultBranchSha)) fail();
  if (!(await hasApprovedPrivateCiCaller(reader, repo, defaultBranchSha))) fail();

  // pull_request_target runs execute the default-branch workflow. Their run
  // metadata is not the PR head identity, so bind the run through its title,
  // workflow path, associated PR (when exposed), and approved workflow refs.
  const runs = await reader.get(
    `repos/${repo}/actions/workflows/private-source-ci.yml/runs?event=pull_request_target&per_page=100`
  );
  const selected = selectSuccessfulPrivateCiRun(identity, runs, defaultBranch);
  if (
    selected.runHeadSha !== defaultBranchSha &&
    !(await hasApprovedPrivateCiCaller(reader, repo, selected.runHeadSha))
  ) {
    fail();
  }
  const jobs = await reader.get(
    `repos/${repo}/actions/runs/${selected.runId}/jobs?per_page=100&filter=latest`
  );
  return verifyPrivateCiEvidence(identity, runs, jobs, defaultBranch);
}

export type NativePrivateCiRequest = {
  repository: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  mergeSha: string;
  targetBranch?: "main" | "dev";
  linuxShards: readonly string[];
  hasWindows: boolean;
};

/** Validate immutable PR and merge parents before accepting source-owned CI results. */
export async function fetchAndVerifyPrivateCiForPull(
  reader: { get(path: string): Promise<unknown> },
  request: NativePrivateCiRequest
): Promise<VerifiedPrivateCi | { bootstrap: true }> {
  if (
    (request.targetBranch !== undefined &&
      request.targetBranch !== "main" &&
      request.targetBranch !== "dev") ||
    !repositoryPattern.test(request.repository) ||
    !Number.isSafeInteger(request.prNumber) ||
    request.prNumber < 1 ||
    !shaPattern.test(request.baseSha) ||
    !shaPattern.test(request.headSha) ||
    !shaPattern.test(request.mergeSha)
  ) {
    fail();
  }
  const repo = request.repository;
  const [repository, pull, merge] = await Promise.all([
    reader.get(`repos/${repo}`),
    reader.get(`repos/${repo}/pulls/${request.prNumber}`),
    reader.get(`repos/${repo}/git/commits/${request.mergeSha}`),
  ]);
  if (
    !isJsonRecord(repository) ||
    repository.private !== true ||
    getJsonString(repository, "full_name") !== repo ||
    !isJsonRecord(pull) ||
    getJsonNumber(pull, "number") !== request.prNumber ||
    !isJsonRecord(pull.base) ||
    !isJsonRecord(pull.head) ||
    !isJsonRecord(pull.base.repo) ||
    !isJsonRecord(pull.head.repo) ||
    getJsonString(pull.base.repo, "full_name") !== repo ||
    getJsonString(pull.head.repo, "full_name") !== repo ||
    !isJsonRecord(merge) ||
    getJsonString(merge, "sha") !== request.mergeSha
  ) {
    fail();
  }
  const state = getJsonString(pull, "state");
  const baseRef = getJsonString(pull.base, "ref");
  const baseSha = getJsonString(pull.base, "sha");
  const headSha = getJsonString(pull.head, "sha");
  if (
    (state !== "open" && state !== "closed") ||
    !baseRef ||
    !shaPattern.test(baseSha) ||
    !shaPattern.test(headSha)
  ) {
    fail();
  }
  if (
    state === "closed" ||
    baseRef !== (request.targetBranch ?? "main") ||
    baseSha !== request.baseSha ||
    headSha !== request.headSha
  ) {
    throw new CliError("Private CI verification snapshot is no longer current.", 75);
  }
  const parents = getJsonArray(merge, "parents");
  if (
    parents.length !== 2 ||
    getJsonString(parents[0], "sha") !== request.baseSha ||
    getJsonString(parents[1], "sha") !== request.headSha
  ) {
    fail();
  }
  if (
    request.targetBranch === "dev" &&
    (await isApprovedPrivateCiBootstrap(
      reader,
      repo,
      request.prNumber,
      request.baseSha,
      request.headSha
    ))
  ) {
    const head = await reader.get(`repos/${repo}/git/commits/${request.headSha}`);
    if (
      !isJsonRecord(head) ||
      getJsonString(head.tree, "sha") !== getJsonString(merge.tree, "sha") ||
      !shaPattern.test(getJsonString(merge.tree, "sha"))
    )
      fail();
    return { bootstrap: true };
  }
  const identity: PrivateCiIdentity = {
    repository: repo,
    prNumber: request.prNumber,
    baseSha: request.baseSha,
    headSha: request.headSha,
    headBranch: getJsonString(pull.head, "ref"),
    ...(request.targetBranch ? { targetBranch: request.targetBranch } : {}),
    linuxShards: request.linuxShards,
    hasWindows: request.hasWindows,
  };
  return await fetchAndVerifyPrivateCiEvidence(reader, identity);
}
