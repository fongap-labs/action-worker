import {
  type MergeGroupCiScope,
  mergeGroupCiScopeDescription,
  type PrCiScope,
  prCiScopeDescription,
} from "./ci-scope-receipt.ts";
import {
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
  type JsonRecord,
} from "./github-api.ts";
import {
  findGateContextsForBranch,
  gateContextsForBranch,
  loadGateContract,
} from "./governance-gate-contract.ts";
import {
  findDefaultBranch,
  isGovernedBranch,
} from "./branch-publication-policy.ts";
import { CliError } from "./runtime-command.ts";
import {
  hasValidStatusAttestation,
  originalStatusDescription,
  statusRunAttempt,
} from "./status-attestation.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const defaultControlRepository = "fongap-labs/action-worker";

export function isCiNotRunVerdict(description: string): boolean {
  return description.startsWith("CI not run:");
}

export function isHistoricalCiRevalidation(description: string): boolean {
  return description.startsWith("Historical CI revalidated");
}

// A historical UI reconciliation is not evidence that CI ran before the original merge.
export const postMergeRemediationStatusPrefix = "Post-merge CI remediation";

/**
 * The control repository is the repository the control plane runs in, so a workflow of the
 * control plane sees it as GITHUB_REPOSITORY. A script that runs outside a workflow falls
 * back to the published control repository.
 */
export function controlRepositoryOf(): string {
  const fromEnv = process.env.GITHUB_REPOSITORY ?? "";
  return repositoryPattern.test(fromEnv) ? fromEnv : defaultControlRepository;
}

// Workflow provenance is configured by a trusted, versioned policy, never a target PR.
const gateContract = loadGateContract();
const ciEvidenceContexts = Object.values(gateContract.branch_status_contexts).flatMap(
  (branches) => Object.values(branches).map((contexts) => contexts.ci_evidence)
);
export const ciEvidenceWorkflowPaths = gateContract.trusted_workflows.ci_evidence;
export const ciFailureWorkflowPaths = gateContract.trusted_workflows.ci_failure;
export const prGateWorkflowPaths = gateContract.trusted_workflows.pr_governance;
export const mainWriteGuardWorkflowPaths = gateContract.trusted_workflows.main_write_guard;

// The status is written by the run itself, so its creation time must fall inside the run window.
const runWindowSlackMs = 120_000;

// A task source, release or deploy request is the moment central CI is requested for a commit that
// was just merged, so the gate waits for the verdict (up to 20 minutes) instead of failing at once.
export const centralCiWait = { statusAttempts: 120, retryDelayMs: 10_000 } as const;

export type JsonReader = { get(path: string): Promise<unknown> };

/**
 * Reuse a verified publisher-run fact only while checking one immutable PR head.
 * Only completed-success PR dispatcher runs are eligible, and the caller still
 * independently checks each signed status, workflow path, and timestamp window.
 * Running, failed, malformed, and unrelated responses are always fetched fresh.
 * Never share this reader between repositories, heads, or audit invocations.
 */
export function completedPrRunReader(reader: JsonReader, controlRepository: string): JsonReader {
  const prefix = `repos/${controlRepository}/actions/runs/`;
  const completed = new Map<string, unknown>();
  return {
    async get(path: string): Promise<unknown> {
      if (
        !repositoryPattern.test(controlRepository) ||
        !path.startsWith(prefix) ||
        !/^[1-9][0-9]*$/.test(path.slice(prefix.length))
      ) {
        return await reader.get(path);
      }
      const cached = completed.get(path);
      if (cached !== undefined) return cached;
      const run = await reader.get(path);
      if (
        isJsonRecord(run) &&
        getJsonString(run.repository, "full_name") === controlRepository &&
        getJsonNumber(run, "id") === Number(path.slice(prefix.length)) &&
        prGateWorkflowPaths.includes(getJsonString(run, "path")) &&
        getJsonString(run, "head_branch") === (findDefaultBranch(controlRepository) ?? "") &&
        getJsonString(run, "status") === "completed" &&
        getJsonString(run, "conclusion") === "success"
      ) {
        if (completed.size >= 4) completed.delete(completed.keys().next().value as string);
        completed.set(path, run);
      }
      return run;
    },
  };
}

/** Receives the step that decided a verification. It reports only; it never changes the verdict. */
export type VerificationTrace = (step: string, detail: Record<string, unknown>) => void;

export type VerifiedCiEvidenceOptions = {
  controlRepository?: string;
  targetRepository?: string;
  targetSha?: string;
  expectedPrScope?: PrCiScope;
  /** Set only by a caller that has itself verified the live queue ref and combined commit. */
  expectedMergeGroupScope?: MergeGroupCiScope;
  /**
   * The trusted control run currently executing the publisher. A signed status created during
   * this run is valid evidence even though the run has not completed yet.
   */
  activeControlRunUrl?: string;
  approvedStatusFingerprint?: string;
  workflowPaths?: readonly string[];
  runAttempts?: number;
  statusAttempts?: number;
  retryDelayMs?: number;
  trace?: VerificationTrace;
};

/**
 * Records every verification step and remembers the last step that failed, so a gate error can
 * say which check refused the status instead of only that it did.
 */
export function verificationRecorder(label: string): {
  trace: VerificationTrace;
  lastFailure: () => string;
} {
  let failure = "no verification step ran";
  return {
    trace(step, detail) {
      console.log(`verification ${label} ${step} ${JSON.stringify(detail)}`);
      if (step !== "verified") failure = step;
    },
    lastFailure: () => failure,
  };
}

export function trustedControlRunId(targetUrl: string, controlRepository: string): number | null {
  if (!repositoryPattern.test(controlRepository)) return null;
  const prefix = `https://github.com/${controlRepository}/actions/runs/`;
  if (!targetUrl.startsWith(prefix)) return null;
  const suffix = targetUrl.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  const runId = Number(suffix);
  return Number.isSafeInteger(runId) && runId > 0 ? runId : null;
}

export function latestCiStatus(response: unknown, context: string): JsonRecord | undefined {
  return getJsonArray(response, "statuses")
    .filter(isJsonRecord)
    .filter((item) => getJsonString(item, "context") === context)
    .sort((left, right) =>
      getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
    )[0];
}

/**
 * The newest status for a context that claims a control-plane run. Any writer with commit
 * status access can publish a newer status (for example the bridge's "dispatch pending"), but
 * only a control run URL can lead to a signed attestation, so a later untrusted claim must not
 * shadow an earlier governed one. A newer *trusted* status still wins, including pending or
 * failure, so a fresh governance attempt always stays authoritative.
 */
export function trustedCiStatus(
  response: unknown,
  context: string,
  controlRepository: string
): JsonRecord | undefined {
  return getJsonArray(response, "statuses")
    .filter(isJsonRecord)
    .filter((item) => getJsonString(item, "context") === context)
    .filter(
      (item) => trustedControlRunId(getJsonString(item, "target_url"), controlRepository) !== null
    )
    .sort((left, right) =>
      getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
    )[0];
}

export function hasTrustedSuccessfulCiEvidence(
  response: unknown,
  context: string,
  controlRepository: string,
  targetRepository: string,
  targetSha: string
): boolean {
  const status = trustedCiStatus(response, context, controlRepository);
  return (
    getJsonString(status, "state") === "success" &&
    !isHistoricalCiRevalidation(originalStatusDescription(status)) &&
    hasValidStatusAttestation(status, { repository: targetRepository, sha: targetSha, context })
  );
}

function sleep(delayMs: number): Promise<void> {
  return delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && /HTTP 404\b/.test(error.message);
}

function runInsideWindow(run: JsonRecord, createdAt: number): boolean {
  const startedAt = Date.parse(getJsonString(run, "run_started_at"));
  const updatedAt = Date.parse(getJsonString(run, "updated_at"));
  return (
    Number.isFinite(startedAt) &&
    Number.isFinite(updatedAt) &&
    createdAt >= startedAt - runWindowSlackMs &&
    createdAt <= updatedAt + runWindowSlackMs
  );
}

/**
 * A newer governance dispatch cancels the previous run through workflow concurrency after its
 * gate job has already published the signed success status. The run summary is then `cancelled`
 * even though the gate job succeeded. Accept only a status created while a job of the signed
 * attempt that completed successfully was executing; a cancelled run without one stays untrusted.
 */
async function cancelledRunHasSuccessfulPublisher(
  reader: JsonReader,
  controlRepository: string,
  runId: number,
  attempt: number,
  createdAt: number
): Promise<boolean> {
  for (let page = 1; page <= 10; page += 1) {
    const response = await reader.get(
      `repos/${controlRepository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`
    );
    const jobs = getJsonArray(response, "jobs").filter(isJsonRecord);
    if (
      jobs.some(
        (job) =>
          getJsonString(job, "status") === "completed" &&
          getJsonString(job, "conclusion") === "success" &&
          createdAt >= Date.parse(getJsonString(job, "started_at")) &&
          createdAt <= Date.parse(getJsonString(job, "completed_at"))
      )
    ) {
      return true;
    }
    if (jobs.length < 100) return false;
  }
  return false;
}

/**
 * A declared CI evidence status is only a claim: any account that can write commit statuses can set a
 * target_url that merely starts with the control run prefix. Look the run up in the control
 * repository and require that it is a successful run of a workflow that publishes this status,
 * on the default branch, and that the status was written while that run was executing.
 */
export async function hasVerifiedControlStatus(
  reader: JsonReader,
  response: unknown,
  context: string,
  options: VerifiedCiEvidenceOptions = {}
): Promise<boolean> {
  const controlRepository = options.controlRepository ?? defaultControlRepository;
  const workflowPaths = options.workflowPaths ?? ciEvidenceWorkflowPaths;
  const runAttempts = options.runAttempts ?? 12;
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const trace: VerificationTrace = options.trace ?? (() => undefined);

  const status = trustedCiStatus(response, context, controlRepository);
  if (!status) {
    trace("status-missing", {
      context,
      contexts: getJsonArray(response, "statuses")
        .filter(isJsonRecord)
        .map((item) => getJsonString(item, "context")),
    });
    return false;
  }
  const targetRepository = options.targetRepository ?? "";
  const targetSha = options.targetSha ?? "";
  if (
    !targetRepository ||
    !targetSha ||
    !hasValidStatusAttestation(
      status,
      { repository: targetRepository, sha: targetSha, context },
      options.approvedStatusFingerprint
    )
  ) {
    trace("status-unattested", { context, repository: targetRepository, sha: targetSha });
    return false;
  }
  if (getJsonString(status, "state") !== "success") {
    trace("status-not-success", { context, state: getJsonString(status, "state") });
    return false;
  }
  // A policy-approved no-CI verdict can pass merge admission, but it proves no CI run occurred.
  if (
    ciEvidenceContexts.includes(context) &&
    (isCiNotRunVerdict(originalStatusDescription(status)) ||
      isHistoricalCiRevalidation(originalStatusDescription(status)))
  ) {
    trace("ci-not-run", { context });
    return false;
  }
  const queueScope = options.expectedMergeGroupScope;
  if (queueScope) {
    // Queue evidence counts only for the exact combined commit the caller verified as queued.
    if (
      options.expectedPrScope ||
      context !==
        gateContextsForBranch(gateContract, queueScope.repository, queueScope.targetBranch)
          .ci_evidence ||
      queueScope.repository.toLowerCase() !== targetRepository.toLowerCase() ||
      queueScope.headSha !== targetSha ||
      originalStatusDescription(status) !== mergeGroupCiScopeDescription(queueScope)
    ) {
      trace("merge-group-scope-mismatch", { context });
      return false;
    }
  } else if (originalStatusDescription(status).startsWith("queue-v1=")) {
    // Queue evidence proves only a combined queue commit; it never stands in for branch or PR CI.
    trace("merge-group-scope", { context });
    return false;
  }
  if (options.expectedPrScope) {
    const scope = options.expectedPrScope;
    if (
      !isGovernedBranch(scope.repository, scope.targetBranch) ||
      context !==
        gateContextsForBranch(gateContract, scope.repository, scope.targetBranch).ci_evidence ||
      scope.repository.toLowerCase() !== targetRepository.toLowerCase() ||
      scope.headSha !== targetSha ||
      originalStatusDescription(status) !== prCiScopeDescription(scope)
    ) {
      trace("pr-scope-mismatch", { context });
      return false;
    }
  }
  const runId = trustedControlRunId(getJsonString(status, "target_url"), controlRepository);
  const createdAt = Date.parse(getJsonString(status, "created_at"));
  if (runId === null || !Number.isFinite(createdAt)) {
    trace("status-untimed", {
      context,
      run_id: runId,
      created_at: getJsonString(status, "created_at"),
    });
    return false;
  }

  for (let attempt = 0; attempt < runAttempts; attempt += 1) {
    let run: unknown;
    try {
      run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
    } catch (error) {
      if (isNotFound(error)) {
        trace("run-not-found", { context, run_id: runId });
        return false;
      }
      throw error;
    }
    if (
      !isJsonRecord(run) ||
      getJsonString(run.repository, "full_name") !== controlRepository ||
      getJsonNumber(run, "id") !== runId ||
      !workflowPaths.includes(getJsonString(run, "path")) ||
      getJsonString(run, "head_branch") !== (findDefaultBranch(controlRepository) ?? "")
    ) {
      trace("run-mismatch", {
        context,
        run_id: runId,
        is_object: isJsonRecord(run),
        repository: isJsonRecord(run) ? getJsonString(run.repository, "full_name") : null,
        path: isJsonRecord(run) ? getJsonString(run, "path") : null,
        head_branch: isJsonRecord(run) ? getJsonString(run, "head_branch") : null,
      });
      return false;
    }
    if (getJsonString(run, "status") === "completed") {
      const conclusion = getJsonString(run, "conclusion");
      const signedAttempt = statusRunAttempt(status);
      const currentAttempt = getJsonNumber(run, "run_attempt");
      let signedAttemptVerified = conclusion === "success";
      if (conclusion !== "success" && conclusion !== "cancelled") {
        trace("run-not-success", { context, run_id: runId, conclusion });
        return false;
      }
      let publisher = run;
      if (signedAttempt !== null && currentAttempt > 0 && currentAttempt !== signedAttempt) {
        if (signedAttempt > currentAttempt || !getJsonString(run, "head_sha")) {
          trace("run-attempt-mismatch", { context, run_id: runId, signedAttempt, currentAttempt });
          return false;
        }
        let previous: unknown;
        try {
          previous = await reader.get(
            `repos/${controlRepository}/actions/runs/${runId}/attempts/${signedAttempt}`
          );
        } catch (error) {
          if (!isNotFound(error)) throw error;
          trace("run-not-found", { context, run_id: runId, signedAttempt });
          return false;
        }
        if (
          !isJsonRecord(previous) ||
          getJsonNumber(previous, "id") !== runId ||
          getJsonNumber(previous, "run_attempt") !== signedAttempt ||
          getJsonString(previous.repository, "full_name") !== controlRepository ||
          getJsonString(previous, "path") !== getJsonString(run, "path") ||
          getJsonString(previous, "head_branch") !== (findDefaultBranch(controlRepository) ?? "") ||
          getJsonString(previous, "head_sha") !== getJsonString(run, "head_sha") ||
          getJsonString(previous, "event") !== getJsonString(run, "event") ||
          getJsonString(previous, "status") !== "completed"
        ) {
          trace("run-attempt-mismatch", { context, run_id: runId, signedAttempt, currentAttempt });
          return false;
        }
        // A newer dispatch can cancel the signed attempt after its gate job published the
        // status, and the run may then succeed in a later attempt. The signed attempt stays
        // trustworthy only when one of its jobs succeeded while the status was written.
        const previousConclusion = getJsonString(previous, "conclusion");
        if (
          previousConclusion !== "success" &&
          !(
            previousConclusion === "cancelled" &&
            (await cancelledRunHasSuccessfulPublisher(
              reader,
              controlRepository,
              runId,
              signedAttempt,
              createdAt
            ))
          )
        ) {
          trace("run-attempt-mismatch", { context, run_id: runId, signedAttempt, currentAttempt });
          return false;
        }
        publisher = previous;
        signedAttemptVerified = true;
      }
      if (!runInsideWindow(publisher, createdAt)) {
        trace("run-outside-window", {
          context,
          run_id: runId,
          status_created_at: getJsonString(status, "created_at"),
          run_started_at: getJsonString(publisher, "run_started_at"),
          run_updated_at: getJsonString(publisher, "updated_at"),
        });
        return false;
      }
      if (
        conclusion === "cancelled" &&
        !signedAttemptVerified &&
        (signedAttempt === null ||
          currentAttempt !== signedAttempt ||
          !(await cancelledRunHasSuccessfulPublisher(
            reader,
            controlRepository,
            runId,
            signedAttempt,
            createdAt
          )))
      ) {
        trace("run-not-success", { context, run_id: runId, conclusion });
        return false;
      }
      trace("verified", { context, run_id: runId });
      return true;
    }
    // The status is published before the last steps of the run finish; wait for the verdict.
    // A trusted publisher verifying its own queue evidence cannot wait for its own run to end.
    if (
      options.activeControlRunUrl &&
      getJsonString(status, "target_url") === options.activeControlRunUrl &&
      runId === trustedControlRunId(options.activeControlRunUrl, controlRepository) &&
      getJsonString(run, "status") === "in_progress" &&
      runInsideWindow(run, createdAt)
    ) {
      trace("verified-active-run", { context, run_id: runId });
      return true;
    }
    if (attempt + 1 < runAttempts) await sleep(retryDelayMs);
  }
  trace("run-still-running", { context, run_id: runId, attempts: runAttempts });
  return false;
}

export async function hasVerifiedCiEvidence(
  reader: JsonReader,
  response: unknown,
  options: VerifiedCiEvidenceOptions = {}
): Promise<boolean> {
  const targetRepository = options.targetRepository ?? "";
  const branch =
    options.expectedPrScope?.targetBranch ??
    findDefaultBranch(targetRepository) ??
    "";
  if (!branch || !isGovernedBranch(targetRepository, branch)) return false;
  const context = gateContextsForBranch(gateContract, targetRepository, branch).ci_evidence;
  return hasVerifiedControlStatus(reader, response, context, options);
}

/** A retry budget counts only signed failures from completed central dispatcher runs. */
export function isVerifiedCiFailureRun(
  run: unknown,
  status: unknown,
  options: VerifiedCiEvidenceOptions = {}
): boolean {
  const controlRepository = options.controlRepository ?? defaultControlRepository;
  const targetRepository = options.targetRepository ?? "";
  const targetSha = options.targetSha ?? "";
  const context =
    findGateContextsForBranch(
      gateContract,
      targetRepository,
      findDefaultBranch(targetRepository) ?? ""
    )?.ci_evidence ?? "";
  if (
    !isJsonRecord(status) ||
    getJsonString(status, "state") !== "failure" ||
    getJsonString(status, "context") !== context ||
    !targetRepository ||
    !targetSha ||
    !hasValidStatusAttestation(status, { repository: targetRepository, sha: targetSha, context })
  ) {
    return false;
  }

  const runId = trustedControlRunId(getJsonString(status, "target_url"), controlRepository);
  const createdAt = Date.parse(getJsonString(status, "created_at"));
  if (runId === null || !Number.isFinite(createdAt)) return false;

  return (
    isJsonRecord(run) &&
    getJsonString(run.repository, "full_name") === controlRepository &&
    getJsonNumber(run, "id") === runId &&
    ciFailureWorkflowPaths.includes(getJsonString(run, "path")) &&
    getJsonString(run, "head_branch") === (findDefaultBranch(controlRepository) ?? "") &&
    getJsonString(run, "event") === "repository_dispatch" &&
    getJsonString(run, "status") === "completed" &&
    getJsonString(run, "conclusion") === "failure" &&
    runInsideWindow(run, createdAt) &&
    statusRunAttempt(status) !== null
  );
}

// A queue commit that landed on any governed branch may reuse its exact signed CI result.
// Reconstruct the original scope from immutable commit ancestry and the merged PR,
// rather than relying on a queue ref that GitHub deletes after merging.
async function mergedQueueScope(
  reader: JsonReader,
  repository: string,
  sha: string,
  description: string
): Promise<MergeGroupCiScope | undefined> {
  if (!repositoryPattern.test(repository) || !/^[0-9a-f]{40}$/.test(sha)) return undefined;
  const prefix = `repos/${repository}`;
  const commit = await reader.get(`${prefix}/git/commits/${sha}`);
  if (!isJsonRecord(commit) || commit.sha !== sha || !Array.isArray(commit.parents)) {
    return undefined;
  }
  const baseSha = getJsonString(commit.parents[0], "sha");
  if (!/^[0-9a-f]{40}$/.test(baseSha) || baseSha === sha) return undefined;
  const pulls = await reader.get(`${prefix}/commits/${sha}/pulls`);
  if (!Array.isArray(pulls)) return undefined;
  for (const pull of pulls) {
    const baseBranch =
      isJsonRecord(pull) && isJsonRecord(pull.base) ? String(pull.base.ref ?? "") : "";
    if (
      !isJsonRecord(pull) ||
      pull.merge_commit_sha !== sha ||
      !getJsonString(pull, "merged_at") ||
      !isJsonRecord(pull.base) ||
      !isGovernedBranch(repository, baseBranch) ||
      getJsonString(pull.base.repo, "full_name") !== repository ||
      !Number.isSafeInteger(pull.number) ||
      Number(pull.number) < 1
    ) {
      continue;
    }
    const scope = {
      repository,
      targetBranch: baseBranch,
      headRef: `refs/heads/gh-readonly-queue/${baseBranch}/pr-${pull.number}-${baseSha}`,
      baseSha,
      headSha: sha,
    };
    if (mergeGroupCiScopeDescription(scope) === description) return scope;
  }
  return undefined;
}

/** Wait for a verified successful CI Evidence on a commit; fail closed when it never appears. */
export async function requireVerifiedCiEvidence(
  reader: JsonReader,
  repository: string,
  sha: string,
  options: VerifiedCiEvidenceOptions = {}
): Promise<void> {
  const statusAttempts = options.statusAttempts ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const controlRepository = options.controlRepository ?? defaultControlRepository;
  const branch =
    options.expectedPrScope?.targetBranch ?? findDefaultBranch(repository) ?? "";
  if (!branch || !isGovernedBranch(repository, branch)) {
    throw new CliError(
      `::error::Repository has no governed branch for CI Evidence: ${repository}.`,
      65
    );
  }
  const context = gateContextsForBranch(gateContract, repository, branch).ci_evidence;
  const commit = `${repository}@${sha.slice(0, 12)}`;

  for (let attempt = 0; attempt < statusAttempts; attempt += 1) {
    const response = await reader.get(`repos/${repository}/commits/${sha}/status`);
    const latest = latestCiStatus(response, context);
    const state = getJsonString(latest, "state");
    const runUrl = getJsonString(latest, "target_url");
    if (state === "success") {
      const description = originalStatusDescription(latest);
      const queueScope =
        !options.expectedPrScope &&
        !options.expectedMergeGroupScope &&
        description.startsWith("queue-v1=")
          ? await mergedQueueScope(reader, repository, sha, description)
          : undefined;
      if (
        await hasVerifiedCiEvidence(reader, response, {
          ...options,
          targetRepository: repository,
          targetSha: sha,
          expectedMergeGroupScope: options.expectedMergeGroupScope ?? queueScope,
        })
      )
        return;
      throw new CliError(
        `::error::${context} for ${commit} was not produced by a successful Action Worker CI run (${runUrl}). Open that run to see why, or merge a new commit so central CI runs again.`,
        65
      );
    }
    if (state === "failure" || state === "error") {
      throw new CliError(
        `::error::Source SHA failed ${context}: central CI failed for ${commit} (${runUrl}). Open the run to see the failing job, fix it through a pull request, and start this workflow again after the fix is merged and central CI has passed.`,
        65
      );
    }
    if (attempt + 1 < statusAttempts) await sleep(retryDelayMs);
  }
  throw new CliError(
    `::error::Source SHA has no successful Action Worker CI Evidence (control=${controlRepository}, commit=${commit}). Central CI has not reported for this commit within the wait: open Actions > Central CI Dispatch to see whether its run is still queued or running, and start this workflow again after it has passed.`,
    65
  );
}
