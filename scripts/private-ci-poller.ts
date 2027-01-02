import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { privatePollerObservation, reportScheduleHistory } from "./intake-observability.ts";
import {
  decodeGithubContent,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  GithubHttpError,
  GithubReader,
  isJsonRecord,
  type JsonRecord,
} from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { hasVerifiedControlStatus, trustedControlRunId } from "./ci-evidence.ts";
import { readCurrentPrCiScope, type PrCiScope } from "./ci-scope-receipt.ts";
import { evaluatePrTrust } from "./pr-trust.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";
import { hasValidStatusAttestation, signedStatusDescription } from "./status-attestation.ts";
import { appendLines, CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const branchPattern = /^[A-Za-z0-9._/-]{1,200}$/;
const requestIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const centralWorkflowPath = ".github/workflows/central-ci-dispatch.yml";
const defaultMaxTasks = 4;
const dispatchAttempts = 3;

export type PollerEventType = "pull_request" | "push";
export type PollerTaskState = "pending" | "running" | "passed" | "failed" | "stale";

export type PollerCandidate = {
  repository: string;
  eventType: PollerEventType;
  prNumber: number;
  baseSha: string;
  headSha: string;
  targetBranch: string;
};

export type PollerSource = "poller" | "manual";

export type PollerInput = {
  repository: string;
  prNumber?: number;
  baseSha?: string;
  headSha?: string;
  targetBranch?: string;
  force: boolean;
};

export type PollerRunFact = {
  id: number;
  status: string;
  conclusion: string;
  requestId: string;
};

export type PollerStatusFact = {
  state: string;
  targetUrl: string;
  description: string;
  runId: number | null;
  attested: boolean;
};

export type PollerObservation = {
  status?: PollerStatusFact;
  centralRuns: readonly PollerRunFact[];
  checkCount: number;
  centralCheckCount: number;
  finalState?: Extract<PollerTaskState, "passed" | "failed">;
  activeRun: boolean;
};

export type PollerDecision = {
  state: PollerTaskState;
  shouldDispatch: boolean;
  reason: string;
};

export class PollerError extends CliError {
  constructor(message: string, exitCode = 75) {
    super(message, exitCode);
    this.name = "PollerError";
  }
}

function assertRepository(repository: string): void {
  if (!repositoryPattern.test(repository)) {
    throw new PollerError("Repository must use the owner/name form.", 64);
  }
}

function assertSha(value: string, field: string): void {
  if (!shaPattern.test(value)) {
    throw new PollerError(`${field} must be a complete 40-character SHA.`, 64);
  }
}

function assertBranch(value: string, field: string): void {
  if (!branchPattern.test(value)) {
    throw new PollerError(`${field} is invalid.`, 64);
  }
}

function assertPrNumber(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PollerError("PR number must be a positive integer.", 64);
  }
}

export function taskKey(candidate: PollerCandidate): string {
  return [candidate.repository, candidate.eventType, candidate.prNumber, candidate.targetBranch, candidate.baseSha, candidate.headSha].join("|");
}

export function requestIdForTask(candidate: PollerCandidate): string {
  const digest = createHash("sha256").update(taskKey(candidate)).digest("hex");
  return `central-ci-${digest}`;
}

export function deduplicateCandidates(candidates: readonly PollerCandidate[]): PollerCandidate[] {
  const seen = new Set<string>();
  const unique: PollerCandidate[] = [];
  for (const candidate of candidates) {
    const key = taskKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return unique;
}

export function selectCandidates(
  candidates: readonly PollerCandidate[],
  limit: number,
  rotation: number
): PollerCandidate[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(rotation) || rotation < 0) {
    throw new PollerError("Private CI poller selection window is invalid.", 64);
  }
  const unique = deduplicateCandidates(candidates);
  if (unique.length <= limit) return unique;
  const start = rotation % unique.length;
  return Array.from({ length: limit }, (_, index) => unique[(start + index) % unique.length]!);
}

export function candidateFromPullRequest(
  repository: string,
  pull: unknown,
  requested: PollerInput
): PollerCandidate {
  return pullRequestCandidate(repository, pull, requested);
}

export function decidePollerTask(
  observation: PollerObservation,
  force = false
): PollerDecision {
  if (observation.activeRun) {
    return { state: "running", shouldDispatch: false, reason: "central CI is already running" };
  }
  if (force) {
    return { state: "pending", shouldDispatch: true, reason: "manual revalidation was requested" };
  }
  if (observation.finalState === "passed") {
    return { state: "passed", shouldDispatch: false, reason: "central CI has a final success" };
  }
  if (observation.finalState === "failed") {
    return { state: "failed", shouldDispatch: false, reason: "central CI has a final failure" };
  }
  return {
    state: "pending",
    shouldDispatch: true,
    reason: observation.centralRuns.length
      ? "central CI has no final result"
      : "central CI result is missing",
  };
}

export function parsePollerInput(env: NodeJS.ProcessEnv = process.env): PollerInput {
  const repository = (env.AW_POLLER_REPOSITORY ?? "").trim();
  const rawPr = (env.AW_POLLER_PR_NUMBER ?? "").trim();
  const baseSha = (env.AW_POLLER_BASE_SHA ?? "").trim();
  const headSha = (env.AW_POLLER_HEAD_SHA ?? "").trim();
  const targetBranch = (env.AW_POLLER_TARGET_BRANCH ?? "").trim();
  const force = env.AW_POLLER_FORCE === "true";
  if (!repository && (rawPr || baseSha || headSha || targetBranch || force)) {
    throw new PollerError("Manual poller inputs require AW_POLLER_REPOSITORY.", 64);
  }
  if (repository) assertRepository(repository);
  if (rawPr && !/^[1-9][0-9]*$/.test(rawPr)) {
    throw new PollerError("AW_POLLER_PR_NUMBER must be a positive integer.", 64);
  }
  if (Boolean(baseSha) !== Boolean(headSha)) {
    throw new PollerError("Manual SHA selection requires both base_sha and head_sha.", 64);
  }
  if (baseSha) assertSha(baseSha, "AW_POLLER_BASE_SHA");
  if (headSha) assertSha(headSha, "AW_POLLER_HEAD_SHA");
  if (targetBranch) assertBranch(targetBranch, "AW_POLLER_TARGET_BRANCH");
  return {
    repository,
    ...(rawPr ? { prNumber: Number(rawPr) } : {}),
    ...(baseSha ? { baseSha } : {}),
    ...(headSha ? { headSha } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    force,
  };
}

export function resolvePollerRepositories(
  pilots: readonly string[],
  callers: readonly string[],
  accessPolicy: Record<string, readonly string[]>,
  requested = ""
): string[] {
  const enrolled = new Set<string>();
  for (const repository of [...pilots, ...callers]) {
    assertRepository(repository);
    enrolled.add(repository);
  }
  if (requested) {
    assertRepository(requested);
    if (!enrolled.has(requested)) {
      throw new PollerError("The requested repository is not registered in private CI policies.", 77);
    }
    if (!accessPolicy[requested]?.includes("pr")) {
      throw new PollerError("The requested repository is not granted central PR CI access.", 77);
    }
    return [requested];
  }
  return [...enrolled]
    .filter((repository) => accessPolicy[repository]?.includes("pr"))
    .sort();
}

export function pollerPayload(
  candidate: PollerCandidate,
  source: PollerSource,
  force = false
): JsonRecord {
  const requestId = requestIdForTask(candidate);
  return {
    event_type: "run-central-ci",
    client_payload: {
      schema_version: "1",
      repository: candidate.repository,
      pr_number: candidate.prNumber,
      base_sha: candidate.baseSha,
      head_sha: candidate.headSha,
      target_branch: candidate.targetBranch,
      source,
      request_id: requestId,
      ...(force ? { force: true } : {}),
    },
  };
}

export async function dispatchWithRetry(
  dispatch: () => Promise<void>,
  attempts = dispatchAttempts,
  wait: (milliseconds: number) => Promise<void> = async (milliseconds) => {
    if (milliseconds > 0) await new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
): Promise<void> {
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new PollerError("repository_dispatch retry count is invalid.", 65);
  }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await dispatch();
      return;
    } catch (error) {
      const retryable =
        (error instanceof GithubHttpError && [408, 429, 500, 502, 503, 504].includes(error.status)) ||
        (error instanceof CliError && error.exitCode === 75) ||
        (error instanceof Error && /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/.test(error.message));
      if (!retryable || attempt === attempts) throw new PollerError("repository_dispatch failed after a bounded retry policy.", 75);
      await wait(attempt * 1_000);
    }
  }
  throw new PollerError("repository_dispatch failed after bounded retries.", 75);
}

function policyRepositories(value: unknown, field: string): string[] {
  if (!isJsonRecord(value) || !Array.isArray(value[field])) {
    throw new PollerError(`Private CI policy field ${field} is invalid.`, 65);
  }
  const values = value[field];
  if (
    !values.every((item) => typeof item === "string" && repositoryPattern.test(item)) ||
    new Set(values).size !== values.length
  ) {
    throw new PollerError(`Private CI policy field ${field} contains invalid repositories.`, 65);
  }
  return values as string[];
}

async function loadPollerScope(): Promise<{
  pilots: string[];
  callers: string[];
  access: Record<string, readonly string[]>;
}> {
  const [pilotText, callerText, accessText] = await Promise.all([
    readFile("policies/private-ci-pilots.json", "utf8"),
    readFile("policies/private-ref-callers.json", "utf8"),
    readFile("policies/repository-access.json", "utf8"),
  ]);
  const pilotValue: unknown = JSON.parse(pilotText);
  const callerValue: unknown = JSON.parse(callerText);
  const accessValue: unknown = JSON.parse(accessText);
  if (!isJsonRecord(accessValue) || !isJsonRecord(accessValue.grants)) {
    throw new PollerError("Repository access policy is invalid.", 65);
  }
  const access: Record<string, readonly string[]> = {};
  for (const [repository, capabilities] of Object.entries(accessValue.grants)) {
    if (!Array.isArray(capabilities) || !capabilities.every((item) => typeof item === "string")) {
      throw new PollerError("Repository access policy contains invalid capabilities.", 65);
    }
    access[repository] = capabilities;
  }
  const callers =
    isJsonRecord(callerValue) && Array.isArray(callerValue.callers)
      ? callerValue.callers.map((item) => {
          if (!isJsonRecord(item) || typeof item.repository !== "string") {
            throw new PollerError("Private CI caller policy is invalid.", 65);
          }
          return item.repository;
        })
      : [];
  return {
    pilots: policyRepositories(pilotValue, "repositories"),
    callers,
    access,
  };
}

function safePathBranch(branch: string): string {
  return encodeURIComponent(branch);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) {
    throw new PollerError(`${field} is missing from the GitHub response.`, 65);
  }
  return value;
}

function repositoryMetadata(value: unknown, repository: string): { defaultBranch: string; private: boolean } {
  if (!isJsonRecord(value) || getJsonString(value, "full_name") !== repository) {
    throw new PollerError(`Repository identity could not be verified: ${repository}.`, 75);
  }
  const branch = getJsonString(value, "default_branch");
  if (!branchPattern.test(branch) || typeof value.private !== "boolean") {
    throw new PollerError(`Repository metadata is incomplete: ${repository}.`, 65);
  }
  return { defaultBranch: branch, private: value.private };
}

function pullRequestCandidate(
  repository: string,
  pull: unknown,
  requested: PollerInput
): PollerCandidate {
  if (!isJsonRecord(pull) || !isJsonRecord(pull.base) || !isJsonRecord(pull.head)) {
    throw new PollerError(`PR metadata is invalid: ${repository}.`, 65);
  }
  const number = getJsonNumber(pull, "number");
  assertPrNumber(number);
  if (pull.state !== "open") {
    throw new PollerError(`PR ${repository}#${number} is closed; no new task will be started.`, 75);
  }
  const baseRepo = isJsonRecord(pull.base.repo) ? getJsonString(pull.base.repo, "full_name") : "";
  const headRepo = isJsonRecord(pull.head.repo) ? getJsonString(pull.head.repo, "full_name") : "";
  const targetBranch = getJsonString(pull.base, "ref");
  const baseSha = getJsonString(pull.base, "sha");
  const headSha = getJsonString(pull.head, "sha");
  if (baseRepo !== repository || headRepo !== repository) {
    throw new PollerError(`PR ${repository}#${number} is not a same-repository private PR.`, 77);
  }
  assertBranch(targetBranch, "PR base branch");
  assertSha(baseSha, "PR base SHA");
  assertSha(headSha, "PR head SHA");
  if (requested.prNumber !== undefined && requested.prNumber !== number) {
    throw new PollerError("The requested PR number does not match the GitHub response.", 75);
  }
  if (requested.baseSha && requested.baseSha !== baseSha) {
    throw new PollerError("PR base SHA changed; the requested task is stale.", 75);
  }
  if (requested.headSha && requested.headSha !== headSha) {
    throw new PollerError("PR head SHA was replaced by a newer commit; the requested task is stale.", 75);
  }
  if (requested.targetBranch && requested.targetBranch !== targetBranch) {
    throw new PollerError("PR target branch changed; the requested task is stale.", 75);
  }
  // Apply the same author trust decision before selection as central CI does
  // before checkout. An inconsistent visibility record cannot gain public bot trust.
  if (!isJsonRecord(pull.base.repo) || pull.base.repo.private !== true) {
    throw new PollerError("Private PR repository visibility could not be verified.", 77);
  }
  if (!evaluatePrTrust(pull, [], headSha).trusted) {
    throw new PollerError("PR author does not have central CI authorization.", 77);
  }
  return {
    repository,
    eventType: "pull_request",
    prNumber: number,
    baseSha,
    headSha,
    targetBranch,
  };
}

function branchCandidate(
  repository: string,
  branch: string,
  headSha: string,
  baseSha: string,
  requested: PollerInput
): PollerCandidate {
  assertBranch(branch, "Target branch");
  assertSha(headSha, "Branch head SHA");
  assertSha(baseSha, "Branch base SHA");
  if (requested.prNumber !== undefined) {
    throw new PollerError("A branch task cannot include a PR number.", 64);
  }
  if (requested.baseSha && requested.baseSha !== baseSha) {
    throw new PollerError("Branch base SHA changed; the requested task is stale.", 75);
  }
  if (requested.headSha && requested.headSha !== headSha) {
    throw new PollerError("Branch head SHA was replaced by a newer commit; the requested task is stale.", 75);
  }
  if (requested.targetBranch && requested.targetBranch !== branch) {
    throw new PollerError("Target branch changed; the requested task is stale.", 75);
  }
  return {
    repository,
    eventType: "push",
    prNumber: 0,
    baseSha,
    headSha,
    targetBranch: branch,
  };
}

async function requireCentralCiScript(
  reader: { get(path: string): Promise<unknown> },
  candidate: PollerCandidate,
  ref: string
): Promise<void> {
  const response = await reader.get(
    `repos/${candidate.repository}/contents/.github/scripts/central-ci.sh?ref=${ref}`
  );
  if (!isJsonRecord(response) || response.type !== "file") {
    throw new PollerError("Private branch CI control is unavailable at the required SHA.", 65);
  }
  if (!decodeGithubContent(response).trim()) {
    throw new PollerError("Private branch CI control is empty at the required SHA.", 65);
  }
}

async function readPullCandidate(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  prNumber: number,
  requested: PollerInput
): Promise<PollerCandidate> {
  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  return pullRequestCandidate(repository, pull, requested);
}

async function readBranchCandidate(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  defaultBranchName: string,
  requested: PollerInput
): Promise<PollerCandidate> {
  const branch = await reader.get(
    `repos/${repository}/branches/${safePathBranch(requested.targetBranch ?? defaultBranchName)}`
  );
  if (!isJsonRecord(branch) || !isJsonRecord(branch.commit)) {
    throw new PollerError(`Branch metadata is invalid: ${repository}/${defaultBranchName}.`, 65);
  }
  const headSha = requiredString(branch.commit.sha, "Branch head SHA");
  const commit = await reader.get(`repos/${repository}/git/commits/${headSha}`);
  const parents = getJsonArray(commit, "parents");
  const parent = parents.length > 0 && isJsonRecord(parents[0]) ? getJsonString(parents[0], "sha") : headSha;
  const candidate = branchCandidate(
    repository,
    requested.targetBranch ?? defaultBranchName,
    headSha,
    shaPattern.test(parent) ? parent : headSha,
    requested
  );
  // Default-branch private CI still verifies source-owned workflow evidence.
  // PRs use the central sandbox and deliberately do not require this file.
  await requireCentralCiScript(reader, candidate, candidate.headSha);
  return candidate;
}

async function readOpenPullRequests(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  maxPages = 20
): Promise<unknown[]> {
  const pulls: unknown[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await reader.get(
      `repos/${repository}/pulls?state=open&per_page=100&page=${page}`
    );
    if (!Array.isArray(response)) throw new PollerError(`Open PR response is invalid: ${repository}.`, 65);
    pulls.push(...response);
    if (response.length < 100) return pulls;
  }
  throw new PollerError(`Open PR scan exceeded its page limit: ${repository}.`, 75);
}

function centralRunRequestId(value: unknown): string {
  if (!isJsonRecord(value)) return "";
  for (const field of ["display_title", "name"]) {
    const title = getJsonString(value, field);
    if (title === "Central CI") return "";
    const match = /^Central CI\s+([A-Za-z0-9._:-]{1,128})$/.exec(title);
    if (match?.[1]) return match[1];
    if (requestIdPattern.test(title) && title.startsWith("central-ci-")) return title;
  }
  return "";
}

function centralRunFact(
  value: unknown,
  requestId: string,
  controlRepository: string
): PollerRunFact | undefined {
  if (!isJsonRecord(value)) return undefined;
  const id = getJsonNumber(value, "id");
  const repository = getJsonString(value.repository, "full_name");
  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    repository !== controlRepository ||
    getJsonString(value, "path") !== centralWorkflowPath ||
    getJsonString(value, "event") !== "repository_dispatch" ||
    centralRunRequestId(value) !== requestId
  ) {
    return undefined;
  }
  return {
    id,
    status: getJsonString(value, "status"),
    conclusion: getJsonString(value, "conclusion"),
    requestId,
  };
}

function activeStatus(status: string): boolean {
  return ["queued", "in_progress", "pending", "waiting", "requested"].includes(status);
}

function finalConclusion(conclusion: string): boolean {
  return ["success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped"].includes(
    conclusion
  );
}

function latestStatus(
  statuses: readonly unknown[],
  candidate: PollerCandidate,
  context: string,
  controlRepository: string
): PollerStatusFact | undefined {
  const matches = statuses
    .filter((item) => hasVerifiedStatus(item, candidate, context, controlRepository))
    .sort((left, right) => {
      const leftCreated = getJsonString(left, "created_at");
      const rightCreated = getJsonString(right, "created_at");
      return rightCreated.localeCompare(leftCreated) || getJsonNumber(right, "id") - getJsonNumber(left, "id");
    });
  const status = matches[0];
  if (!isJsonRecord(status)) return undefined;
  const targetUrl = getJsonString(status, "target_url");
  return {
    state: getJsonString(status, "state"),
    targetUrl,
    description: getJsonString(status, "description"),
    runId: trustedControlRunId(targetUrl, controlRepository),
    attested: true,
  };
}

export function statusHistoryValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return isJsonRecord(value) && Array.isArray(value.statuses) ? value.statuses : [];
}

function hasVerifiedStatus(
  value: unknown,
  candidate: PollerCandidate,
  context: string,
  controlRepository: string
): boolean {
  if (!isJsonRecord(value)) return false;
  return (
    hasStatusShape(value) &&
    getJsonString(value, "context") === context &&
    trustedControlRunId(getJsonString(value, "target_url"), controlRepository) !== null &&
    // The poller must not let an unsigned status shadow a valid result or lease.
    (process.env.AW_STATUS_KEYRING ? hasAttestation(value, candidate, context) : false)
  );
}

function hasStatusShape(value: JsonRecord): boolean {
  return ["pending", "success", "failure", "error"].includes(getJsonString(value, "state"));
}

function hasAttestation(value: JsonRecord, candidate: PollerCandidate, context: string): boolean {
  return hasValidStatusAttestation(value, {
    repository: candidate.repository,
    sha: candidate.headSha,
    context,
  });
}

export async function observePollerCandidate(
  targetReader: { get(path: string): Promise<unknown> },
  controlReader: { get(path: string): Promise<unknown> },
  candidate: PollerCandidate,
  requestId: string,
  controlRepository: string
): Promise<PollerObservation> {
  const context = gateContextsForBranch(
    loadGateContract(),
    candidate.repository,
    candidate.targetBranch
  ).ci_evidence;
  const [statusResponse, statusHistory, checks, centralRunsResponse] = await Promise.all([
    targetReader.get(`repos/${candidate.repository}/commits/${candidate.headSha}/status`),
    targetReader.get(`repos/${candidate.repository}/commits/${candidate.headSha}/statuses?per_page=100`),
    targetReader.get(`repos/${candidate.repository}/commits/${candidate.headSha}/check-runs?per_page=100`),
    controlReader.get(
      `repos/${controlRepository}/actions/workflows/central-ci-dispatch.yml/runs?event=repository_dispatch&per_page=100`
    ),
  ]);
  const statusValues = statusHistoryValues(statusHistory);
  const combinedValues = isJsonRecord(statusResponse) ? getJsonArray(statusResponse, "statuses") : [];
  const status = latestStatus(
    statusValues.length > 0 ? statusValues : combinedValues,
    candidate,
    context,
    controlRepository
  );
  const checksValues = isJsonRecord(checks) ? getJsonArray(checks, "check_runs") : [];
  const centralCheckCount = checksValues.filter((item) => {
    if (!isJsonRecord(item)) return false;
    const name = `${getJsonString(item, "name")} ${getJsonString(item, "app")}`;
    return /central ci|action worker/i.test(name);
  }).length;
  const runValues = isJsonRecord(centralRunsResponse)
    ? getJsonArray(centralRunsResponse, "workflow_runs")
    : [];
  const centralRuns = runValues
    .map((run) => centralRunFact(run, requestId, controlRepository))
    .filter((run): run is PollerRunFact => run !== undefined);
  let finalState: Extract<PollerTaskState, "passed" | "failed"> | undefined;
  const activeTargetCheck = checksValues.some((item) => {
    if (!isJsonRecord(item) || !activeStatus(getJsonString(item, "status"))) return false;
    const name = `${getJsonString(item, "name")} ${getJsonString(item, "app")}`;
    if (!/central ci|action worker/i.test(name)) return false;
    return ["details_url", "html_url"].some(
      (field) => trustedControlRunId(getJsonString(item, field), controlRepository) !== null
    );
  });
  let activeRun = centralRuns.some((run) => activeStatus(run.status)) || activeTargetCheck;

  if (status?.runId) {
    const run = await controlReader.get(`repos/${controlRepository}/actions/runs/${status.runId}`);
    // A signed result belongs to one exact base/head request. A failed run from
    // an older base must not suppress the fresh dispatch for the current PR.
    const fact = centralRunFact(run, requestId, controlRepository);
    if (fact) {
      activeRun ||= activeStatus(fact.status);
      if (status.attested && fact.status === "completed" && finalConclusion(fact.conclusion)) {
        if (status.state === "success" && fact.conclusion === "success") finalState = "passed";
        if (["failure", "error"].includes(status.state)) finalState = "failed";
      }
    }
  }

  // A successful PR status is accepted only through the existing central verifier. This keeps
  // exact SHA, workflow provenance, signature and PR scope checks in the established path.
  if (!finalState && status?.state === "success" && status.attested && !activeRun) {
    let expectedPrScope: PrCiScope | undefined;
    if (candidate.prNumber > 0) {
      expectedPrScope = await readCurrentPrCiScope(
        targetReader,
        candidate.repository,
        candidate.prNumber,
        candidate.headSha,
        candidate.targetBranch
      );
    }
    const routed = {
      get: async (path: string): Promise<unknown> =>
        path.startsWith(`repos/${controlRepository}/`)
          ? controlReader.get(path)
          : targetReader.get(path),
    };
    if (
      await hasVerifiedControlStatus(routed, statusResponse, context, {
        controlRepository,
        targetRepository: candidate.repository,
        targetSha: candidate.headSha,
        expectedPrScope,
        runAttempts: 1,
      })
    ) {
      finalState = "passed";
    }
  }

  return {
    status,
    centralRuns,
    checkCount: checksValues.length,
    centralCheckCount,
    ...(finalState ? { finalState } : {}),
    activeRun,
  };
}

async function candidateForInput(
  targetReader: { get(path: string): Promise<unknown> },
  input: PollerInput
): Promise<PollerCandidate[]> {
  const repositoryResponse = await targetReader.get(`repos/${input.repository}`);
  const metadata = repositoryMetadata(repositoryResponse, input.repository);
  if (!metadata.private) {
    throw new PollerError(`Public repository ${input.repository} is not eligible for private CI polling.`, 77);
  }
  if (input.prNumber !== undefined) {
    return [await readPullCandidate(targetReader, input.repository, input.prNumber, input)];
  }
  return [await readBranchCandidate(targetReader, input.repository, metadata.defaultBranch, input)];
}

export async function readDefaultCandidates(
  targetReader: { get(path: string): Promise<unknown> },
  repositories: readonly string[],
  onSkippedBranch?: () => void,
  onBlockedPr?: () => void,
): Promise<PollerCandidate[]> {
  const candidates: PollerCandidate[] = [];
  for (const repository of repositories) {
    const metadata = repositoryMetadata(await targetReader.get(`repos/${repository}`), repository);
    if (!metadata.private) {
      console.log(`Private CI poller skipped public repository ${repository}.`);
      continue;
    }
    try {
      candidates.push(
        await readBranchCandidate(targetReader, repository, metadata.defaultBranch, {
          repository,
          force: false,
        })
      );
    } catch {
      // A broken source-owned branch workflow must not block centrally-run PR CI
      // for this repository or other private repositories in the scan.
      onSkippedBranch?.();
      console.log("Private branch CI candidate was skipped after validation failed.");
    }
    for (const pull of await readOpenPullRequests(targetReader, repository)) {
      try {
        candidates.push(pullRequestCandidate(repository, pull, { repository, force: false }));
      } catch (error) {
        if (!(error instanceof PollerError) || error.exitCode !== 77) throw error;
        // Keep authorization refusals out of the dispatch budget, not out of the audit.
        onBlockedPr?.();
      }
    }
  }
  return deduplicateCandidates(candidates);
}

export function errorReason(error: unknown, token = ""): string {
  const raw =
    error instanceof PollerError
      ? error.message
      : error instanceof GithubHttpError
        ? `GitHub HTTP ${error.status} (${error.kind})`
        : error instanceof Error
          ? error.name
          : "unknown error";
  const withoutToken = token ? raw.replaceAll(token, "[REDACTED]") : raw;
  return withoutToken.replace(/(?:Bearer|token|secret|password)[ =:]+[^\s,;]+/gi, "$1=[REDACTED]");
}

async function writePollerFailure(
  candidate: PollerCandidate,
  statusToken: string,
  reason: string,
  targetUrl: string
): Promise<void> {
  const description = `Private CI poller failed: ${reason}`.slice(0, 140);
  const context = gateContextsForBranch(
    loadGateContract(),
    candidate.repository,
    candidate.targetBranch
  ).ci_evidence;
  const signed = signedStatusDescription({
    repository: candidate.repository,
    sha: candidate.headSha,
    state: "failure",
    context,
    description,
    targetUrl,
  });
  await postGithubCommitStatus({
    repository: candidate.repository,
    sha: candidate.headSha,
    token: statusToken,
    state: "failure",
    context,
    description: signed,
    targetUrl,
  });
}

async function dispatchCandidate(
  candidate: PollerCandidate,
  source: PollerSource,
  force: boolean,
  controlRepository: string,
  dispatchToken: string
): Promise<void> {
  const payload = pollerPayload(candidate, source, force);
  await dispatchWithRetry(async () => {
    await runCommand(
      "gh",
      ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
      {
        env: { ...process.env, GH_TOKEN: dispatchToken },
        input: JSON.stringify(payload),
        timeoutMs: 30_000,
        maxBuffer: 1024 * 1024,
      }
    );
  });
}

async function main(): Promise<void> {
  const input = parsePollerInput();
  const targetToken = process.env.AW_POLLER_TARGET_READ_TOKEN ?? "";
  const statusToken = process.env.AW_POLLER_STATUS_TOKEN ?? "";
  const dispatchToken = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlToken = process.env.AW_CONTROL_TOKEN ?? process.env.GITHUB_TOKEN ?? "";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "fongap-labs/action-worker";
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  if (!targetToken || !statusToken || !dispatchToken || !controlToken) {
    throw new PollerError(
      "Private CI poller requires scoped target read, status write, dispatch, and control read tokens.",
      77
    );
  }
  assertRepository(controlRepository);
  const maxTasks = Number(process.env.AW_POLLER_MAX_TASKS ?? defaultMaxTasks);
  if (!Number.isSafeInteger(maxTasks) || maxTasks < 1 || maxTasks > 20) {
    throw new PollerError("AW_POLLER_MAX_TASKS must be an integer from 1 to 20.", 64);
  }
  const targetReader = new GithubReader(apiUrl, targetToken, { credential: "app" });
  const controlReader = new GithubReader(apiUrl, controlToken, { credential: "native" });
  const scope = await loadPollerScope();
  const repositories = resolvePollerRepositories(
    scope.pilots,
    scope.callers,
    scope.access,
    input.repository
  );
  const manual = Boolean(input.repository);
  let skipped = 0;
  let blocked = 0;
  const candidates = manual
    ? await candidateForInput(targetReader, input)
    : await readDefaultCandidates(targetReader, repositories, () => { skipped += 1; }, () => { blocked += 1; });
  const rotation = Number(process.env.GITHUB_RUN_NUMBER ?? "0");
  const selected = selectCandidates(candidates, maxTasks, Number.isSafeInteger(rotation) ? rotation : 0);
  const source: PollerSource = manual ? "manual" : "poller";
  const runUrl = `${(process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "")}/${controlRepository}/actions/runs/${process.env.GITHUB_RUN_ID ?? "0"}`;
  let dispatched = 0;
  let failed = 0;
  const states: Record<PollerTaskState, number> = { pending: 0, running: 0, passed: 0, failed: 0, stale: 0 };
  for (const candidate of selected) {
    try {
      const observation = await observePollerCandidate(
        targetReader,
        controlReader,
        candidate,
        requestIdForTask(candidate),
        controlRepository
      );
      const decision = decidePollerTask(observation, input.force);
      const observedState = decidePollerTask(observation).state;
      states[observedState] += 1;
      const taskId = requestIdForTask(candidate);
      console.log(
        `Private CI poller task id=${taskId} state=${decision.state} checks=${observation.checkCount} central_checks=${observation.centralCheckCount}`
      );
      if (!decision.shouldDispatch) continue;
      await dispatchCandidate(candidate, source, input.force, controlRepository, dispatchToken);
      dispatched += 1;
      console.log(`Private CI poller dispatched request_id=${requestIdForTask(candidate)} source=${source}.`);
    } catch (error) {
      failed += 1;
      const reason = errorReason(error, targetToken);
      console.error(
        `::error::Private CI poller failed task_id=${requestIdForTask(candidate)} reason=${reason}`
      );
      try {
        await writePollerFailure(candidate, statusToken, reason, runUrl);
      } catch {
        console.error(
          `::error::Private CI poller could not write failure status task_id=${requestIdForTask(candidate)}.`
        );
      }
    }
  }
  const observation = privatePollerObservation(candidates.length, selected.length, states, dispatched, failed, skipped, blocked);
  console.log(JSON.stringify({ private_ci_poller: observation }));
  try {
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "### Private CI polling (read-back observations, not new acceptance)",
    `Poll execution health: ${observation.execution_health}; operation errors: ${observation.operation_errors}; coverage: ${observation.coverage}.`,
    `Selected: ${observation.selected}; unselected: ${observation.unselected}; unknown selected: ${observation.unobserved_selected}; source candidates skipped: ${observation.source_candidates_skipped}; authorization blocked: ${observation.authorization_blocked}.`,
    `Observed CI states: passed ${states.passed}; failed ${states.failed}; running ${states.running}; pending ${states.pending}; stale ${states.stale}. Requests dispatched: ${dispatched}.`,
    "A successful poll or delivered request does not establish product CI success.",
    ]);
  } catch { console.warn("::notice::Private poller summary unavailable; existing task verdicts unchanged."); }
  await reportScheduleHistory("private-ci-poller.yml", controlRepository, apiUrl, controlToken);
  if (failed > 0) throw new PollerError(`Private CI poller failed for ${failed} task(s).`, 75);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
