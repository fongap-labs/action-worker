import {
  hasVerifiedCiEvidence,
  hasVerifiedControlStatus,
  latestCiStatus,
  trustedControlRunId,
} from "./ci-evidence.ts";
import {
  type GithubReader,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { commitStatusHistory, hasVerifiedMergeQueueMainWrite } from "./main-write-guard.ts";
import { CliError } from "./runtime-command.ts";
import { findDefaultBranch } from "./branch-publication-policy.ts";
import { defaultBranchGateContexts, loadGateContract } from "./governance-gate-contract.ts";
import {
  hasValidStatusAttestation,
  latestAttestedStatus,
  originalStatusDescription,
  signedStatusDescription,
  statusRunAttempt,
} from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

export type HistoricalMainReview = {
  repository: string;
  merge_sha: string;
  root_incident_sha: string;
  pr_number: number;
  approval_issue: number;
};

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const trustedApproval = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** The three signed gates of a repository's default branch, read from the contract. */
function defaultGateContexts(
  repository: string,
  controlRepository: string
): {
  pr_governance: string;
  ci_evidence: string;
  merge_validation: string;
} {
  return defaultBranchGateContexts(loadGateContract(), repository, controlRepository);
}

function requireFact(value: unknown, message: string): asserts value {
  if (!value) throw new CliError(`Historical main review denied: ${message}`, 65);
}

function asTimestamp(value: string): number {
  return value ? Date.parse(value) : Number.NaN;
}

export async function isAncestor(
  reader: Pick<GithubReader, "get">,
  repository: string,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  if (ancestor === descendant) return true;
  const comparison = await reader.get(`repos/${repository}/compare/${ancestor}...${descendant}`);
  return (
    getJsonString(comparison, "status") === "ahead" &&
    getJsonString(isJsonRecord(comparison) ? comparison.merge_base_commit : null, "sha") ===
      ancestor
  );
}

export async function verifyMaintainerResolution(
  reader: Pick<GithubReader, "get">,
  item: HistoricalMainReview
): Promise<void> {
  const issue = await reader.get(`repos/${item.repository}/issues/${item.approval_issue}`);
  requireFact(
    getJsonString(issue, "state") === "closed" &&
      getJsonString(issue, "title") ===
        `Main write incident: ${item.root_incident_sha.slice(0, 12)}` &&
      getJsonString(issue, "body").includes(item.root_incident_sha),
    "incident must be closed and match the original rejected main write"
  );
  const comments = await reader.get(
    `repos/${item.repository}/issues/${item.approval_issue}/comments?per_page=100`
  );
  requireFact(
    Array.isArray(comments) &&
      comments.some(
        (comment) =>
          isJsonRecord(comment) &&
          getJsonString(comment, "body").trim() === "/resolve" &&
          trustedApproval.has(getJsonString(comment, "author_association").toUpperCase())
      ),
    "incident must have an explicit trusted maintainer /resolve"
  );
}

export async function verifyCompletedGovernance(
  reader: Pick<GithubReader, "get">,
  repository: string,
  headSha: string,
  status: unknown,
  validationStatus: unknown,
  mergedAt: number,
  controlRepository: string
): Promise<void> {
  const runUrl = getJsonString(status, "target_url");
  requireFact(
    runUrl === getJsonString(validationStatus, "target_url"),
    "both governance gates must come from the same control run"
  );
  const runId = trustedControlRunId(runUrl, controlRepository);
  requireFact(runId !== null, "governance status must point to a trusted control run");
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
  requireFact(
    getJsonNumber(run, "id") === runId &&
      getJsonString(isJsonRecord(run) ? run.repository : null, "full_name") === controlRepository &&
      getJsonString(run, "path") === ".github/workflows/handle-pr-dispatch.yml" &&
      getJsonString(run, "head_branch") === (findDefaultBranch(controlRepository) ?? "") &&
      getJsonString(run, "event") === "repository_dispatch" &&
      getJsonString(run, "status") === "completed",
    "governance run identity, workflow and completion must match"
  );
  if (["success", "cancelled"].includes(getJsonString(run, "conclusion"))) {
    // The standard verifier requires a successful publisher job for a cancelled run.
    const contexts = defaultGateContexts(repository, controlRepository);
    for (const [context, signed] of [
      [contexts.pr_governance, status],
      [contexts.merge_validation, validationStatus],
    ] as const) {
      requireFact(
        await hasVerifiedControlStatus(reader, { statuses: [signed] }, context, {
          controlRepository,
          targetRepository: repository,
          targetSha: headSha,
          workflowPaths: [".github/workflows/handle-pr-dispatch.yml"],
          runAttempts: 1,
          retryDelayMs: 0,
        }),
        "successful governance run must verify the original signed status"
      );
    }
    return;
  }
  // A failed governance workflow is never accepted merely because its status was green.
  // The sole permitted failure must be a post-approval, post-merge auto-merge race.
  requireFact(getJsonString(run, "conclusion") === "failure", "governance failed unexpectedly");
  const response = await reader.get(
    `repos/${controlRepository}/actions/runs/${runId}/jobs?per_page=100`
  );
  const jobs = getJsonArray(response, "jobs").filter(isJsonRecord);
  const failedJobs = jobs.filter((job) => getJsonString(job, "conclusion") === "failure");
  requireFact(failedJobs.length === 1, "only one auto-merge job may have failed");
  const failedJob = failedJobs[0];
  requireFact(
    getJsonString(failedJob, "name") === "PR Governance",
    "governance job identity mismatch"
  );
  const steps = getJsonArray(failedJob, "steps").filter(isJsonRecord);
  const failedSteps = steps.filter((step) => getJsonString(step, "conclusion") === "failure");
  const mergeStep = failedSteps[0];
  requireFact(
    failedSteps.length === 1 &&
      getJsonString(mergeStep, "name") === "Automatically merge CI-green PR" &&
      ["Update final gate", "Update central merge gate"].every((name) =>
        steps.some(
          (step) =>
            getJsonString(step, "name") === name && getJsonString(step, "conclusion") === "success"
        )
      ) &&
      asTimestamp(getJsonString(mergeStep, "completed_at")) >= mergedAt,
    "only a failed automatic merge after successful signed gates and GitHub merge may be reconciled"
  );
}

export async function reconcileHistoricalMainGuards(
  reader: Pick<GithubReader, "get">,
  repository: string,
  currentMainSha: string,
  controlRepository: string,
  statusToken: string,
  runUrl: string,
  cases: readonly HistoricalMainReview[],
  publish: typeof postGithubCommitStatus = postGithubCommitStatus
): Promise<string[]> {
  requireFact(
    repositoryPattern.test(repository) &&
      repositoryPattern.test(controlRepository) &&
      shaPattern.test(currentMainSha) &&
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/[1-9]\d*$/.test(
        runUrl
      ),
    "invalid reconciliation identity"
  );
  const selected = cases.filter((item) => item.repository === repository);
  requireFact(selected.length <= 20, "historical review batch exceeds the bounded limit");
  const contexts = defaultGateContexts(repository, controlRepository);
  const toPublish: Array<{ item: HistoricalMainReview; description: string }> = [];
  const seen = new Set<string>();
  for (const item of selected) {
    requireFact(
      shaPattern.test(item.merge_sha) &&
        shaPattern.test(item.root_incident_sha) &&
        Number.isSafeInteger(item.pr_number) &&
        item.pr_number > 0 &&
        Number.isSafeInteger(item.approval_issue) &&
        item.approval_issue > 0 &&
        !seen.has(item.merge_sha),
      "invalid or duplicate historical review case"
    );
    seen.add(item.merge_sha);
    const currentStatus = await reader.get(`repos/${repository}/commits/${item.merge_sha}/status`);
    const guard = latestCiStatus(currentStatus, "Main Write Guard");
    if (!guard) continue;
    if (
      getJsonString(guard, "state") === "success" &&
      hasValidStatusAttestation(guard, {
        repository,
        sha: item.merge_sha,
        context: "Main Write Guard",
      })
    ) {
      continue;
    }
    requireFact(
      getJsonString(guard, "state") === "failure" &&
        hasValidStatusAttestation(guard, {
          repository,
          sha: item.merge_sha,
          context: "Main Write Guard",
        }),
      "only a signed, failed historical Main Write Guard may be reassessed"
    );
    requireFact(
      (await isAncestor(reader, repository, item.root_incident_sha, item.merge_sha)) &&
        (await isAncestor(reader, repository, item.merge_sha, currentMainSha)),
      "incident, historical merge and current main must share the exact ancestry"
    );
    await verifyMaintainerResolution(reader, item);
    const pull = await reader.get(`repos/${repository}/pulls/${item.pr_number}`);
    const headSha = getJsonString(isJsonRecord(pull) ? pull.head : null, "sha");
    const mergeTime = asTimestamp(getJsonString(pull, "merged_at"));
    requireFact(
      getJsonNumber(pull, "number") === item.pr_number &&
        getJsonString(pull, "state") === "closed" &&
        isJsonRecord(pull) &&
        pull.merged === true &&
        getJsonString(pull, "merge_commit_sha") === item.merge_sha &&
        getJsonString(isJsonRecord(pull) ? pull.base : null, "ref") ===
          (findDefaultBranch(repository) ?? "") &&
        shaPattern.test(headSha) &&
        Number.isFinite(mergeTime),
      "the exact merged PR and original head must be attributable to this main SHA"
    );
    const mergedGate = latestAttestedStatus(currentStatus, {
      repository, sha: item.merge_sha, context: contexts.merge_validation,
    });
    const mergedCi = latestAttestedStatus(currentStatus, {
      repository, sha: item.merge_sha, context: contexts.ci_evidence,
    });
    if (originalStatusDescription(mergedCi).startsWith("queue-v1=")) {
      const commit = await reader.get(`repos/${repository}/commits/${item.merge_sha}`);
      requireFact(
        getJsonString(commit, "sha") === item.merge_sha &&
          getJsonString(mergedGate, "target_url") === getJsonString(mergedCi, "target_url") &&
          [mergedGate, mergedCi].every((gate) =>
            asTimestamp(getJsonString(gate, "created_at")) <= mergeTime
          ) &&
          await hasVerifiedMergeQueueMainWrite(
            reader, repository, findDefaultBranch(repository) ?? "", item.merge_sha, commit,
            item.pr_number, headSha
          ),
        "queue evidence and title gate must verify the exact combined commit before merge"
      );
      toPublish.push({ item, description: reviewDescription(item) });
      continue;
    }
    let headStatuses = await reader.get(`repos/${repository}/commits/${headSha}/status`);
    // Only an exact signed merge gate can identify which PR run landed when
    // a concurrent dispatch wrote its final status after the merge.
    if (getJsonArray(headStatuses, "statuses").some((entry) =>
      Object.values(contexts).some((context) => context === getJsonString(entry, "context")) &&
      asTimestamp(getJsonString(entry, "created_at")) > mergeTime
    )) {
      const publisher = getJsonString(mergedGate, "target_url");
      requireFact(
        getJsonString(mergedGate, "state") === "success" &&
          asTimestamp(getJsonString(mergedGate, "created_at")) <= mergeTime &&
          originalStatusDescription(mergedGate).split(" ", 1)[0] ===
            `title-sha256=${prTitleFingerprint(getJsonString(pull, "title"))}`,
        "post-merge updates require an independently signed merge gate"
      );
      const history = await commitStatusHistory(reader, repository, headSha);
      headStatuses = { statuses: history.statuses.filter((entry) => {
        const time = asTimestamp(getJsonString(entry, "created_at"));
        requireFact(Number.isFinite(time), "invalid status timestamp");
        if (time > mergeTime) return false;
        // Ignore only a concurrent reservation whose signed attempt finished after merge.
        const context = getJsonString(entry, "context");
        const url = getJsonString(entry, "target_url");
        if (getJsonString(entry, "state") !== "pending" || context === contexts.ci_evidence ||
            url === publisher) return true;
        const subject = { repository, sha: headSha, context };
        return !hasValidStatusAttestation(entry, subject) || !history.statuses.some((verdict) =>
          getJsonString(verdict, "context") === context &&
          getJsonString(verdict, "target_url") === url &&
          statusRunAttempt(verdict) === statusRunAttempt(entry) &&
          ["success", "failure"].includes(getJsonString(verdict, "state")) &&
          asTimestamp(getJsonString(verdict, "created_at")) > mergeTime &&
          hasValidStatusAttestation(verdict, subject)
        );
      }) };
      requireFact(
        getJsonString(latestCiStatus(headStatuses, contexts.merge_validation), "target_url") === publisher,
        "the signed merge gate must match the original governance publisher"
      );
    }
    const gates = [
      contexts.pr_governance,
      contexts.ci_evidence,
      contexts.merge_validation,
    ].map((context) =>
      latestAttestedStatus(headStatuses, { repository, sha: headSha, context })
    );
    requireFact(
      gates.every(
        (gate) =>
          getJsonString(gate, "state") === "success" &&
          Number.isFinite(asTimestamp(getJsonString(gate, "created_at"))) &&
          asTimestamp(getJsonString(gate, "created_at")) <= mergeTime
      ),
      "all three signed CI gates must have succeeded before the original merge"
    );
    const title = getJsonString(pull, "title");
    const fingerprint = `title-sha256=${prTitleFingerprint(title)} `;
    requireFact(
      title.length > 0 &&
        [gates[0], gates[2]].every((gate) =>
          originalStatusDescription(gate).startsWith(fingerprint)
        ),
      "governance gates must bind to the actual merged PR title"
    );
    requireFact(
      await hasVerifiedCiEvidence(
        reader,
        { statuses: [gates[1]] },
        {
          controlRepository,
          targetRepository: repository,
          targetSha: headSha,
          runAttempts: 1,
          retryDelayMs: 0,
        }
      ),
      "original CI Evidence must have a successful trusted control run"
    );
    await verifyCompletedGovernance(
      reader,
      repository,
      headSha,
      gates[0],
      gates[2],
      mergeTime,
      controlRepository
    );
    toPublish.push({ item, description: reviewDescription(item) });
  }
  // Validate the entire batch before creating any new statuses.
  for (const { item, description } of toPublish) {
    await publish({
      repository,
      sha: item.merge_sha,
      token: statusToken,
      state: "success",
      context: "Main Write Guard",
      description: signedStatusDescription({
        repository,
        sha: item.merge_sha,
        state: "success",
        context: "Main Write Guard",
        description,
        targetUrl: runUrl,
      }),
      targetUrl: runUrl,
    });
  }
  return toPublish.map(({ item }) => item.merge_sha);
}

function reviewDescription(item: HistoricalMainReview): string {
  return `Historical maintainer-reviewed main write via PR #${item.pr_number} (incident #${item.approval_issue})`;
}
