import {
  hasVerifiedControlStatus,
  isVerifiedCiFailureRun,
  type JsonReader,
  latestCiStatus,
  mainWriteGuardWorkflowPaths,
  trustedControlRunId,
} from "./ci-evidence.ts";
import { parseCiFailureMarker } from "./ci-failure-fingerprint.ts";
import { requireStatusToken } from "./control-token.ts";
import { readJobLog } from "./diagnose-ci-failure.ts";
import {
  getJsonArray,
  getJsonNumber,
  getJsonString,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { isAncestor } from "./historical-main-review.ts";
import { previousMainCommitSha } from "./main-status-reconcile.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";
import { originalStatusDescription, statusRunAttempt } from "./status-attestation.ts";

const shaPattern = /^[a-f0-9]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// The reviewed fix for private documentation baseline CI (PR #2190).
export const privateDocsRepairSha = "c9385dd9dff988c6897d30d65e435d1c80697181";
const firstRevalidationSha = "81108dafc25abffcfef18634c5830660af8e07cc";

export function isPrivateDocsControlFailure(log: string): boolean {
  return /^\S+Z Private docs baseline contains an unapproved tracked file\.\r?\n\S+Z ##\[error\]Process completed with exit code 65\.\r?$/m.test(
    log
  );
}

async function originalPrivateDocsFailure(
  reader: JsonReader,
  repository: string,
  sha: string,
  controlRepository: string,
  response: unknown
): Promise<unknown> {
  const latest = latestCiStatus(response, "CI Evidence");
  if (
    getJsonString(latest, "state") !== "failure" ||
    originalStatusDescription(latest) !==
      "Central CI stopped before running tests; open the run for the reason"
  ) {
    return latest;
  }
  const runId = trustedControlRunId(getJsonString(latest, "target_url"), controlRepository);
  const attempt = statusRunAttempt(latest);
  if (!runId || !attempt) return latest;
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
  if (
    !isVerifiedCiFailureRun(run, latest, {
      controlRepository,
      targetRepository: repository,
      targetSha: sha,
    }) ||
    getJsonString(run, "head_sha") !== firstRevalidationSha ||
    getJsonNumber(run, "run_attempt") !== attempt
  ) {
    return latest;
  }
  const jobsResponse = await reader.get(
    `repos/${controlRepository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
  );
  const jobs = getJsonArray(jobsResponse, "jobs").filter(isJsonRecord);
  const failed = jobs.filter((job) => getJsonString(job, "conclusion") === "failure");
  if (
    jobs.length >= 100 ||
    failed.length !== 1 ||
    getJsonString(failed[0], "name") !== "Prepare Central CI"
  ) {
    return latest;
  }
  const steps = getJsonArray(failed[0], "steps").filter(
    (step) => getJsonString(step, "conclusion") === "failure"
  );
  if (
    steps.length !== 1 ||
    getJsonString(steps[0], "name") !== "Enforce central engineering ownership before CI routing"
  ) {
    return latest;
  }
  const history = await reader.get(
    `repos/${repository}/commits/${sha}/statuses?per_page=100&page=1`
  );
  if (!Array.isArray(history) || history.length >= 100) return latest;
  const ciStatuses = history
    .filter(isJsonRecord)
    .filter((status) => getJsonString(status, "context") === "CI Evidence");
  if (
    getJsonNumber(ciStatuses[0], "id") !== getJsonNumber(latest, "id") ||
    getJsonNumber(latest, "id") <= 0
  ) {
    return latest;
  }
  // The next status must be the original signed failure, not an unrelated historic attempt.
  return ciStatuses[1] ?? latest;
}

export async function canRevalidateMainCi(
  reader: JsonReader,
  repository: string,
  sha: string,
  currentMainSha: string,
  controlRepository: string,
  controlSha: string,
  readLog: (jobId: number) => Promise<string>,
  response: unknown
): Promise<boolean> {
  if (
    !repositoryPattern.test(repository) ||
    !repositoryPattern.test(controlRepository) ||
    repository === controlRepository ||
    ![sha, currentMainSha, controlSha].every((value) => shaPattern.test(value))
  ) {
    return false;
  }
  const status = await originalPrivateDocsFailure(
    reader,
    repository,
    sha,
    controlRepository,
    response
  );
  const marker = parseCiFailureMarker(originalStatusDescription(status));
  if (getJsonString(status, "state") !== "failure" || !marker || marker.retryable) return false;
  const runId = trustedControlRunId(getJsonString(status, "target_url"), controlRepository);
  const attempt = statusRunAttempt(status);
  if (!runId || !attempt) return false;
  const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
  const failedControlSha = getJsonString(run, "head_sha");
  if (
    !isVerifiedCiFailureRun(run, status, {
      controlRepository,
      targetRepository: repository,
      targetSha: sha,
    }) ||
    getJsonNumber(run, "run_attempt") !== attempt ||
    getJsonString(run, "path") !== ".github/workflows/central-ci-dispatch.yml" ||
    !shaPattern.test(failedControlSha) ||
    failedControlSha === privateDocsRepairSha ||
    !(await isAncestor(reader, controlRepository, failedControlSha, privateDocsRepairSha)) ||
    !(await isAncestor(reader, controlRepository, privateDocsRepairSha, controlSha))
  ) {
    return false;
  }

  if (sha !== currentMainSha) {
    const history = await reader.get(
      `repos/${repository}/commits?sha=${currentMainSha}&per_page=2`
    );
    if (previousMainCommitSha(history, currentMainSha) !== sha) return false;
  }
  if (
    !(await hasVerifiedControlStatus(reader, response, "Main Write Guard", {
      controlRepository,
      targetRepository: repository,
      targetSha: sha,
      workflowPaths: mainWriteGuardWorkflowPaths,
      runAttempts: 1,
      retryDelayMs: 0,
    }))
  ) {
    return false;
  }
  const jobsResponse = await reader.get(
    `repos/${controlRepository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`
  );
  const jobs = getJsonArray(jobsResponse, "jobs").filter(isJsonRecord);
  if (jobs.length >= 100) return false;
  const failed = jobs.filter((job) => getJsonString(job, "conclusion") === "failure");
  const linux = failed.find(
    (job) => getJsonString(job, "name") === "Central CI / Linux (all) / Linux"
  );
  if (
    !linux ||
    failed.length !== 2 ||
    !failed.some((job) => getJsonString(job, "name") === "Publish Central CI") ||
    !jobs.some(
      (job) =>
        getJsonString(job, "name") === "Central CI / Security" &&
        getJsonString(job, "conclusion") === "success"
    )
  ) {
    return false;
  }
  const failedSteps = getJsonArray(linux, "steps").filter(
    (step) => getJsonString(step, "conclusion") === "failure"
  );
  const jobId = getJsonNumber(linux, "id");
  return (
    failedSteps.length === 1 &&
    getJsonString(failedSteps[0], "name") === "Run trusted Linux CI" &&
    Number.isSafeInteger(jobId) &&
    jobId > 0 &&
    isPrivateDocsControlFailure(await readLog(jobId))
  );
}

async function main(): Promise<void> {
  const [repository = "", sha = "", currentMainSha = ""] = process.argv.slice(2);
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  const controlSha = process.env.GITHUB_SHA ?? "";
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  if (!token) throw new CliError("CI revalidation read token is missing.", 77);
  const reader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    token,
    requireStatusToken()
  );
  if (!repositoryPattern.test(repository) || !shaPattern.test(sha)) {
    throw new CliError("Invalid CI revalidation subject.", 64);
  }
  const response = await reader.get(`repos/${repository}/commits/${sha}/status`);
  const allowed = await canRevalidateMainCi(
    reader,
    repository,
    sha,
    currentMainSha,
    controlRepository,
    controlSha,
    (jobId) => readJobLog(controlRepository, jobId, token),
    response
  );
  console.log(allowed ? "true" : "false");
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
