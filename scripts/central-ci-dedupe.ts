import { getJsonArray, getJsonNumber, getJsonString, GithubReader, isJsonRecord } from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { hasValidStatusAttestation } from "./status-attestation.ts";
import { trustedControlRunId } from "./ci-evidence.ts";
import { hasCompletedQueueDelivery } from "./merge-group-evidence.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const centralWorkflowPath = ".github/workflows/central-ci-dispatch.yml";

export function isCurrentCentralRun(runId: number, currentRunId = process.env.GITHUB_RUN_ID ?? ""): boolean {
  const current = Number(currentRunId);
  return Number.isSafeInteger(current) && current > 0 && runId === current;
}

function required(name: string): string {
  const value = process.env[name] ?? "";
  if (!value) throw new CliError(`${name} is required for central CI deduplication.`, 64);
  return value;
}

function validRun(
  value: unknown,
  requestId: string,
  controlRepository: string,
  requireRequestId = true
): boolean {
  if (!isJsonRecord(value)) return false;
  const title = [getJsonString(value, "display_title"), getJsonString(value, "name")].find(
    (item) => item === `Central CI ${requestId}` || item === requestId
  );
  return (
    (!requireRequestId || Boolean(title)) &&
    getJsonString(value.repository, "full_name") === controlRepository &&
    getJsonString(value, "path") === centralWorkflowPath &&
    getJsonString(value, "event") === "repository_dispatch" &&
    Number.isSafeInteger(getJsonNumber(value, "id")) &&
    getJsonNumber(value, "id") > 0
  );
}

function activeStatus(status: string): boolean {
  return ["queued", "in_progress", "pending", "waiting", "requested"].includes(status);
}

function finalConclusion(conclusion: string): boolean {
  return ["success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped"].includes(
    conclusion
  );
}

export function isReusableStatusRun(
  run: unknown,
  requestId: string,
  controlRepository: string,
  force: boolean,
  status: string
): boolean {
  return (
    !force &&
    validRun(run, requestId, controlRepository) &&
    getJsonString(run, "status") === "completed" &&
    finalConclusion(getJsonString(run, "conclusion")) &&
    ["success", "failure", "error"].includes(status)
  );
}

async function main(): Promise<void> {
  const repository = required("REPOSITORY");
  const headSha = required("HEAD_SHA");
  const baseSha = required("BASE_SHA");
  const targetBranch = required("TARGET_BRANCH");
  const requestId = required("REQUEST_ID");
  const force = process.env.FORCE === "true";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "fongap-labs/action-worker";
  const token = process.env.GH_TOKEN ?? "";
  if (!repositoryPattern.test(repository) || !repositoryPattern.test(controlRepository)) {
    throw new CliError("Central CI deduplication repository identity is invalid.", 65);
  }
  if (!shaPattern.test(baseSha) || !shaPattern.test(headSha)) {
    throw new CliError("Central CI deduplication requires complete base and head SHAs.", 65);
  }
  if (!token) throw new CliError("Central CI deduplication requires a scoped read token.", 77);

  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token, {
    credential: "app",
  });
  const context = gateContextsForBranch(loadGateContract(), repository, targetBranch).ci_evidence;
  const writeDecision = async (shouldRun: boolean): Promise<void> => {
    await appendLines(process.env.GITHUB_OUTPUT, [`should_run=${shouldRun}`]);
  };
  // Merge-group ingress can come from the native bridge or scheduled intake
  // with different request IDs. Their existing concurrency group serializes
  // both. The signed scope (same queue SHA, base/ref and control revision),
  // not the delivery ID, determines whether the completed verdict is reused.
  if (process.env.QUEUE_REF) {
    const scope = { repository, targetBranch, headRef: process.env.QUEUE_REF, baseSha, headSha };
    const statuses = await reader.get(`repos/${repository}/commits/${headSha}/status`);
    const completed = !force && await hasCompletedQueueDelivery(
      reader, scope, controlRepository, process.env.GITHUB_SHA ?? "",
      Number(process.env.GITHUB_RUN_ID), statuses
    );
    console.log(completed
      ? "Central CI exact queue execution already completed; duplicate delivery suppressed."
      : "Central CI has no completed verified queue delivery; execution is required.");
    await writeDecision(!completed);
    return;
  }
  const [statusResponse, runsResponse] = await Promise.all([
    reader.get(`repos/${repository}/commits/${headSha}/status`),
    reader.get(
      `repos/${controlRepository}/actions/workflows/central-ci-dispatch.yml/runs?event=repository_dispatch&per_page=100`
    ),
  ]);
  const statuses = isJsonRecord(statusResponse) ? getJsonArray(statusResponse, "statuses") : [];
  const latest = statuses
    .filter(
      (item) =>
        isJsonRecord(item) &&
        getJsonString(item, "context") === context &&
        trustedControlRunId(getJsonString(item, "target_url"), controlRepository) !== null &&
        hasValidStatusAttestation(item, { repository, sha: headSha, context })
    )
    .sort((left, right) => getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at")))[0];
  const statusRunId =
    isJsonRecord(latest) ? trustedControlRunId(getJsonString(latest, "target_url"), controlRepository) : null;
  if (
    isJsonRecord(latest) &&
    statusRunId !== null &&
    !isCurrentCentralRun(statusRunId) &&
    hasValidStatusAttestation(latest, { repository, sha: headSha, context })
  ) {
    const statusRun = await reader.get(`repos/${controlRepository}/actions/runs/${statusRunId}`);
    if (validRun(statusRun, requestId, controlRepository) && activeStatus(getJsonString(statusRun, "status"))) {
      console.log("Central CI duplicate task is already active through its signed status.");
      await writeDecision(false);
      return;
    }
    if (isReusableStatusRun(statusRun, requestId, controlRepository, force, getJsonString(latest, "state"))) {
      console.log(`Central CI duplicate task suppressed state=${getJsonString(latest, "state")}.`);
      await writeDecision(false);
      return;
    }
  }

  const runs = isJsonRecord(runsResponse) ? getJsonArray(runsResponse, "workflow_runs") : [];
  for (const run of runs) {
    if (!validRun(run, requestId, controlRepository)) continue;
    if (isCurrentCentralRun(getJsonNumber(run, "id"))) continue;
    const status = getJsonString(run, "status");
    if (activeStatus(status)) {
      console.log("Central CI duplicate task is already active.");
      await writeDecision(false);
      return;
    }
  }
  console.log("Central CI task has no final result; execution is allowed.");
  await writeDecision(true);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
