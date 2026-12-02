import { readFileSync } from "node:fs";
import {
  ciEvidenceWorkflowPaths,
  hasVerifiedCiEvidence,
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

function recoveryPolicy(): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync("policies/dev-write-recoveries.json", "utf8"));
  const entries = isJsonRecord(value) ? value.recoveries : undefined;
  const statusReceipts =
    Array.isArray(entries) && isJsonRecord(entries[0]) && isJsonRecord(entries[0].status_receipts)
      ? entries[0].status_receipts
      : undefined;
  if (
    !isJsonRecord(value) ||
    value.schema_version !== 1 ||
    !Array.isArray(entries) ||
    entries.length !== 1 ||
    !isJsonRecord(entries[0]) ||
    !statusReceipts ||
    Object.keys(statusReceipts).sort().join(",") !==
      ["Dev CI Evidence", "Dev PR Governance", "validate-merge-dev"].sort().join(",")
  ) {
    throw new CliError("Invalid approved dev write recovery policy.", 65);
  }
  return entries[0];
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
    getJsonString(issue, "title") !== incidentTitle(sha, "dev") ||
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
    getJsonString(base, "ref") !== "main" ||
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

async function verifyFailedAdmissionPublisher(
  reader: { get(path: string): Promise<unknown> },
  runId: number,
  expectedUrl: string,
  controlRepository: string,
  statusCreatedAt: number
): Promise<void> {
  const run = await reader.get("repos/" + controlRepository + "/actions/runs/" + runId);
  const runStarted = Date.parse(getJsonString(run, "run_started_at"));
  const runUpdated = Date.parse(getJsonString(run, "updated_at"));
  if (
    !isJsonRecord(run) ||
    getJsonNumber(run, "id") !== runId ||
    getJsonString(run.repository, "full_name") !== controlRepository ||
    getJsonString(run, "path") !== ".github/workflows/handle-pr-dispatch.yml" ||
    !prGateWorkflowPaths.includes(getJsonString(run, "path")) ||
    getJsonString(run, "head_branch") !== "main" ||
    getJsonString(run, "event") !== "repository_dispatch" ||
    getJsonString(run, "status") !== "completed" ||
    getJsonString(run, "conclusion") !== "failure" ||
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
  if (
    failedSteps.length !== 1 ||
    !failedStep ||
    failedStep.job !== "PR Governance" ||
    failedStep.step !== "Verify dev merge admission without write access"
  ) {
    throw new CliError("Historical gate run failed outside the reviewed status-readback step.", 65);
  }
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
  const recovery = recoveryPolicy();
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
    ![writeSha, baseSha, headSha, mergeSha].every((sha) => shaPattern.test(sha)) ||
    ![prNumber, ciRunId, gateRunId].every((value) => Number.isSafeInteger(value) && value > 0)
  ) {
    throw new CliError("Invalid fixed dev write recovery identity.", 65);
  }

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
    getJsonString(currentRun, "head_branch") !== "main" ||
    getJsonString(currentRun, "event") !== "workflow_dispatch" ||
    getJsonString(currentRun, "status") !== "in_progress" ||
    getJsonNumber(currentRun, "run_attempt") !== 1
  ) {
    throw new CliError("Recovery must run once from the protected Action Worker main branch.", 65);
  }
  await verifyIncidentApproval(reader, recovery);
  await verifyGovernanceFix(reader, recovery, controlRepository);
  await assertNoOpenManagedWriteIncidents(reader, repository, "dev");

  const branch = await reader.get("repos/" + repository + "/branches/dev");
  if (!isJsonRecord(branch) || getJsonString(branch.commit, "sha") !== writeSha) {
    throw new CliError("The approved dev recovery target is no longer the current branch tip.", 75);
  }
  const pull = await reader.get("repos/" + repository + "/pulls/" + prNumber);
  const base = isJsonRecord(pull) && isJsonRecord(pull.base) ? pull.base : undefined;
  const head = isJsonRecord(pull) && isJsonRecord(pull.head) ? pull.head : undefined;
  const mergedAt = Date.parse(getJsonString(pull, "merged_at"));
  const title = getJsonString(pull, "title").replace(/[\\r\\n]/g, " ");
  if (
    !isJsonRecord(pull) ||
    !base ||
    !head ||
    getJsonNumber(pull, "number") !== prNumber ||
    pull.state !== "closed" ||
    pull.merged !== true ||
    getJsonString(base, "ref") !== "dev" ||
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
    targetBranch: "dev",
    baseSha,
    headSha,
    mergeSha,
  };
  const description = prCiScopeDescription(scope);
  const headStatuses = await reader.get("repos/" + repository + "/commits/" + headSha + "/status");
  const ciSubject = { repository, sha: headSha, context: "Dev CI Evidence" };
  const ciFingerprint = recoveryStatusFingerprint(recovery, ciSubject.context, ciSubject);
  const ciStatus = latestAttestedStatus(headStatuses, ciSubject, ciFingerprint);
  const ciUrl = "https://github.com/" + controlRepository + "/actions/runs/" + ciRunId;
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
  const gateUrl = "https://github.com/" + controlRepository + "/actions/runs/" + gateRunId;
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
  await verifyFailedAdmissionPublisher(
    reader,
    gateRunId,
    gateUrl,
    controlRepository,
    Date.parse(getJsonString(gateStatus, "created_at"))
  );

  const commit = await reader.get("repos/" + repository + "/git/commits/" + writeSha);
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

  const writeStatuses = await reader.get(
    "repos/" + repository + "/commits/" + writeSha + "/status"
  );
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
  console.log("Recovered Dev Write Guard for " + repository + ": " + writeSha);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
