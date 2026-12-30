import { readFileSync } from "node:fs";
import {
  assertOrdinaryTarget,
  defaultBranch,
  isDefaultBranch,
  isGovernedBranch,
  readBranchPolicy,
  supportsChannel,
  supportsNonDefaultPrCi,
} from "./branch-publication-policy.ts";
import { hasVerifiedCiEvidence, trustedControlRunId } from "./ci-evidence.ts";
import {
  mergeGroupRunIdentity,
  prCiScopeDescription,
  readCurrentPrCiScope,
  verifyMergeGroupRun,
} from "./ci-scope-receipt.ts";
import {
  decodeGithubContent,
  DependencyRepairUnavailable,
  hasPotentialDependencyRepair,
  parseDependencyRepairManifest,
  readDependencyRepairChangedPaths,
  resolveDependencyRepairCandidate,
  selectDependencyRepair,
} from "./dependency-repair.ts";
import {
  getGithubJsonIfExists,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  githubEnvironment,
  type GithubReader,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { isDshCandidateBranchName } from "./dsh-upstream-pr.ts";
import { readDshValidationPolicy } from "./dsh-upstream-validation.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { prefetchOpenPullRequests } from "./graphql-prefetch.ts";
import { hasRelevantControlChange, trustedIntakeTarget } from "./intake-event-scope.ts";
import { postMergeQueueDispatch, scanMergeQueues } from "./intake-merge-queues.ts";
import { requireIntakeStatusToken, reserveIntakeCommitStatus } from "./intake-status-token.ts";
import { evaluateGithubCoreBudget } from "./check-github-api-budget.ts";
import { parsePrLifecycleFacts, planHistoricalPrReads, reconcileHistoricalPrObservation, type PrLifecycleFacts } from "./governance-reconcile.ts";
import { appendRecovery, createGithubContentsTransport, deriveStateLedgerKeyFromStatusKeyring, StateLedgerStore, stateShardForRepository } from "./state-ledger.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { evaluatePrTrust } from "./pr-trust.ts";
import {
  isApprovedPrivateCiCallerBootstrapPull,
} from "./private-ci-evidence.ts";
import { cacheImmutablePrivateEvidence } from "./private-ci-wait.ts";
import {
  hasRepositoryCapability,
  readRepositoryPolicyText,
  repositoriesForCapability,
} from "./repository-policy.ts";
import { isReservedMergeSourceRef } from "./resolve-pr-facts.ts";
import { appendLines, CliError, handleError, isMain, parseJson, runCommand } from "./runtime-command.ts";
import {
  hasValidStatusAttestation,
  originalStatusDescription,
} from "./status-attestation.ts";

type GithubGet = {
  get(path: string): Promise<unknown>;
};

type Dispatch = (
  repository: string,
  prNumber: number,
  headSha: string,
  targetBranch?: string,
  baseSha?: string
) => Promise<void>;
type Reserve = (
  repository: string,
  headSha: string,
  context: string,
  description: string
) => Promise<void>;

export type IntakeResult = {
  repositories: number;
  open_pull_requests: number;
  dispatched: number;
  repair_dispatched: number;
  repair_blocked: number;
  in_flight: number;
  already_processed: number;
  blocked_unauthorized: number;
  blocked_status_capacity?: number;
  blocked_ci_evidence?: number;
  deferred_dispatches?: number;
  waiting_dsh_native_validation?: number;
};

const shaPattern = /^[0-9a-f]{40}$/;
const memoizableScanPath =
  /^repos\/[^/]+\/[^/]+\/(?:actions\/runs\/[1-9]\d*|pulls\/[1-9]\d*(?:\/files)?(?:\?.*)?|contents\/\.github\/dependency-repair\.json\?ref=[0-9a-f]{40}|compare\/[^?]+)$/;

function memoizedScanReader(reader: GithubReader): GithubReader {
  const requests = new Map<string, Promise<unknown>>();
  return new Proxy(reader, {
    get(target, property, receiver) {
      if (property === "get") {
        return async (path: string): Promise<unknown> => {
          if (!memoizableScanPath.test(path)) return await target.get(path);
          let pending = requests.get(path);
          if (!pending) {
            pending = target.get(path);
            requests.set(path, pending);
          }
          return await pending;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type StatusFact = {
  state: string;
  run_id: number;
  updated_at: string;
  description: string;
};

type PullFacts = { number: number; headSha: string; pull: Record<string, unknown> };

export function isCommitStatusCapacityError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /This SHA and context has reached the maximum number of statuses/i.test(error.message)
  );
}

// A status-exhausted head cannot receive another trusted reservation. Do not dispatch
// it without a lease, and do not let one permanently exhausted head block other PRs.
async function reserveStatusOrBlock(
  reserve: Reserve | undefined,
  result: IntakeResult,
  repository: string,
  headSha: string,
  context: string,
  description: string
): Promise<boolean> {
  if (!reserve) return true;
  try {
    await reserve(repository, headSha, context, description);
    return true;
  } catch (error) {
    if (!isCommitStatusCapacityError(error)) throw error;
    result.blocked_status_capacity = (result.blocked_status_capacity ?? 0) + 1;
    console.warn(
      `::warning::Status capacity exhausted for ${repository}@${headSha} ${context}; dispatch withheld. A new PR head SHA is required before governance can resume.`
    );
    return false;
  }
}

export const PENDING_STATUS_LEASE_MS = 120_000;

// Workflows whose run carries out a pull request verdict: governance and central CI.
const verdictWorkflowPaths = new Set([
  ".github/workflows/handle-pr-dispatch.yml",
  ".github/workflows/central-ci-dispatch.yml",
]);

function pendingLeaseActive(fact: StatusFact, nowMs = Date.now()): boolean {
  const updatedAtMs = Date.parse(fact.updated_at);
  return (
    Number.isFinite(updatedAtMs) &&
    nowMs >= updatedAtMs &&
    nowMs - updatedAtMs < PENDING_STATUS_LEASE_MS
  );
}

function isStaleControlFailure(
  run: unknown,
  fact: StatusFact,
  workflowPaths: readonly string[],
  controlRepository: string,
  currentControlSha: string
): boolean {
  if (fact.state !== "failure" || !isJsonRecord(run)) return false;
  const headSha = getJsonString(run, "head_sha");
  return (
    run.id === fact.run_id &&
    getJsonString(run.repository, "full_name") === controlRepository &&
    workflowPaths.includes(getJsonString(run, "path")) &&
    getJsonString(run, "event") === "repository_dispatch" &&
    isDefaultBranch(controlRepository, getJsonString(run, "head_branch")) &&
    getJsonString(run, "status") === "completed" &&
    getJsonString(run, "conclusion") === "failure" &&
    shaPattern.test(headSha) &&
    headSha !== currentControlSha
  );
}

function statusMap(
  value: unknown,
  controlRepository: string,
  repository: string,
  sha: string
): Map<string, StatusFact> {
  if (!isJsonRecord(value) || !Array.isArray(value.statuses)) {
    throw new CliError("GitHub commit status response is invalid.", 65);
  }
  const statuses = new Map<string, StatusFact>();
  for (const item of value.statuses) {
    if (!isJsonRecord(item)) continue;
    const context = typeof item.context === "string" ? item.context : "";
    const state = typeof item.state === "string" ? item.state : "";
    const targetUrl = typeof item.target_url === "string" ? item.target_url : "";
    const updatedAt = typeof item.updated_at === "string" ? item.updated_at : "";
    const description = originalStatusDescription(item);
    const runId = trustedControlRunId(targetUrl, controlRepository);
    if (!runId || !hasValidStatusAttestation(item, { repository, sha, context })) continue;
    if (context && state && !statuses.has(context)) {
      statuses.set(context, { state, run_id: runId, updated_at: updatedAt, description });
    }
  }
  return statuses;
}

function pullFacts(value: unknown): PullFacts {
  if (
    !isJsonRecord(value) ||
    typeof value.number !== "number" ||
    !Number.isInteger(value.number) ||
    value.number < 1 ||
    !isJsonRecord(value.head)
  ) {
    throw new CliError("GitHub pull request response is invalid.", 65);
  }
  const headSha = typeof value.head.sha === "string" ? value.head.sha : "";
  if (!shaPattern.test(headSha)) {
    throw new CliError("GitHub pull request head SHA is invalid.", 65);
  }
  return { number: value.number, headSha, pull: value };
}

async function openPullRequests(reader: GithubGet, repository: string): Promise<PullFacts[]> {
  const pulls: PullFacts[] = [];
  for (let page = 1; page <= 20; page += 1) {
    const response = await reader.get(
      `repos/${repository}/pulls?state=open&per_page=100&page=${page}`
    );
    if (!Array.isArray(response)) {
      throw new CliError("GitHub API returned an invalid response.", 65);
    }
    pulls.push(...response.map(pullFacts));
    if (response.length < 100) break;
  }
  return pulls;
}

export async function observeMergeGroups(
  reader: GithubGet,
  repository: string,
  pulls: readonly PullFacts[],
  controlRepository: string,
  approvedBridge: string
): Promise<number> {
  const candidates = pulls.filter((pull) => {
    const base = isJsonRecord(pull.pull.base) ? pull.pull.base : {};
    return (
      pull.pull.draft === false &&
      isJsonRecord(base.repo) &&
      base.repo.private === false &&
      base.repo.full_name === repository &&
      !supportsNonDefaultPrCi(repository, getJsonString(base, "ref")) &&
      !supportsChannel(repository, getJsonString(base, "ref"), "beta") &&
      !isReservedMergeSourceRef(getJsonString(pull.pull.head, "ref"))
    );
  });
  if (candidates.length === 0) return 0;
  const prefix = `repos/${repository}`;
  const runs = await getGithubJsonIfExists(
    `${prefix}/actions/workflows/notify-action-worker.yml/runs?event=merge_group&status=success&per_page=20`,
    (path) => reader.get(path)
  );
  if (runs === undefined) return 0;
  let observed = 0;
  const seen = new Set<string>();
  for (const run of getJsonArray(runs, "workflow_runs")) {
    const identity = mergeGroupRunIdentity(repository, run);
    if (!identity || seen.has(identity.headSha)) continue;
    const pull = candidates.find(
      (item) =>
        item.number === identity.prNumber &&
        getJsonString(item.pull.base, "ref") === identity.targetBranch
    );
    if (!pull) continue;
    const scope = await readCurrentPrCiScope(
      reader,
      repository,
      pull.number,
      pull.headSha,
      identity.targetBranch
    );
    if (!scope) continue;
    if (!(await verifyMergeGroupRun(reader, scope, run, approvedBridge))) continue;
    const statuses = await reader.get(`${prefix}/commits/${scope.headSha}/status`);
    if (
      !(await hasVerifiedCiEvidence(reader, statuses, {
        controlRepository,
        targetRepository: repository,
        targetSha: scope.headSha,
        expectedPrScope: scope,
        runAttempts: 1,
      }))
    ) {
      continue;
    }
    seen.add(identity.headSha);
    observed += 1;
    console.log(
      `Merge group CI snapshot observed: ${repository}#${pull.number} ${identity.targetBranch}`
    );
  }
  return observed;
}

async function needsDispatch(
  statuses: Map<string, StatusFact>,
  reader: GithubGet,
  controlRepository: string,
  currentTitle: string,
  repository: string,
  targetBranch = defaultBranch(repository),
  currentControlSha = "",
  hasDispatchCapacity = true,
  privateRepository = false
): Promise<{
  action: "dispatch" | "in-flight" | "processed" | "deferred" | "blocked-ci";
  isStaleControlFailure: boolean;
}> {
  const contract = loadGateContract();
  const contexts = gateContextsForBranch(contract, repository, targetBranch);
  const governance = statuses.get(contexts.pr_governance);
  const evidence = statuses.get(contexts.ci_evidence);
  const mergeGate = statuses.get(contexts.merge_validation);
  const facts = [governance, evidence, mergeGate].filter(
    (item): item is StatusFact => item !== undefined
  );

  const pendingRunIds = [
    ...new Set(facts.filter((item) => item.state === "pending").map((item) => item.run_id)),
  ];
  const cancelledPendingRun = new Set<number>();
  for (const runId of pendingRunIds) {
    const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
    const runStatus = isJsonRecord(run) && typeof run.status === "string" ? run.status : "";
    if (["queued", "in_progress", "pending", "waiting", "requested"].includes(runStatus)) {
      return { action: "in-flight", isStaleControlFailure: false };
    }
    // Only a run that carries out a verdict counts. A reservation written by an intake run names
    // that intake run, and a cancelled intake run must let its reservation expire and be retried.
    if (
      isJsonRecord(run) &&
      run.conclusion === "cancelled" &&
      typeof run.path === "string" &&
      verdictWorkflowPaths.has(run.path)
    ) {
      cancelledPendingRun.add(runId);
    }
  }
  if (facts.some((item) => item.state === "pending" && pendingLeaseActive(item))) {
    return { action: "in-flight", isStaleControlFailure: false };
  }
  // Private CI is not automatically rerun by a periodic sweep. A signed failed
  // source verdict stays blocked until a new head or independently refreshed
  // CI evidence arrives. The explicit completion event path remains intact.
  if (privateRepository && evidence && ["failure", "error"].includes(evidence.state)) {
    return { action: "blocked-ci", isStaleControlFailure: false };
  }
  if (privateRepository && governance?.state === "failure" && evidence?.state === "success" &&
      Date.parse(evidence.updated_at) > Date.parse(governance.updated_at)) {
    return { action: "dispatch", isStaleControlFailure: false };
  }

  // A cancelled verdict run was stopped on purpose, usually by a newer dispatch for the same PR.
  // Retrying it here would cancel the job that is running for this head, so the head is left alone.
  if (cancelledPendingRun.size > 0) {
    return { action: "processed", isStaleControlFailure: false };
  }
  if (pendingRunIds.length > 0) {
    return { action: "dispatch", isStaleControlFailure: false };
  }

  // A PR title can change without changing its head SHA. Successful and title-bound failure
  // verdicts carry the exact title fingerprint; stale verdicts must be recomputed.
  if (governance && currentTitle && isDefaultBranch(repository, targetBranch)) {
    const fingerprintPrefix = /^title-sha256=[0-9a-f]{64} /.exec(governance.description)?.[0];
    const expectedPrefix = "title-sha256=" + prTitleFingerprint(currentTitle) + " ";
    if (
      (fingerprintPrefix && fingerprintPrefix !== expectedPrefix) ||
      (governance.state === "success" && !fingerprintPrefix)
    ) {
      return { action: "dispatch", isStaleControlFailure: false };
    }
  }

  // Only complete signed verdicts qualify for control-revision revalidation. A same-revision
  // failure stays processed, so scheduled intake cannot loop on a broken PR.
  if (governance && evidence && mergeGate && shaPattern.test(currentControlSha)) {
    const controlRuns = new Map<number, Promise<unknown>>();
    const comparisons = new Map<string, Promise<boolean>>();
    const failed = [
      { fact: governance, paths: contract.trusted_workflows.pr_governance },
      { fact: evidence, paths: contract.trusted_workflows.ci_evidence },
      { fact: mergeGate, paths: contract.trusted_workflows.pr_governance },
    ].filter(({ fact }) => fact.state === "failure");
    if (failed.length > 0) {
      // When the dispatch budget for this scan is already exhausted, do not spend one
      // control-run read per failed PR just to decide stale-revision revalidation.
      if (!hasDispatchCapacity) {
        return { action: "deferred", isStaleControlFailure: false };
      }
      if (
        (
          await Promise.all(
            failed.map(async ({ fact, paths }) => {
              let run = controlRuns.get(fact.run_id);
              if (!run) {
                run = reader.get(`repos/${controlRepository}/actions/runs/${fact.run_id}`);
                controlRuns.set(fact.run_id, run);
              }
              const prior = await run;
              if (!isStaleControlFailure(prior, fact, paths, controlRepository, currentControlSha)) return false;
              const revision = getJsonString(prior, "head_sha");
              let relevant = comparisons.get(revision);
              if (!relevant) {
                relevant = hasRelevantControlChange(reader, controlRepository, revision, currentControlSha, repository);
                comparisons.set(revision, relevant);
              }
              return await relevant;
            })
          )
        ).every(Boolean)
      ) {
        return { action: "dispatch", isStaleControlFailure: true };
      }
    }
  }

  if (governance && evidence && mergeGate) {
    return { action: "processed", isStaleControlFailure: false };
  }
  return { action: "dispatch", isStaleControlFailure: false };
}

/** Retry one completed operational merge failure without repeating a broken gate indefinitely. */
export async function shouldRetryOperationalMerge(
  reader: GithubGet,
  controlRepository: string,
  repository: string,
  headSha: string,
  context: string,
  gate: StatusFact | undefined
): Promise<boolean> {
  if (gate?.state !== "success") return false;
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${gate.run_id}`);
  if (
    !isJsonRecord(run) || run.id !== gate.run_id ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    run.path !== ".github/workflows/handle-pr-dispatch.yml" ||
    run.event !== "repository_dispatch" || run.status !== "completed" ||
    !["failure", "timed_out", "cancelled"].includes(getJsonString(run, "conclusion"))
  ) return false;
  const jobs = await reader.get(`repos/${controlRepository}/actions/runs/${gate.run_id}/jobs?per_page=100`);
  if (!getJsonArray(jobs, "jobs").some((job) =>
    isJsonRecord(job) && job.name === "Automatic squash merge (operational)" &&
    job.status === "completed" && ["failure", "timed_out", "cancelled"].includes(getJsonString(job, "conclusion"))
  )) return false;
  const history = await reader.get(`repos/${repository}/commits/${headSha}/statuses?per_page=100`);
  if (!Array.isArray(history) || history.length >= 100) return false;
  const successfulRuns = new Set<number>();
  for (const status of history) {
    if (!isJsonRecord(status) || status.context !== context || status.state !== "success" ||
      !hasValidStatusAttestation(status, { repository, sha: headSha, context })) continue;
    const id = trustedControlRunId(getJsonString(status, "target_url"), controlRepository);
    if (id) successfulRuns.add(id);
  }
  return successfulRuns.has(gate.run_id) && successfulRuns.size === 1;
}

/** GitHub's mergeable state can be clean while the head still lacks the current base. */
export async function isHeadMissingCurrentBase(
  reader: GithubGet,
  repository: string,
  headSha: string,
  baseSha: string
): Promise<boolean> {
  if (!shaPattern.test(headSha) || !shaPattern.test(baseSha) || headSha === baseSha) return false;
  const comparison = await reader.get(`repos/${repository}/compare/${baseSha}...${headSha}`);
  if (!isJsonRecord(comparison) || getJsonString(comparison.base_commit, "sha") !== baseSha) return false;
  const ancestor = getJsonString(comparison.merge_base_commit, "sha");
  return shaPattern.test(ancestor) && (
    (comparison.status === "behind" && ancestor === headSha) ||
    (comparison.status === "diverged" && ancestor !== headSha && ancestor !== baseSha)
  );
}

function isMissingManifest(error: unknown): boolean {
  return error instanceof Error && /HTTP 404\b/.test(error.message);
}

export async function needsDependencyRepair(
  reader: GithubGet,
  repository: string,
  prNumber: number,
  headSha: string
): Promise<boolean> {
  const request = {
    schema_version: "1" as const,
    request_id: `intake-repair:${repository.replace(/[^A-Za-z0-9_.-]/g, "-")}:${prNumber}:${headSha.slice(0, 12)}`,
    repository,
    pr_number: prNumber,
    head_sha: headSha,
  };
  let facts: ReturnType<typeof resolveDependencyRepairCandidate>;
  try {
    facts = resolveDependencyRepairCandidate(
      await reader.get(`repos/${repository}/pulls/${prNumber}`),
      request
    );
  } catch (error) {
    // A PR may close, advance or be a fork between the intake listing and this read.
    if (error instanceof DependencyRepairUnavailable) return false;
    // A PR that touches a path outside the safe alphabet (for example a non-ASCII file name)
    // can never be repaired automatically. It must not abort reconciliation of every other PR.
    if (
      error instanceof CliError &&
      error.exitCode === 65 &&
      /invalid file path/.test(error.message)
    ) {
      return false;
    }
    throw error;
  }
  let manifestResponse: unknown;
  try {
    manifestResponse = await reader.get(
      `repos/${repository}/contents/.github/dependency-repair.json?ref=${facts.base_sha}`
    );
  } catch (error) {
    if (isMissingManifest(error)) return false;
    throw error;
  }
  const manifest = parseDependencyRepairManifest(
    parseJson(
      decodeGithubContent(manifestResponse),
      "Dependency repair manifest must be valid JSON.",
      65
    )
  );
  // Most PRs cannot match a rule by actor/head prefix/adapter; only then read the
  // changed file list. This avoids per-PR file API calls for ordinary PRs.
  if (!hasPotentialDependencyRepair(manifest, facts)) return false;
  const changedPaths = await readDependencyRepairChangedPaths(reader, repository, prNumber);
  return selectDependencyRepair(manifest, { ...facts, changed_paths: changedPaths }) !== null;
}

export async function shouldRetryDependencyPublish(
  repair: StatusFact | undefined,
  reader: GithubGet,
  controlRepository: string
): Promise<boolean> {
  if (!repair) return true;
  if (repair.state !== "failure") return false;
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${repair.run_id}`);
  if (
    !isJsonRecord(run) ||
    run.id !== repair.run_id ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    !isDefaultBranch(controlRepository, getJsonString(run, "head_branch")) ||
    run.event !== "repository_dispatch" ||
    run.path !== ".github/workflows/dependency-repair-dispatch.yml" ||
    run.status !== "completed" ||
    run.conclusion !== "failure" ||
    !shaPattern.test(getJsonString(run, "head_sha"))
  ) {
    return false;
  }
  const stableBranch = defaultBranch(controlRepository);
  const current = await reader.get(`repos/${controlRepository}/branches/${stableBranch}`);
  const head = isJsonRecord(current) ? getJsonString(current.commit, "sha") : "";
  if (!shaPattern.test(head) || head === run.head_sha) return false;
  const jobs = await reader.get(
    `repos/${controlRepository}/actions/runs/${repair.run_id}/jobs?per_page=100`
  );
  if (!isJsonRecord(jobs) || !Array.isArray(jobs.jobs)) return false;
  return jobs.jobs.some(
    (job) =>
      isJsonRecord(job) &&
      job.name === "Publish dependency repair" &&
      job.status === "completed" &&
      job.conclusion === "failure" &&
      Array.isArray(job.steps) &&
      job.steps.some(
        (step) =>
          isJsonRecord(step) &&
          step.name === "Resolve dependency repair publish scope" &&
          step.status === "completed" &&
          step.conclusion === "failure"
      )
  );
}

async function repairState(
  statuses: Map<string, StatusFact>,
  reader: GithubGet,
  controlRepository: string
): Promise<"dispatch" | "in-flight" | "ready" | "blocked"> {
  const repair = statuses.get("Dependency Repair");
  if (!repair) return "dispatch";
  if (repair.state === "success") return "ready";
  if (repair.state === "failure" || repair.state === "error") return "blocked";
  if (repair.state !== "pending") return "dispatch";

  const run = await reader.get(`repos/${controlRepository}/actions/runs/${repair.run_id}`);
  const runStatus = isJsonRecord(run) && typeof run.status === "string" ? run.status : "";
  if (["queued", "in_progress", "pending", "waiting", "requested"].includes(runStatus)) {
    return "in-flight";
  }
  if (pendingLeaseActive(repair)) {
    return "in-flight";
  }
  return "dispatch";
}

export async function scanOpenPullRequests(
  policyValue: unknown,
  reader: GithubGet,
  dispatch: Dispatch,
  controlRepository: string,
  dispatchRepair?: Dispatch,
  reserve?: Reserve,
  onlyRepository = "",
  rulesetPolicy?: unknown,
  currentControlSha = "",
  observe?: (repository: string, pulls: readonly PullFacts[]) => Promise<void>
): Promise<IntakeResult> {
  const admissionReader = cacheImmutablePrivateEvidence(reader);
  const repositories = repositoriesForCapability(policyValue, "pr").filter(
    (repository) =>
      (!onlyRepository || repository === onlyRepository) &&
      (repository !== controlRepository || rulesetPolicy !== undefined)
  );
  const result: IntakeResult = {
    repositories: repositories.length,
    open_pull_requests: 0,
    dispatched: 0,
    repair_dispatched: 0,
    repair_blocked: 0,
    in_flight: 0,
    already_processed: 0,
    blocked_unauthorized: 0,
  };
  // Avoid launching an unbounded burst of workflows against the shared App
  // installation quota. Deferred heads have no reservation and are picked up
  // by the next intake scan.
  let reservedDispatches = 0;
  let deferredDispatches = 0;
  let activeForRepository = 0;
  let reservedForRepository = 0;
  const dispatchCapacityAvailable = () =>
    reservedDispatches < 4 && activeForRepository + reservedForRepository < 4;
  const reserveOrBlock = async (...args: Parameters<typeof reserveStatusOrBlock>) => {
    if (!dispatchCapacityAvailable()) {
      deferredDispatches += 1;
      return false;
    }
    if (!(await reserveStatusOrBlock(...args))) return false;
    reservedDispatches += 1;
    reservedForRepository += 1;
    return true;
  };

  for (const repository of repositories) {
    const stableBranch = defaultBranch(repository);
    const contract = loadGateContract();
    const stableContexts = gateContextsForBranch(contract, repository, stableBranch);
    const pulls = (await openPullRequests(reader, repository)).filter((pull) => {
      if (repository !== controlRepository) return true;
      // The control repository governs its own default-branch pull requests in self CI.
      const baseRef = getJsonString(pull.pull.base, "ref");
      return isGovernedBranch(repository, baseRef) && !isDefaultBranch(repository, baseRef);
    });
    activeForRepository = 0;
    reservedForRepository = 0;
    const cachedStatuses = new Map<string, Map<string, StatusFact>>();
    for (const pull of pulls) {
      const baseRef = getJsonString(pull.pull.base, "ref");
      if (baseRef !== stableBranch || isReservedMergeSourceRef(getJsonString(pull.pull.head, "ref"))) continue;
      const statuses = statusMap(
        await reader.get(`repos/${repository}/commits/${pull.headSha}/status`),
        controlRepository,
        repository,
        pull.headSha
      );
      cachedStatuses.set(pull.headSha, statuses);
      const pending = statuses.get(stableContexts.pr_governance);
      if (pending?.state !== "pending") continue;
      if (pendingLeaseActive(pending)) {
        activeForRepository += 1;
        continue;
      }
      const run = await reader.get(`repos/${controlRepository}/actions/runs/${pending.run_id}`);
      if (["queued", "in_progress", "pending", "waiting", "requested"].includes(getJsonString(run, "status"))) {
        activeForRepository += 1;
      }
    }
    result.open_pull_requests += pulls.length;
    for (const pull of pulls) {
      const headRef = getJsonString(pull.pull.head, "ref");
      const baseRef = getJsonString(pull.pull.base, "ref");
      const baseRepo = isJsonRecord(pull.pull.base) ? pull.pull.base.repo : undefined;
      const headRepo = isJsonRecord(pull.pull.head) ? pull.pull.head.repo : undefined;
      // The native DSH candidate consumer owns validation and readiness.
      // Do not reserve ordinary PR governance for an unready, App-authored
      // candidate: its promotion receipt cannot exist until native validation.
      // Ready candidates still use every ordinary gate, and no status is
      // written here. Existing pending runs are counted above.
      if (
        pull.pull.draft === true &&
        isDshCandidateBranchName(headRef) &&
        isJsonRecord(baseRepo) &&
        baseRepo.private === false &&
        baseRepo.full_name === repository &&
        getJsonString(headRepo, "full_name") === repository &&
        evaluatePrTrust(pull.pull, [], pull.headSha).basis === "managed-app"
      ) {
        const dshPolicy = readDshValidationPolicy();
        if (repository === dshPolicy.target_repository && baseRef === dshPolicy.target_branch) {
          result.waiting_dsh_native_validation = (result.waiting_dsh_native_validation ?? 0) + 1;
          continue;
        }
      }
      if (
        supportsNonDefaultPrCi(repository, baseRef) &&
        repository !== controlRepository &&
        headRef !== "" &&
        !isReservedMergeSourceRef(headRef) &&
        isJsonRecord(baseRepo) &&
        baseRepo.private === false &&
        baseRepo.full_name === repository &&
        getJsonString(headRepo, "full_name") === repository &&
        evaluatePrTrust(pull.pull, [], pull.headSha).trusted
      ) {
        const scope = await readCurrentPrCiScope(
          reader,
          repository,
          pull.number,
          pull.headSha,
          baseRef
        );
        if (!scope) {
          result.blocked_unauthorized += 1;
          continue;
        }
        const response = await reader.get(`repos/${repository}/commits/${pull.headSha}/status`);
        const betaContexts = gateContextsForBranch(loadGateContract(), repository, baseRef);
        const context = betaContexts.ci_evidence;
        const fact = statusMap(response, controlRepository, repository, pull.headSha).get(context);
        if (
          fact?.state === "success" &&
          fact.description === prCiScopeDescription(scope) &&
          (await hasVerifiedCiEvidence(reader, response, {
            controlRepository,
            targetRepository: repository,
            targetSha: pull.headSha,
            expectedPrScope: scope,
            runAttempts: 1,
          }))
        ) {
          result.already_processed += 1;
          continue;
        }
        if (fact?.state === "pending") {
          const run = await reader.get(`repos/${controlRepository}/actions/runs/${fact.run_id}`);
          if (
            pendingLeaseActive(fact) ||
            ["queued", "in_progress", "pending", "waiting", "requested"].includes(
              getJsonString(run, "status")
            )
          ) {
            result.in_flight += 1;
            continue;
          }
        }
        if (fact && ["failure", "error"].includes(fact.state)) {
          const run = await reader.get(`repos/${controlRepository}/actions/runs/${fact.run_id}`);
          if (
            !isStaleControlFailure(
              run,
              fact,
              loadGateContract().trusted_workflows.ci_evidence,
              controlRepository,
              currentControlSha
            )
          ) {
            result.already_processed += 1;
            continue;
          }
        }
        if (
          await reserveOrBlock(
            reserve,
            result,
            repository,
            pull.headSha,
            betaContexts.ci_evidence,
            "Next PR CI queued by central intake"
          )
        ) {
          await dispatch(
            repository,
            pull.number,
            pull.headSha,
            baseRef,
            getJsonString(pull.pull.base, "sha")
          );
          result.dispatched += 1;
        }
        continue;
      }
      if (isReservedMergeSourceRef(headRef) || (baseRef !== "" && baseRef !== stableBranch)) {
        result.blocked_unauthorized += 1;
        console.warn(
          `::warning::PR ${repository}#${pull.number} is outside ordinary default-branch governance; dispatch withheld.`
        );
        continue;
      }
      if (baseRef === stableBranch) {
        // The ordinary stable target resolves without any API read. Only when
        // it is rejected is the expensive approved-bootstrap evidence needed;
        // checking bootstrap first burned several requests per open PR.
        let ordinaryTarget = true;
        try {
          await assertOrdinaryTarget(
            (path) => reader.get(path),
            repository,
            stableBranch,
            rulesetPolicy ?? readBranchPolicy()
          );
        } catch {
          ordinaryTarget = false;
        }
        if (!ordinaryTarget) {
          let callerBootstrap = false;
          try {
            callerBootstrap = await isApprovedPrivateCiCallerBootstrapPull(
              admissionReader,
              repository,
              pull.number
            );
          } catch {
            callerBootstrap = false;
          }
          if (!callerBootstrap) {
            result.blocked_unauthorized += 1;
            console.warn(
              `::warning::PR ${repository}#${pull.number} has no verified ordinary default-branch target; dispatch withheld.`
            );
            continue;
          }
        }
      }
      const statuses = cachedStatuses.get(pull.headSha) ?? statusMap(
        await reader.get(`repos/${repository}/commits/${pull.headSha}/status`),
        controlRepository,
        repository,
        pull.headSha
      );
      const dispatchDecision = await needsDispatch(
        statuses,
        reader,
        controlRepository,
        typeof pull.pull.title === "string" ? pull.pull.title : "",
        repository,
        stableBranch,
        currentControlSha,
        dispatchCapacityAvailable(),
        isJsonRecord(baseRepo) && baseRepo.private === true
      );
      const governanceAction = dispatchDecision.action;
      if (governanceAction === "blocked-ci") {
        result.blocked_ci_evidence = (result.blocked_ci_evidence ?? 0) + 1;
        continue;
      }
      if (governanceAction === "in-flight") {
        result.in_flight += 1;
        continue;
      }
      if (governanceAction === "deferred") {
        deferredDispatches += 1;
        continue;
      }
      if (
        governanceAction === "processed" &&
        dispatchRepair &&
        baseRef === stableBranch &&
        isJsonRecord(baseRepo) &&
        baseRepo.private === false &&
        baseRepo.full_name === repository &&
        getJsonString(headRepo, "full_name") === repository &&
          statuses.get(stableContexts.pr_governance)?.state === "failure" &&
          statuses.get(stableContexts.ci_evidence)?.state === "failure" &&
          statuses.get(stableContexts.merge_validation)?.state === "failure" &&
        (await needsDependencyRepair(reader, repository, pull.number, pull.headSha)) &&
        (await shouldRetryDependencyPublish(
          statuses.get("Dependency Repair"),
          reader,
          controlRepository
        ))
      ) {
        if (
          await reserveOrBlock(
            reserve,
            result,
            repository,
            pull.headSha,
            "Dependency Repair",
            "Dependency repair queued after completed failed governance"
          )
        ) {
          await dispatchRepair(repository, pull.number, pull.headSha);
          result.repair_dispatched += 1;
        }
        continue;
      }
      if (governanceAction === "processed") {
        // Successful checks on an open PR do not imply it was merged. A
        // previously rejected automatic merge can leave the branch behind
        // its default branch. Re-dispatch only that exact green, non-draft, same-repository
        // head so the immutable-head merge worker updates it and reruns CI.
        const isGreen = [
          stableContexts.pr_governance,
          stableContexts.ci_evidence,
          stableContexts.merge_validation,
        ].every(
          (context) => statuses.get(context)?.state === "success"
        );
        if (isGreen && pull.pull.draft === false) {
          if (!dispatchCapacityAvailable()) {
            deferredDispatches += 1;
            continue;
          }
          const detail = await reader.get(`repos/${repository}/pulls/${pull.number}`);
          const head = isJsonRecord(detail) && isJsonRecord(detail.head) ? detail.head : {};
          const base = isJsonRecord(detail) && isJsonRecord(detail.base) ? detail.base : {};
          const headRepo = isJsonRecord(head.repo) ? head.repo : {};
          const baseRepo = isJsonRecord(base.repo) ? base.repo : {};
          const baseSha = getJsonString(base, "sha");
          const currentBaseSha = getJsonString(base, "current_base_sha");
          const missingCurrentBase =
            currentBaseSha && currentBaseSha === baseSha
              ? false
              : await isHeadMissingCurrentBase(reader, repository, pull.headSha, baseSha);
          if (
            isJsonRecord(detail) &&
            detail.state === "open" &&
            detail.draft === false &&
            head.sha === pull.headSha &&
            base.ref === stableBranch &&
            !isReservedMergeSourceRef(getJsonString(head, "ref")) &&
            headRepo.full_name === repository &&
            baseRepo.full_name === repository &&
            (detail.mergeable_state === "behind" ||
              (detail.mergeable_state !== "dirty" && (
                missingCurrentBase ||
                await shouldRetryOperationalMerge(
                  reader, controlRepository, repository, pull.headSha,
                  stableContexts.merge_validation, statuses.get(stableContexts.merge_validation)
                )
              )))
          ) {
            if (
              !(await reserveOrBlock(
                reserve,
                result,
                repository,
                pull.headSha,
                "PR Governance",
                "Retry signed CI-green PR through central governance"
              ))
            )
              continue;
            await dispatch(
              repository,
              pull.number,
              pull.headSha,
              stableBranch,
              getJsonString(base, "sha")
            );
            result.dispatched += 1;
            continue;
          }
        }
        result.already_processed += 1;
        continue;
      }
      // A rejected external head stays blocked: no human review can authorize CI.
      // A fresh head or change in trusted authorship will be assessed on a new intake.
      if (
        governanceAction === "dispatch" &&
        statuses.get("PR Governance")?.state === "failure" &&
        !evaluatePrTrust(pull.pull, [], pull.headSha).trusted
      ) {
        result.blocked_unauthorized += 1;
        continue;
      }

      if (!dispatchCapacityAvailable()) {
        deferredDispatches += 1;
        continue;
      }
      if (
        dispatchRepair &&
        (await needsDependencyRepair(reader, repository, pull.number, pull.headSha))
      ) {
        const state = await repairState(statuses, reader, controlRepository);
        if (state === "in-flight") {
          result.in_flight += 1;
          continue;
        }
        if (state === "blocked") {
          result.repair_blocked += 1;
          continue;
        }
        if (state === "dispatch") {
          if (
            !(await reserveOrBlock(
              reserve,
              result,
              repository,
              pull.headSha,
              "Dependency Repair",
              "Dependency repair queued by central intake"
            ))
          )
            continue;
          await dispatchRepair(repository, pull.number, pull.headSha);
          result.repair_dispatched += 1;
          continue;
        }
      }

      if (
        !(await reserveOrBlock(
          reserve,
          result,
          repository,
          pull.headSha,
          "PR Governance",
          "Action Worker PR governance queued by central intake"
        ))
      )
        continue;
      await dispatch(
        repository,
        pull.number,
        pull.headSha,
        baseRef,
        getJsonString(pull.pull.base, "sha")
      );
      result.dispatched += 1;
    }
    if (observe) await observe(repository, pulls);
  }

  if (deferredDispatches > 0) {
    result.deferred_dispatches = deferredDispatches;
    console.log(`Deferred ${deferredDispatches} PR dispatches until the next intake scan.`);
  }
  return result;
}

async function reserveStatus(
  controlRepository: string,
  token: string,
  repository: string,
  headSha: string,
  context: string,
  description: string
): Promise<void> {
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const serverUrl = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  if (!runId) {
    throw new CliError("GITHUB_RUN_ID is required to reserve central intake status.", 64);
  }
  const targetUrl = `${serverUrl}/${controlRepository}/actions/runs/${runId}`;
  await reserveIntakeCommitStatus(token, repository, headSha, context, description, targetUrl);
}

async function dispatchEvent(
  controlRepository: string,
  token: string,
  eventType: string,
  repository: string,
  prNumber: number,
  headSha: string,
  targetBranch = defaultBranch(repository),
  baseSha = ""
): Promise<void> {
  const safeRepository = repository.replace(/[^A-Za-z0-9_.-]/g, "-");
  const body = {
    event_type: eventType,
    client_payload: {
      schema_version: "1",
      request_id: `intake:${safeRepository}:${prNumber}:${headSha.slice(0, 12)}`,
      repository,
      pr_number: prNumber,
      head_sha: headSha,
      ...(shaPattern.test(baseSha) ? { base_sha: baseSha } : {}),
      source: "event",
      ...(eventType === "run-dependency-repair" ? {} : { target_branch: targetBranch }),
    },
  };

  await runCommand(
    "gh",
    ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
    {
      env: githubEnvironment(token),
      input: JSON.stringify(body),
      timeoutMs: 30_000,
      maxBuffer: 1024 * 1024,
    }
  );
}

/** Low-priority reconciliation of existing observer records. No PR statuses,
 * CI dispatch, merge or repository mutation is performed by this path. */
export async function reconcileRepositoryPrHistory(
  reader: GithubGet, store: Pick<StateLedgerStore, "read" | "update">,
  repository: string, pulls: readonly PullFacts[], limit: number
): Promise<{ checked: number; retired: number; unverified: number }> {
  const summary = { checked: 0, retired: 0, unverified: 0 };
  const metadata = await reader.get(`repos/${repository}`);
  const id = getJsonNumber(metadata, "id");
  if (!isJsonRecord(metadata) || metadata.full_name !== repository || !Number.isSafeInteger(id) || id < 1 || metadata.archived === true) return summary;
  const shard = stateShardForRepository(id);
  const existing = await store.read(shard);
  if (!existing) return summary;
  const open = new Map<number, Pick<PrLifecycleFacts, "branch" | "headSha" | "baseSha" | "titleFingerprint">>();
  for (const pull of pulls) {
    if (!isJsonRecord(pull.pull.base)) continue;
    const branch = getJsonString(pull.pull.base, "ref");
    const baseSha = getJsonString(pull.pull.base, "sha");
    const title = getJsonString(pull.pull, "title").replace(/[\r\n]/g, " ");
    if (!branch || !shaPattern.test(baseSha)) continue;
    open.set(pull.number, { branch, baseSha, titleFingerprint: prTitleFingerprint(title), headSha: pull.headSha });
  }
  const plan = planHistoricalPrReads(existing.document, id, open, Date.now(), limit);
  const facts: PrLifecycleFacts[] = [];
  const unverified: { taskId: string; observedAt: number }[] = [];
  for (const candidate of plan) {
    const observedAt = Date.now();
    summary.checked++;
    try {
      // The open-list snapshot is only a hint. Require a fresh exact PR read.
      const raw = await reader.get(`repos/${repository}/pulls/${candidate.prNumber}`);
      const lifecycle = parsePrLifecycleFacts(raw, repository, id, candidate.prNumber, observedAt);
      if (lifecycle) facts.push(lifecycle);
      else unverified.push({ taskId: candidate.taskId, observedAt });
    } catch {
      unverified.push({ taskId: candidate.taskId, observedAt });
      // A degraded read is never a closure proof; avoid a burst of extra reads.
      break;
    }
  }
  summary.unverified = unverified.length;
  if (!facts.length && !unverified.length) return summary;
  await store.update(shard, (current, now) => {
    if (!current) throw new CliError("PR history observation shard disappeared.", 75);
    let ledger = current;
    let retired = 0;
    for (const item of facts) {
      const next = reconcileHistoricalPrObservation(ledger, item, now.getTime());
      ledger = next.document;
      retired += next.retired;
    }
    for (const item of unverified) {
      const task = ledger.tasks[item.taskId];
      if (task && Date.parse(task.updated_at) <= item.observedAt &&
          !["Merged", "Superseded"].includes(task.state)) ledger = appendRecovery(ledger, item.taskId, "pr-history-unverified", now.toISOString());
    }
    summary.retired = retired;
    return ledger;
  }, "Reconcile historical PR observations");
  return summary;
}

async function main(): Promise<void> {
  const policyRaw = readRepositoryPolicyText() ?? "";
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const statusToken = requireIntakeStatusToken(process.env.AW_STATUS_API_TOKEN);
  const dispatchToken = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "";
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";

  if (!policyRaw || !controlToken || !dispatchToken || !controlRepository) {
    throw new CliError(
      "AW_REPOSITORY_POLICY, AW_CONTROL_TOKEN, AW_DISPATCH_API_TOKEN, and AW_CONTROL_REPOSITORY are required.",
      64
    );
  }

  const policy = parseJson(policyRaw, "AW_REPOSITORY_POLICY must be valid JSON.", 65);
  const target = trustedIntakeTarget(policy, process.env.AW_INTAKE_TARGET_REPOSITORY ?? "");
  const baseReader = statusAwareReader(apiUrl, controlToken, statusToken);
  let reader = baseReader;
  try {
    const prefetched = await prefetchOpenPullRequests(
      baseReader,
      repositoriesForCapability(policy, "pr").filter(
        (repository) => !target || repository === target
      )
    );
    reader = prefetched.reader;
  } catch {
    console.warn("::notice::GraphQL pull request prefetch unavailable; using REST reads.");
  }
  reader = memoizedScanReader(reader);
  const branchPolicy = readBranchPolicy();
  const approvedBridge = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");
  // Queue entries are found from their refs first: GitHub drops an entry whose gate stays silent.
  const queues = await scanMergeQueues(
    policy,
    reader,
    (entry) => postMergeQueueDispatch(controlRepository, dispatchToken, entry),
    controlRepository,
    (repository, headSha, context, description) =>
      reserveStatus(controlRepository, statusToken, repository, headSha, context, description),
    target
  );
  console.log(JSON.stringify({ merge_queues: queues }));
  const historicalCandidates: { repository: string; pulls: readonly PullFacts[] }[] = [];
  const result = await scanOpenPullRequests(
    policy,
    reader,
    async (repository, prNumber, headSha, targetBranch, baseSha) => {
      const branch = targetBranch ?? defaultBranch(repository);
      await dispatchEvent(
        controlRepository,
        dispatchToken,
        supportsNonDefaultPrCi(repository, branch)
          ? "run-central-ci"
          : "run-pr-governance",
        repository,
        prNumber,
        headSha,
        targetBranch,
        baseSha
      );
    },
    controlRepository,
    async (repository, prNumber, headSha) => {
      await dispatchEvent(
        controlRepository,
        dispatchToken,
        "run-dependency-repair",
        repository,
        prNumber,
        headSha
      );
    },
    async (repository, headSha, context, description) => {
      await reserveStatus(
        controlRepository,
        statusToken,
        repository,
        headSha,
        context,
        description
      );
    },
    target,
    branchPolicy,
    process.env.GITHUB_SHA ?? "",
    async (repository, pulls) => {
      if (process.env.GITHUB_EVENT_NAME === "schedule") historicalCandidates.push({ repository, pulls });
      // Only repositories granted queue governance can own queue refs.
      if (!hasRepositoryCapability(repository, policy, "merge-queue")) return;
      try {
        await observeMergeGroups(reader, repository, pulls, controlRepository, approvedBridge);
      } catch {
        console.warn("::warning::Merge group observation unavailable; existing gates unchanged.");
      }
    }
  );

  // Complete critical PR intake first. Historical reconciliation is optional,
  // bounded by the existing REST reserve, and reuses the existing state
  // transport and scoped controller credentials. No new scheduler or grants.
  if (historicalCandidates.length > 0) {
    const summary = { checked: 0, retired: 0, unverified: 0, deferred: false };
    try {
      const budget = evaluateGithubCoreBudget(await baseReader.get("rate_limit"));
      if (budget.remaining <= budget.reserve + 80) summary.deferred = true;
      else {
        const store = new StateLedgerStore({
          key: deriveStateLedgerKeyFromStatusKeyring(process.env.AW_STATUS_KEYRING ?? ""),
          namespace: controlRepository,
          transport: createGithubContentsTransport({ repository: controlRepository, readToken: controlToken, writeToken: dispatchToken, apiUrl }),
        });
        const offset = Math.floor(Date.now() / 3_600_000) % historicalCandidates.length;
        const ordered = [...historicalCandidates.slice(offset), ...historicalCandidates.slice(0, offset)];
        for (const item of ordered) {
          if (summary.checked >= 12) { summary.deferred = true; break; }
          const next = await reconcileRepositoryPrHistory(baseReader, store, item.repository, item.pulls, Math.min(2, 12 - summary.checked));
          summary.checked += next.checked;
          summary.retired += next.retired;
          summary.unverified += next.unverified;
          if (next.unverified) { summary.deferred = true; break; }
        }
      }
    } catch {
      summary.deferred = true;
      console.warn("Historical PR observation reconciliation unavailable; signed gates remain authoritative.");
    }
    console.log(JSON.stringify({ pr_history_observations: summary }));
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "### Historical PR observations (read-back only)",
      `Checked: ${summary.checked}; observations retired: ${summary.retired}; unverified: ${summary.unverified}; deferred: ${summary.deferred}.`,
    ]);
  }
  console.log(JSON.stringify(result));
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "### PR intake (not final PR verdicts)",
    `Scan execution completed; merge queue errors: ${queues.errors}; blocked unauthorized: ${result.blocked_unauthorized}; repair blocked: ${result.repair_blocked}; blocked status capacity: ${result.blocked_status_capacity ?? 0}; deferred dispatch attempts: ${result.deferred_dispatches ?? 0}; DSH drafts waiting for native validation: ${result.waiting_dsh_native_validation ?? 0}.`,
    `Dispatched: ${result.dispatched}; in flight: ${result.in_flight}; already processed: ${result.already_processed}; blocked by failed CI evidence: ${result.blocked_ci_evidence ?? 0}.`,
    "Dispatched means a request was delivered, not that its CI or governance passed. Inspect each signed target verdict."
  ]);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
