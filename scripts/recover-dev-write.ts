import { readFileSync } from "node:fs";
import { branchNameForRole, isDevEnabled, readBranchPolicy } from "./branch-publication-policy.ts";
import {
  ciEvidenceWorkflowPaths,
  hasVerifiedCiEvidence,
  hasVerifiedControlStatus,
  prGateWorkflowPaths,
  trustedControlRunId,
} from "./ci-evidence.ts";
import { devGovernanceReceipt, type PrCiScope, prCiScopeDescription } from "./ci-scope-receipt.ts";
import { requireToken } from "./control-token.ts";
import { verifyDevSquashCommit } from "./dev-merge-admission.ts";
import { assertTrustedDevWrite } from "./dev-write-guard.ts";
import {
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { assertNoOpenManagedWriteIncidents, incidentTitle } from "./main-write-incidents.ts";
import { prTitleFingerprint } from "./pr-title-fingerprint.ts";
import { verifyApprovedBridgeWrite } from "./private-docs-transfer.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import {
  latestAttestedStatus,
  originalStatusDescription,
  signedStatusDescription,
  statusAttestationFingerprint,
  statusRunAttempt,
} from "./status-attestation.ts";
import { postGithubCommitStatus } from "./status-write-retry.ts";

const repositoryPattern = /^fongap-labs\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const trustedAssociations = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const governanceContexts = ["Dev PR Governance", "validate-merge-dev"] as const;
const recoveryWorkflow = ".github/workflows/recover-dev-write.yml";

function recoveryPolicy(recoveryId: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync("policies/dev-write-recoveries.json", "utf8"));
  const entries = isJsonRecord(value) ? value.recoveries : undefined;
  if (
    !isJsonRecord(value) ||
    value.schema_version !== 1 ||
    !Array.isArray(entries) ||
    entries.length < 1 ||
    !entries.every((entry) => isJsonRecord(entry) && getJsonString(entry, "id")) ||
    new Set(entries.filter(isJsonRecord).map((entry) => getJsonString(entry, "id"))).size !==
      entries.length
  ) {
    throw new CliError("Invalid approved dev write recovery policy.", 65);
  }
  const recovery = entries.find(
    (entry) => isJsonRecord(entry) && getJsonString(entry, "id") === recoveryId
  );
  const statusReceipts =
    isJsonRecord(recovery) && isJsonRecord(recovery.status_receipts)
      ? recovery.status_receipts
      : undefined;
  if (
    !recovery ||
    !isJsonRecord(recovery) ||
    !statusReceipts ||
    Object.keys(statusReceipts).sort().join(",") !==
      ["Dev CI Evidence", "Dev PR Governance", "validate-merge-dev"].sort().join(",")
  ) {
    throw new CliError("No fixed approved dev write recovery matches this selection.", 65);
  }
  return recovery;
}

function recoveryStatusFingerprint(
  recovery: Record<string, unknown>,
  context: string,
  subject: { repository: string; sha: string; context: string }
): string {
  const receipts = isJsonRecord(recovery.status_receipts) ? recovery.status_receipts : undefined;
  const receipt = receipts?.[context];
  const fingerprint = statusAttestationFingerprint(receipt, subject);
  if (!fingerprint || statusRunAttempt(receipt) !== 1) {
    throw new CliError("Invalid fixed historical status receipt.", 65);
  }
  return fingerprint;
}

function approvedComment(comment: unknown, includes: readonly string[]): boolean {
  if (
    !isJsonRecord(comment) ||
    !trustedAssociations.has(getJsonString(comment, "author_association").toUpperCase())
  ) {
    return false;
  }
  const body = getJsonString(comment, "body");
  return includes.every((part) => body.includes(part));
}

async function verifyIncidentApproval(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>
): Promise<void> {
  const repository = getJsonString(recovery, "repository");
  const sha = getJsonString(recovery, "write_sha");
  const issueNumber = getJsonNumber(recovery, "incident_number");
  const auditRunId = getJsonNumber(recovery, "incident_audit_run_id");
  const fixPrNumber = getJsonNumber(recovery, "fix_pr_number");
  const fixRunId = getJsonNumber(recovery, "fix_run_id");
  const issue = await reader.get("repos/" + repository + "/issues/" + issueNumber);
  if (
    !isJsonRecord(issue) ||
    getJsonNumber(issue, "number") !== issueNumber ||
    getJsonString(issue, "title") !== incidentTitle(sha, branchNameForRole("development")) ||
    !getJsonString(issue, "body").includes(repository + "@" + sha) ||
    !getJsonString(issue, "body").includes("/runs/" + auditRunId)
  ) {
    throw new CliError("Approved development incident does not match the recovery target.", 65);
  }
  const response = await reader.get(
    "repos/" + repository + "/issues/" + issueNumber + "/comments?per_page=100"
  );
  if (!Array.isArray(response)) {
    throw new CliError("Cannot verify development incident approval comments.", 65);
  }
  const comments = response.filter(isJsonRecord);
  const approval = comments.find((comment) =>
    approvedComment(comment, [
      "维护者审阅结论",
      "PR #" + getJsonNumber(recovery, "pr_number"),
      "action-worker#" + fixPrNumber,
      "#" + fixRunId,
      "批准解决本事件",
    ])
  );
  const resolution = comments.find(
    (comment) =>
      approvedComment(comment, []) && getJsonString(comment, "body").trim() === "/resolve"
  );
  if (
    !approval ||
    !resolution ||
    getJsonString(approval.user, "login") !== getJsonString(resolution.user, "login")
  ) {
    throw new CliError("A trusted maintainer approval and matching /resolve are required.", 65);
  }
}

async function verifyBaselineIncidentApproval(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>
): Promise<void> {
  const repository = getJsonString(recovery, "repository");
  const sha = getJsonString(recovery, "write_sha");
  const issueNumber = getJsonNumber(recovery, "incident_number");
  const auditRunId = getJsonNumber(recovery, "incident_audit_run_id");
  const issue = await reader.get("repos/" + repository + "/issues/" + issueNumber);
  if (
    !isJsonRecord(issue) ||
    getJsonNumber(issue, "number") !== issueNumber ||
    getJsonString(issue, "state") !== "closed" ||
    getJsonString(issue, "title") !== incidentTitle(sha, branchNameForRole("development")) ||
    !getJsonString(issue, "body").includes(repository + "@" + sha) ||
    !getJsonString(issue, "body").includes("/runs/" + auditRunId)
  ) {
    throw new CliError("Resolved development incident does not match the recovery target.", 65);
  }
  const response = await reader.get(
    "repos/" + repository + "/issues/" + issueNumber + "/comments?per_page=100"
  );
  if (!Array.isArray(response)) {
    throw new CliError("Cannot verify development incident approval comments.", 65);
  }
  const comments = response.filter(isJsonRecord);
  const approval = comments.find((comment) =>
    approvedComment(comment, ["已批准按提交 `" + sha + "`", "恢复处理"])
  );
  const resolution = comments.find(
    (comment) =>
      approvedComment(comment, []) && getJsonString(comment, "body").trim() === "/resolve"
  );
  if (
    !approval ||
    !resolution ||
    getJsonString(approval.user, "login") !== getJsonString(resolution.user, "login")
  ) {
    throw new CliError("A trusted maintainer approval and matching /resolve are required.", 65);
  }
}

async function verifyGovernanceFix(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>,
  controlRepository: string
): Promise<void> {
  const prNumber = getJsonNumber(recovery, "fix_pr_number");
  const runId = getJsonNumber(recovery, "fix_run_id");
  const pull = await reader.get("repos/" + controlRepository + "/pulls/" + prNumber);
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : undefined;
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : undefined;
  const mergedAt = Date.parse(getJsonString(pull, "merged_at"));
  const run = await reader.get("repos/" + controlRepository + "/actions/runs/" + runId);
  if (
    !isJsonRecord(pull) ||
    !head ||
    !base ||
    getJsonNumber(pull, "number") !== prNumber ||
    pull.state !== "closed" ||
    pull.merged !== true ||
    getJsonString(base, "ref") !== branchNameForRole("stable") ||
    getJsonString(head.repo, "full_name") !== controlRepository ||
    !Number.isFinite(mergedAt) ||
    !isJsonRecord(run) ||
    getJsonNumber(run, "id") !== runId ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    getJsonString(run, "path") !== ".github/workflows/validate-ci.yml" ||
    getJsonString(run, "head_branch") !== getJsonString(head, "ref") ||
    getJsonString(run, "head_sha") !== getJsonString(head, "sha") ||
    getJsonString(run, "event") !== "pull_request" ||
    getJsonString(run, "status") !== "completed" ||
    getJsonString(run, "conclusion") !== "success" ||
    getJsonNumber(run, "run_attempt") !== 1 ||
    Date.parse(getJsonString(run, "created_at")) > mergedAt
  ) {
    throw new CliError("The approved governance fix is not merged with a successful CI run.", 65);
  }
}

function assertSuccessfulReceipt(
  status: unknown,
  expectedDescription: string,
  targetUrl: string,
  mergedAt: number,
  context: string
): void {
  const createdAt = Date.parse(getJsonString(status, "created_at"));
  const failures = [
    !isJsonRecord(status) && "status_missing",
    getJsonString(status, "context") !== context && "context",
    getJsonString(status, "state") !== "success" && "state",
    originalStatusDescription(status) !== expectedDescription && "description",
    getJsonString(status, "target_url") !== targetUrl && "target_url",
    !Number.isFinite(createdAt) && "created_at",
    Number.isFinite(createdAt) && createdAt > mergedAt && "created_after_merge",
    statusRunAttempt(status) !== 1 && "run_attempt",
  ].filter((failure): failure is string => Boolean(failure));
  if (failures.length > 0) {
    throw new CliError(
      "Historical " +
        context +
        " status did not match the approved merge (" +
        failures.join(", ") +
        ").",
      65
    );
  }
}

export async function verifyRecoveryGatePublisher(
  reader: { get(path: string): Promise<unknown> },
  runId: number,
  expectedUrl: string,
  controlRepository: string,
  statusCreatedAt: number,
  failureStage: string
): Promise<void> {
  if (failureStage !== "admission" && failureStage !== "merge-execution") {
    throw new CliError("Invalid approved recovery failure stage.", 65);
  }
  const isMergeExecution = failureStage === "merge-execution";
  const run = await reader.get("repos/" + controlRepository + "/actions/runs/" + runId);
  const runStarted = Date.parse(getJsonString(run, "run_started_at"));
  const runUpdated = Date.parse(getJsonString(run, "updated_at"));
  if (
    !isJsonRecord(run) ||
    getJsonNumber(run, "id") !== runId ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    getJsonString(run, "path") !== ".github/workflows/handle-pr-dispatch.yml" ||
    !prGateWorkflowPaths.includes(getJsonString(run, "path")) ||
    getJsonString(run, "head_branch") !== branchNameForRole("stable") ||
    getJsonString(run, "event") !== "repository_dispatch" ||
    getJsonString(run, "status") !== "completed" ||
    getJsonString(run, "conclusion") !== (isMergeExecution ? "success" : "failure") ||
    getJsonNumber(run, "run_attempt") !== 1 ||
    trustedControlRunId(expectedUrl, controlRepository) !== runId ||
    !Number.isFinite(runStarted) ||
    !Number.isFinite(runUpdated) ||
    !Number.isFinite(statusCreatedAt) ||
    statusCreatedAt < runStarted - 120_000 ||
    statusCreatedAt > runUpdated + 120_000
  ) {
    throw new CliError("Historical governance publisher is not the approved failed run.", 65);
  }

  const response = await reader.get(
    "repos/" + controlRepository + "/actions/runs/" + runId + "/jobs?per_page=100"
  );
  const jobs = getJsonArray(response, "jobs").filter(isJsonRecord);
  const failedSteps = jobs.flatMap((job) =>
    getJsonArray(job, "steps").flatMap((step) =>
      isJsonRecord(step) && getJsonString(step, "conclusion") === "failure"
        ? [{ job: getJsonString(job, "name"), step: getJsonString(step, "name") }]
        : []
    )
  );
  const failedStep = failedSteps[0];
  const expectedJob = isMergeExecution ? "Development squash merge (operational)" : "PR Governance";
  const expectedStep = isMergeExecution
    ? "Execute admitted development merge"
    : "Verify dev merge admission without write access";
  if (
    failedSteps.length !== 1 ||
    !failedStep ||
    failedStep.job !== expectedJob ||
    failedStep.step !== expectedStep
  ) {
    throw new CliError("Historical gate run failed outside the reviewed recovery step.", 65);
  }
  if (isMergeExecution) {
    const governance = jobs.filter((job) => getJsonString(job, "name") === "PR Governance");
    const execution = jobs.filter((job) => getJsonString(job, "name") === expectedJob);
    const boundary = getJsonArray(execution[0], "steps").filter(
      (step) => getJsonString(step, "name") === "Verify protected dev execution boundary"
    );
    if (
      governance.length !== 1 ||
      getJsonString(governance[0], "conclusion") !== "success" ||
      execution.length !== 1 ||
      getJsonString(execution[0], "conclusion") !== "failure" ||
      boundary.length !== 1 ||
      getJsonString(boundary[0], "conclusion") !== "success"
    ) {
      throw new CliError(
        "Historical merge execution lacks successful governance and boundary evidence.",
        65
      );
    }
  }
}

function policyStrings(recovery: Record<string, unknown>, key: string): string[] {
  return getJsonArray(recovery, key).filter((value): value is string => typeof value === "string");
}

async function verifyBaselineCommitRange(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>
): Promise<void> {
  const repository = getJsonString(recovery, "repository");
  const baseSha = getJsonString(recovery, "base_sha");
  const writeSha = getJsonString(recovery, "write_sha");
  const expectedCommits = policyStrings(recovery, "commit_shas");
  const expectedPaths = policyStrings(recovery, "changed_paths").sort();
  const compare = await reader.get(`repos/${repository}/compare/${baseSha}...${writeSha}`);
  const commits = getJsonArray(compare, "commits").filter(isJsonRecord);
  const commitShas = commits.map((commit) => getJsonString(commit, "sha"));
  const files = getJsonArray(compare, "files")
    .filter(isJsonRecord)
    .map((file) => getJsonString(file, "filename"))
    .sort();
  const isExactCommitChain = commits.every((commit, index) => {
    const parents = getJsonArray(commit, "parents");
    const expectedParent = index === 0 ? baseSha : expectedCommits[index - 1];
    return parents.length === 1 && getJsonString(parents[0], "sha") === expectedParent;
  });
  if (
    !isJsonRecord(compare) ||
    getJsonString(compare, "status") !== "ahead" ||
    getJsonNumber(compare, "ahead_by") !== expectedCommits.length ||
    getJsonNumber(compare, "behind_by") !== 0 ||
    expectedCommits.length !== 4 ||
    commitShas.join(",") !== expectedCommits.join(",") ||
    !isExactCommitChain ||
    files.join("\n") !== expectedPaths.join("\n") ||
    expectedPaths.length !== 5
  ) {
    throw new CliError(
      "The development baseline differs from its reviewed CI-only commit range.",
      65
    );
  }
}

async function verifyPrivateSourceRun(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>
): Promise<void> {
  const repository = getJsonString(recovery, "repository");
  const runId = getJsonNumber(recovery, "private_ci_run_id");
  const headSha = getJsonString(recovery, "head_sha");
  const run = await reader.get(`repos/${repository}/actions/runs/${runId}`);
  if (
    !isJsonRecord(run) ||
    getJsonNumber(run, "id") !== runId ||
    getJsonString(run.repository, "full_name") !== repository ||
    getJsonString(run, "path") !== ".github/workflows/private-source-ci.yml" ||
    getJsonString(run, "event") !== "pull_request_target" ||
    getJsonString(run, "head_branch") !== getJsonString(recovery, "head_ref") ||
    getJsonString(run, "head_sha") !== headSha ||
    getJsonString(run, "name") !== getJsonString(recovery, "private_ci_name") ||
    getJsonString(run, "display_title") !== getJsonString(recovery, "private_ci_name") ||
    getJsonString(run, "status") !== "completed" ||
    getJsonString(run, "conclusion") !== "success" ||
    getJsonNumber(run, "run_attempt") !== 1
  ) {
    throw new CliError("The approved private source CI run does not match the PR snapshot.", 65);
  }
  const response = await reader.get(`repos/${repository}/actions/runs/${runId}/jobs?per_page=100`);
  const jobs = getJsonArray(response, "jobs").filter(isJsonRecord);
  const expectedJobs = policyStrings(recovery, "private_ci_jobs").sort();
  const actualJobs = jobs.map((job) => getJsonString(job, "name")).sort();
  if (
    expectedJobs.length !== 4 ||
    actualJobs.join("\n") !== expectedJobs.join("\n") ||
    jobs.some(
      (job) =>
        getJsonString(job, "status") !== "completed" ||
        getJsonString(job, "conclusion") !== "success"
    )
  ) {
    throw new CliError("Every private source CI job must pass for the exact PR head.", 65);
  }
}

async function verifyBaselineGateRun(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>,
  controlRepository: string
): Promise<void> {
  const runId = getJsonNumber(recovery, "gate_run_id");
  const attempt = getJsonNumber(recovery, "gate_run_attempt");
  const run = await reader.get(
    `repos/${controlRepository}/actions/runs/${runId}/attempts/${attempt}`
  );
  if (
    !isJsonRecord(run) ||
    getJsonNumber(run, "id") !== runId ||
    getJsonNumber(run, "run_attempt") !== attempt ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    getJsonString(run, "path") !== ".github/workflows/handle-pr-dispatch.yml" ||
    getJsonString(run, "head_branch") !== branchNameForRole("stable") ||
    getJsonString(run, "head_sha") !== getJsonString(recovery, "gate_head_sha") ||
    getJsonString(run, "event") !== "repository_dispatch" ||
    getJsonString(run, "status") !== "completed" ||
    getJsonString(run, "conclusion") !== "success"
  ) {
    throw new CliError("The reviewed central gate run does not match this recovery.", 65);
  }
  const response = await reader.get(
    `repos/${controlRepository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
  );
  const jobs = getJsonArray(response, "jobs").filter(isJsonRecord);
  const governance = jobs.find((job) => getJsonString(job, "name") === "PR Governance");
  const operational = jobs.find(
    (job) => getJsonString(job, "name") === "Development squash merge (operational)"
  );
  const failedSteps = operational
    ? getJsonArray(operational, "steps")
        .filter((step) => isJsonRecord(step) && getJsonString(step, "conclusion") === "failure")
        .map((step) => getJsonString(step, "name"))
    : [];
  if (
    !governance ||
    getJsonString(governance, "conclusion") !== "success" ||
    !operational ||
    getJsonString(operational, "conclusion") !== "failure" ||
    failedSteps.length !== 1 ||
    failedSteps[0] !== "Verify protected dev execution boundary"
  ) {
    throw new CliError(
      "The central gate did not fail only at the protected dev write boundary.",
      65
    );
  }
}

function assertSuccessfulPrReceipt(
  status: unknown,
  expectedDescription: string,
  targetUrl: string,
  context: string
): void {
  if (
    !isJsonRecord(status) ||
    getJsonString(status, "context") !== context ||
    getJsonString(status, "state") !== "success" ||
    originalStatusDescription(status) !== expectedDescription ||
    getJsonString(status, "target_url") !== targetUrl ||
    statusRunAttempt(status) !== 1
  ) {
    throw new CliError("Historical " + context + " status does not match the reviewed PR.", 65);
  }
}

async function verifyBaselineReceipts(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>,
  controlRepository: string,
  scope: PrCiScope,
  title: string
): Promise<void> {
  const repository = getJsonString(recovery, "repository");
  const headSha = getJsonString(recovery, "head_sha");
  const response = await reader.get(`repos/${repository}/commits/${headSha}/status`);
  const ciSubject = { repository, sha: headSha, context: "Dev CI Evidence" };
  const ciFingerprint = recoveryStatusFingerprint(recovery, ciSubject.context, ciSubject);
  const ciStatus = latestAttestedStatus(response, ciSubject, ciFingerprint);
  const ciRunUrl = `https://github.com/${controlRepository}/actions/runs/${getJsonNumber(recovery, "ci_run_id")}`;
  assertSuccessfulPrReceipt(ciStatus, prCiScopeDescription(scope), ciRunUrl, ciSubject.context);
  if (
    !(await hasVerifiedCiEvidence(reader, response, {
      controlRepository,
      targetRepository: repository,
      targetSha: headSha,
      expectedPrScope: scope,
      approvedStatusFingerprint: ciFingerprint,
      workflowPaths: ciEvidenceWorkflowPaths,
      runAttempts: 1,
    }))
  ) {
    throw new CliError("The successful central CI evidence does not match the exact PR scope.", 65);
  }

  const expectedGovernance = devGovernanceReceipt(scope, prTitleFingerprint(title));
  const gateRunUrl = `https://github.com/${controlRepository}/actions/runs/${getJsonNumber(recovery, "gate_run_id")}`;
  for (const context of governanceContexts) {
    const subject = { repository, sha: headSha, context };
    const fingerprint = recoveryStatusFingerprint(recovery, context, subject);
    const status = latestAttestedStatus(response, subject, fingerprint);
    assertSuccessfulPrReceipt(status, expectedGovernance, gateRunUrl, context);
    if (
      !(await hasVerifiedControlStatus(reader, response, context, {
        controlRepository,
        targetRepository: repository,
        targetSha: headSha,
        workflowPaths: prGateWorkflowPaths,
        approvedStatusFingerprint: fingerprint,
        runAttempts: 1,
      }))
    ) {
      throw new CliError("The successful central governance status is not verified.", 65);
    }
  }
}

async function verifyReviewedBaseline(
  reader: { get(path: string): Promise<unknown> },
  recovery: Record<string, unknown>,
  controlRepository: string
): Promise<void> {
  const repository = getJsonString(recovery, "repository");
  const baseSha = getJsonString(recovery, "base_sha");
  const writeSha = getJsonString(recovery, "write_sha");
  const headSha = getJsonString(recovery, "head_sha");
  const prNumber = getJsonNumber(recovery, "pr_number");
  const branch = await reader.get(`repos/${repository}/branches/${branchNameForRole("development")}`);
  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : undefined;
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : undefined;
  const title = getJsonString(pull, "title").replace(/[\r\n]/g, " ");
  if (
    !isJsonRecord(branch) ||
    getJsonString(branch.commit, "sha") !== writeSha ||
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    !base ||
    !head ||
    getJsonNumber(pull, "number") !== prNumber ||
    getJsonString(base, "ref") !== branchNameForRole("development") ||
    getJsonString(base, "sha") !== writeSha ||
    getJsonString(base.repo, "full_name") !== repository ||
    getJsonString(head, "ref") !== getJsonString(recovery, "head_ref") ||
    getJsonString(head, "sha") !== headSha ||
    getJsonString(head.repo, "full_name") !== repository ||
    getJsonString(pull, "merge_commit_sha") !== getJsonString(recovery, "merge_sha") ||
    !title
  ) {
    throw new CliError("The open PR or dev branch no longer matches the reviewed baseline.", 75);
  }
  await verifyBaselineCommitRange(reader, recovery);
  await verifyPrivateSourceRun(reader, recovery);
  await verifyBaselineGateRun(reader, recovery, controlRepository);
  await verifyBaselineReceipts(
    reader,
    recovery,
    controlRepository,
    {
      repository,
      prNumber,
      targetBranch: branchNameForRole("development"),
      baseSha: writeSha,
      headSha,
      mergeSha: getJsonString(recovery, "merge_sha"),
    },
    title
  );
  await assertTrustedDevWrite(reader, repository, baseSha, controlRepository);
}

async function publishRecoveredDevWriteGuard(
  reader: { get(path: string): Promise<unknown> },
  repository: string,
  writeSha: string,
  description: string,
  runUrl: string,
  statusToken: string
): Promise<void> {
  const writeStatuses = await reader.get(`repos/${repository}/commits/${writeSha}/status`);
  const priorReceipt = latestAttestedStatus(writeStatuses, {
    repository,
    sha: writeSha,
    context: "Dev Merge Receipt",
  });
  if (priorReceipt?.state === "success") {
    throw new CliError(
      "A successful Dev Merge Receipt already exists; recovery is unnecessary.",
      65
    );
  }

  const status = {
    repository,
    sha: writeSha,
    state: "success" as const,
    context: "Dev Write Guard",
    description,
    targetUrl: runUrl,
  };
  await postGithubCommitStatus({
    ...status,
    token: statusToken,
    description: signedStatusDescription(status),
  });
  console.log(`Recovered Dev Write Guard for ${repository}: ${writeSha}`);
}

async function recoverApprovedBridge(
  reader: { get(path: string): Promise<unknown> },
  recoveryId: string,
  controlRepository: string,
  runUrl: string,
  statusToken: string
): Promise<void> {
  const match = /^approved-bridge:([A-Za-z0-9_.-]+):([1-9][0-9]*)$/.exec(recoveryId);
  if (!match?.[1] || !match[2]) {
    throw new CliError("Invalid approved bridge recovery identity.", 65);
  }
  const repository = `${controlRepository.split("/")[0]}/${match[1]}`;
  const incidentNumber = Number(match[2]);
  if (!Number.isSafeInteger(incidentNumber)) throw new CliError("Invalid incident number.", 65);
  validateRepositoryCapability(repository, JSON.parse(readRepositoryPolicyText()), "pr");
  if (!isDevEnabled(readBranchPolicy(), repository)) {
    throw new CliError("Development is disabled for this repository.", 75);
  }
  const prefix = `repos/${repository}`;
  const repo = await reader.get(prefix);
  const branch = await reader.get(`${prefix}/branches/${branchNameForRole("development")}`);
  const writeSha = isJsonRecord(branch) ? getJsonString(branch.commit, "sha") : "";
  if (
    !isJsonRecord(repo) ||
    repo.private !== true ||
    repo.default_branch !== branchNameForRole("stable") ||
    repo.full_name !== repository ||
    !shaPattern.test(writeSha)
  ) {
    throw new CliError("Bridge recovery requires the current managed private dev branch.", 75);
  }
  const statuses = await reader.get(`${prefix}/commits/${writeSha}/status`);
  const failure = latestAttestedStatus(statuses, {
    repository,
    sha: writeSha,
    context: "Dev Write Guard",
  });
  const auditRunId = trustedControlRunId(getJsonString(failure, "target_url"), controlRepository);
  if (failure?.state !== "failure" || !auditRunId || statusRunAttempt(failure) !== 1) {
    throw new CliError("Bridge recovery requires an attested failed development audit.", 75);
  }
  const audit = await reader.get(`repos/${controlRepository}/actions/runs/${auditRunId}`);
  if (
    !isJsonRecord(audit) ||
    audit.id !== auditRunId ||
    getJsonString(audit.repository, "full_name") !== controlRepository ||
    audit.path !== ".github/workflows/intake.yml" ||
    audit.head_branch !== branchNameForRole("stable") ||
    audit.run_attempt !== 1 ||
    audit.status !== "completed" ||
    audit.conclusion !== "success"
  ) {
    throw new CliError("Bridge recovery audit publisher is not verified.", 75);
  }
  await verifyBaselineIncidentApproval(reader, {
    repository,
    write_sha: writeSha,
    incident_number: incidentNumber,
    incident_audit_run_id: auditRunId,
  });
  const commit = await reader.get(`${prefix}/git/commits/${writeSha}`);
  const baseSha =
    isJsonRecord(commit) && Array.isArray(commit.parents) && commit.parents.length === 1
      ? getJsonString(commit.parents[0], "sha")
      : "";
  if (!shaPattern.test(baseSha)) throw new CliError("Bridge recovery parent is invalid.", 75);
  await assertTrustedDevWrite(reader, repository, baseSha, controlRepository);
  await verifyApprovedBridgeWrite(reader, repository, baseSha, writeSha);
  const current = await reader.get(`${prefix}/branches/${branchNameForRole("development")}`);
  if (!isJsonRecord(current) || getJsonString(current.commit, "sha") !== writeSha) {
    throw new CliError("Development branch changed during bridge recovery.", 75);
  }
  await publishRecoveredDevWriteGuard(
    reader,
    repository,
    writeSha,
    `baseline-v1=${writeSha}`,
    runUrl,
    statusToken
  );
}

async function main(): Promise<void> {
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  if (
    controlRepository !== "fongap-labs/action-worker" ||
    process.env.DEV_WRITE_RECOVERY_CONFIRM !== "true"
  ) {
    throw new CliError("Recovery requires the confirmed Action Worker workflow on main.", 77);
  }
  const runId = Number(process.env.GITHUB_RUN_ID ?? "");
  const runUrl = process.env.DEV_WRITE_RECOVERY_RUN_URL ?? "";
  if (
    !Number.isSafeInteger(runId) ||
    runId < 1 ||
    runUrl !== "https://github.com/" + controlRepository + "/actions/runs/" + runId
  ) {
    throw new CliError("Invalid dev write recovery publisher.", 65);
  }
  const recoveryId = process.env.DEV_WRITE_RECOVERY_ID ?? "";
  const statusToken = requireToken("status");
  const reader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    requireToken("control"),
    statusToken
  );
  const currentRun = await reader.get("repos/" + controlRepository + "/actions/runs/" + runId);
  if (
    !isJsonRecord(currentRun) ||
    getJsonNumber(currentRun, "id") !== runId ||
    getJsonString(currentRun.repository, "full_name") !== controlRepository ||
    getJsonString(currentRun, "path") !== recoveryWorkflow ||
    getJsonString(currentRun, "head_branch") !== branchNameForRole("stable") ||
    getJsonString(currentRun, "event") !== "workflow_dispatch" ||
    getJsonString(currentRun, "status") !== "in_progress" ||
    getJsonNumber(currentRun, "run_attempt") !== 1
  ) {
    throw new CliError("Recovery must run once from the protected Action Worker main branch.", 65);
  }
  if (recoveryId.startsWith("approved-bridge:")) {
    await recoverApprovedBridge(reader, recoveryId, controlRepository, runUrl, statusToken);
    return;
  }
  const recovery = recoveryPolicy(recoveryId);
  const recoveryMode = getJsonString(recovery, "mode");
  const repository = getJsonString(recovery, "repository");
  const writeSha = getJsonString(recovery, "write_sha");
  const baseSha = getJsonString(recovery, "base_sha");
  const headSha = getJsonString(recovery, "head_sha");
  const mergeSha = getJsonString(recovery, "merge_sha");
  const prNumber = getJsonNumber(recovery, "pr_number");
  const ciRunId = getJsonNumber(recovery, "ci_run_id");
  const gateRunId = getJsonNumber(recovery, "gate_run_id");
  if (
    !repositoryPattern.test(repository) ||
    !["baseline", "merged-write"].includes(recoveryMode) ||
    ![writeSha, baseSha, headSha, mergeSha].every((sha) => shaPattern.test(sha)) ||
    ![prNumber, ciRunId, gateRunId].every((value) => Number.isSafeInteger(value) && value > 0)
  ) {
    throw new CliError("Invalid fixed dev write recovery identity.", 65);
  }

  if (recoveryMode === "baseline") {
    const privateCiRunId = getJsonNumber(recovery, "private_ci_run_id");
    if (!Number.isSafeInteger(privateCiRunId) || privateCiRunId < 1) {
      throw new CliError("Invalid fixed private source CI run identity.", 65);
    }
    await verifyBaselineIncidentApproval(reader, recovery);
    await verifyReviewedBaseline(reader, recovery, controlRepository);
    await publishRecoveredDevWriteGuard(
      reader,
      repository,
      writeSha,
      `baseline-v1=${writeSha}`,
      runUrl,
      statusToken
    );
    return;
  }

  await verifyIncidentApproval(reader, recovery);
  await verifyGovernanceFix(reader, recovery, controlRepository);
  await assertNoOpenManagedWriteIncidents(reader, repository, branchNameForRole("development"));

  const branch = await reader.get(`repos/${repository}/branches/${branchNameForRole("development")}`);
  if (!isJsonRecord(branch) || getJsonString(branch.commit, "sha") !== writeSha) {
    throw new CliError("The approved dev recovery target is no longer the current branch tip.", 75);
  }
  const pull = await reader.get(`repos/${repository}/pulls/${prNumber}`);
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : undefined;
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : undefined;
  const mergedAt = Date.parse(getJsonString(pull, "merged_at"));
  const title = getJsonString(pull, "title").replace(/[\r\n]/g, " ");
  if (
    !isJsonRecord(pull) ||
    !base ||
    !head ||
    getJsonNumber(pull, "number") !== prNumber ||
    pull.state !== "closed" ||
    pull.merged !== true ||
    getJsonString(base, "ref") !== branchNameForRole("development") ||
    getJsonString(base.repo, "full_name") !== repository ||
    getJsonString(head.repo, "full_name") !== repository ||
    getJsonString(head, "sha") !== headSha ||
    getJsonString(pull, "merge_commit_sha") !== writeSha ||
    !Number.isFinite(mergedAt) ||
    !title
  ) {
    throw new CliError("Merged PR identity does not match the approved dev write.", 65);
  }
  const scope: PrCiScope = {
    repository,
    prNumber,
    targetBranch: branchNameForRole("development"),
    baseSha,
    headSha,
    mergeSha,
  };
  const description = prCiScopeDescription(scope);
  const headStatuses = await reader.get(`repos/${repository}/commits/${headSha}/status`);
  const ciSubject = { repository, sha: headSha, context: "Dev CI Evidence" };
  const ciFingerprint = recoveryStatusFingerprint(recovery, ciSubject.context, ciSubject);
  const ciStatus = latestAttestedStatus(headStatuses, ciSubject, ciFingerprint);
  const ciUrl = `https://github.com/${controlRepository}/actions/runs/${ciRunId}`;
  assertSuccessfulReceipt(ciStatus, description, ciUrl, mergedAt, "Dev CI Evidence");
  if (
    !(await hasVerifiedCiEvidence(reader, headStatuses, {
      controlRepository,
      targetRepository: repository,
      targetSha: headSha,
      expectedPrScope: scope,
      approvedStatusFingerprint: ciFingerprint,
      workflowPaths: ciEvidenceWorkflowPaths,
      runAttempts: 1,
    }))
  ) {
    throw new CliError(
      "Original successful CI does not verify against the immutable PR scope.",
      65
    );
  }

  const governanceDescription = devGovernanceReceipt(scope, prTitleFingerprint(title));
  const gateUrl = `https://github.com/${controlRepository}/actions/runs/${gateRunId}`;
  for (const context of governanceContexts) {
    const subject = { repository, sha: headSha, context };
    const fingerprint = recoveryStatusFingerprint(recovery, context, subject);
    const status = latestAttestedStatus(headStatuses, subject, fingerprint);
    assertSuccessfulReceipt(status, governanceDescription, gateUrl, mergedAt, context);
  }
  const governanceSubject = {
    repository,
    sha: headSha,
    context: governanceContexts[0],
  };
  const gateFingerprint = recoveryStatusFingerprint(
    recovery,
    governanceSubject.context,
    governanceSubject
  );
  const gateStatus = latestAttestedStatus(headStatuses, governanceSubject, gateFingerprint);
  await verifyRecoveryGatePublisher(
    reader,
    gateRunId,
    gateUrl,
    controlRepository,
    Date.parse(getJsonString(gateStatus, "created_at")),
    getJsonString(recovery, "gate_failure_stage") || "admission"
  );

  const commit = await reader.get(`repos/${repository}/git/commits/${writeSha}`);
  if (
    !isJsonRecord(commit) ||
    getJsonString(commit, "sha") !== writeSha ||
    !Array.isArray(commit.parents) ||
    commit.parents.length !== 1 ||
    getJsonString(commit.parents[0], "sha") !== baseSha
  ) {
    throw new CliError("Approved squash commit does not match its recorded base.", 65);
  }
  await assertTrustedDevWrite(reader, repository, baseSha, controlRepository);
  await verifyDevSquashCommit(reader, scope, writeSha);

  await publishRecoveredDevWriteGuard(
    reader,
    repository,
    writeSha,
    description,
    runUrl,
    statusToken
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
