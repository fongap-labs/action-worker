import { readFileSync } from "node:fs";
import {
  isCiNotRunVerdict,
  isHistoricalCiRevalidation,
  trustedControlRunId,
} from "./ci-evidence.ts";
import { findDefaultBranch } from "./branch-publication-policy.ts";
import { decideCiFailureRetry, hasUnresolvedCiEvidenceFailure } from "./ci-failure-budget.ts";
import {
  defaultBranchCiContext,
  gateContextsForBranch,
  loadGateContract,
} from "./governance-gate-contract.ts";
import { parseCiFailureMarker } from "./ci-failure-fingerprint.ts";
import { readJobLog } from "./diagnose-ci-failure.ts";
import {
  GithubHttpError,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  githubEnvironment,
  isGithubMissing,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { prefetchRepositorySnapshots } from "./graphql-prefetch.ts";
import { hasRelevantControlChange, trustedIntakeTarget } from "./intake-event-scope.ts";
import { reportScheduleHistory } from "./intake-observability.ts";
import { requireIntakeStatusToken, reserveIntakeCommitStatus } from "./intake-status-token.ts";
import { canRevalidateMainCi } from "./main-ci-revalidation.ts";
import { previousMainCommitSha } from "./main-status-reconcile.ts";
import {
  isArchivedRepository,
  readRepositoryPolicyText,
  repositoriesForCapability,
} from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain, parseJson, runCommand } from "./runtime-command.ts";
import {
  latestAttestedStatus,
  originalStatusDescription,
  statusRunAttempt,
} from "./status-attestation.ts";

type GithubGet = {
  get(path: string): Promise<unknown>;
};

type Dispatch = (
  repository: string,
  headSha: string,
  baseSha: string | undefined,
  targetBranch: string
) => Promise<void>;
type Reserve = (repository: string, headSha: string, targetBranch: string) => Promise<void>;

export type CiIntakeResult = {
  repositories: number;
  dispatched: number;
  in_flight: number;
  already_processed: number;
  failed_repositories: string[];
  blocked_ci_evidence?: number;
};

const shaPattern = /^[0-9a-f]{40}$/;
export const PENDING_STATUS_LEASE_MS = 120_000;

type StatusFact = {
  state: string;
  target_url: string;
  updated_at: string;
  description: string;
  attempt: number | null;
};

function latestStatus(
  value: unknown,
  context: string,
  repository: string,
  sha: string
): StatusFact | null {
  if (!isJsonRecord(value) || !Array.isArray(value.statuses)) {
    throw new CliError("GitHub commit status response is invalid.", 65);
  }
  const latest = latestAttestedStatus(value, { repository, sha, context });
  if (!latest) return null;
  return {
    state: getJsonString(latest, "state"),
    target_url: getJsonString(latest, "target_url"),
    updated_at: getJsonString(latest, "updated_at"),
    description: originalStatusDescription(latest),
    attempt: statusRunAttempt(latest),
  };
}

function pendingLeaseActive(fact: StatusFact, nowMs = Date.now()): boolean {
  const updatedAtMs = Date.parse(fact.updated_at);
  return (
    Number.isFinite(updatedAtMs) &&
    nowMs >= updatedAtMs &&
    nowMs - updatedAtMs < PENDING_STATUS_LEASE_MS
  );
}

/** The CI status context for the live default branch targeted by this task. */
function mainCiContext(
  repository: string,
  targetBranch: string,
  controlRepository: string
): string {
  const contract = loadGateContract();
  if (!(repository in contract.branch_status_contexts)) {
    return defaultBranchCiContext(contract, repository, controlRepository);
  }
  return gateContextsForBranch(contract, repository, targetBranch).ci_evidence;
}

async function ciState(
  value: unknown,
  reader: GithubGet,
  controlRepository: string,
  repository: string,
  sha: string,
  targetBranch: string,
  currentControlHeadSha = ""
): Promise<"dispatch" | "in-flight" | "processed"> {
  const context = mainCiContext(repository, targetBranch, controlRepository);
  const fact = latestStatus(value, context, repository, sha);
  if (!fact) return "dispatch";
  // Main CI is required even when a signed PR gate is allowed to skip PR CI.
  if (fact.state === "success") {
    return isCiNotRunVerdict(fact.description) || isHistoricalCiRevalidation(fact.description)
      ? "dispatch"
      : "processed";
  }
  // Retry only a signed transient failure after its delay and within the source SHA's shared budget.
  if (fact.state === "failure" || fact.state === "error") {
    const marker = parseCiFailureMarker(fact.description);
    if (fact.state === "failure" && marker) {
      if (!controlRepository) return "processed";
      const decision = await decideCiFailureRetry(
        value,
        reader,
        controlRepository,
        repository,
        sha,
        context
      );
      return decision === "retry" ? "dispatch" : decision === "wait" ? "in-flight" : "processed";
    }

    // Compatibility for pre-fingerprint statuses: only a new, verified control revision may
    // trigger one re-evaluation. Never repeat a legacy failure on the same control revision.
    if (!shaPattern.test(currentControlHeadSha) || !controlRepository) return "processed";
    const runId = trustedControlRunId(fact.target_url, controlRepository);
    if (!runId || fact.attempt === null) return "processed";
    const runPath = `repos/${controlRepository}/actions/runs/${runId}`;
    const run = await reader.get(runPath);
    if (
      !isJsonRecord(run) ||
      run.status !== "completed" ||
      typeof run.head_sha !== "string" ||
      !shaPattern.test(run.head_sha) ||
      run.head_sha === currentControlHeadSha
    ) {
      return "processed";
    }
    // A skipped rerun may succeed without replacing the signed failure from the run attempt
    // that originally failed. Verify that exact attempt before treating the failed control
    // revision as stale.
    const currentAttempt = getJsonNumber(run, "run_attempt");
    const failedRun =
      currentAttempt > fact.attempt
        ? await reader.get(`${runPath}/attempts/${fact.attempt}`)
        : run;
    if (
      !isJsonRecord(failedRun) ||
      getJsonNumber(failedRun, "id") !== runId ||
      getJsonNumber(failedRun, "run_attempt") !== fact.attempt ||
      getJsonString(failedRun, "head_sha") !== run.head_sha ||
      getJsonString(failedRun.repository, "full_name") !== controlRepository ||
      getJsonString(failedRun, "path") !== ".github/workflows/central-ci-dispatch.yml" ||
      getJsonString(failedRun, "event") !== "repository_dispatch" ||
      getJsonString(failedRun, "head_branch") !== (findDefaultBranch(controlRepository) ?? "") ||
      failedRun.status !== "completed" ||
      failedRun.conclusion !== "failure"
    ) {
      return "processed";
    }
    return await hasRelevantControlChange(reader, controlRepository, getJsonString(failedRun, "head_sha"), currentControlHeadSha, repository)
      ? "dispatch" : "processed";
  }
  if (fact.state !== "pending") return "processed";

  if (!controlRepository) {
    return "in-flight";
  }

  const runId = trustedControlRunId(fact.target_url, controlRepository);
  if (runId) {
    const run = await reader.get(`repos/${controlRepository}/actions/runs/${runId}`);
    const runStatus = isJsonRecord(run) && typeof run.status === "string" ? run.status : "";
    if (["queued", "in_progress", "pending", "waiting", "requested"].includes(runStatus)) {
      return "in-flight";
    }
    if (
      await hasUnresolvedCiEvidenceFailure(
        value,
        reader,
        controlRepository,
        repository,
        sha,
        currentControlHeadSha,
        context
      )
    ) {
      return "processed";
    }
  }

  return pendingLeaseActive(fact) ? "in-flight" : "dispatch";
}

async function defaultHead(
  reader: GithubGet,
  repository: string
): Promise<{ headSha: string; baseSha: string; targetBranch: string; archived: boolean; privateRepository: boolean }> {
  // Resolve the live default branch from GitHub metadata. This is the one task
  // whose semantics explicitly require the repository default branch; the
  // branch name is then carried explicitly as target_branch end to end.
  const metadata = await reader.get(`repos/${repository}`);
  const targetBranch = isJsonRecord(metadata) ? getJsonString(metadata, "default_branch") : "";
  if (
    !isJsonRecord(metadata) ||
    metadata.full_name !== repository ||
    !/^[A-Za-z0-9._/-]{1,200}$/.test(targetBranch) ||
    targetBranch.includes("..")
  ) {
    throw new CliError(`Repository default branch metadata is invalid: ${repository}.`, 65);
  }
  if (isArchivedRepository(metadata)) {
    return { headSha: "", baseSha: "", targetBranch, archived: true, privateRepository: metadata.private === true };
  }
  const commits = await reader.get(`repos/${repository}/commits?per_page=1`);
  if (!Array.isArray(commits) || !isJsonRecord(commits[0])) {
    throw new CliError(`GitHub default-branch commit list response is invalid: ${repository}.`, 65);
  }
  const headSha = getJsonString(commits[0], "sha");
  const baseSha = getJsonString(
    Array.isArray(commits[0].parents) ? commits[0].parents[0] : undefined,
    "sha"
  );
  if (!shaPattern.test(headSha)) {
    throw new CliError(`Repository default head SHA is invalid: ${repository}.`, 65);
  }
  return {
    headSha,
    baseSha: shaPattern.test(baseSha) ? baseSha : headSha,
    targetBranch,
    archived: false,
    privateRepository: metadata.private === true,
  };
}

/** A new native source-owned success may wake read-only verification of the
 * exact failed head, never a private source rerun. Enrollment is taken from the
 * same reviewed caller registry as the native-ref gate. */
export async function hasFreshNativePrivateRefSuccess(
  reader: GithubGet, repository: string, branch: string, headSha: string, failedAt: string,
  policy: unknown = JSON.parse(readFileSync("policies/private-ref-callers.json", "utf8"))
): Promise<boolean> {
  if (!isJsonRecord(policy) || policy.schema_version !== 1 || !Array.isArray(policy.callers)) {
    throw new CliError("Private ref caller registry is invalid.", 65);
  }
  if (policy.callers.filter((caller) => isJsonRecord(caller) &&
    caller.repository === repository && caller.path === ".github/workflows/private-ref-ci.yml" &&
    /^[0-9a-f]{64}$/.test(getJsonString(caller, "sha256"))).length !== 1) return false;
  const previous = Date.parse(failedAt);
  if (!Number.isFinite(previous)) return false;
  let response: unknown;
  try {
    response = await reader.get(`repos/${repository}/actions/workflows/private-ref-ci.yml/runs?event=push&head_sha=${headSha}&per_page=100`);
  } catch (error) {
    if (isGithubMissing(error)) return false;
    throw error;
  }
  if (!isJsonRecord(response) || !Number.isSafeInteger(response.total_count) ||
      getJsonNumber(response, "total_count") !== getJsonArray(response, "workflow_runs").length) return false;
  const matching = getJsonArray(response, "workflow_runs").filter((run) =>
    isJsonRecord(run) && getJsonString(run.repository, "full_name") === repository &&
    run.path === ".github/workflows/private-ref-ci.yml" && run.event === "push" &&
    run.head_sha === headSha && run.head_branch === branch &&
    run.name === `private-ref-${headSha}` && run.display_title === `private-ref-${headSha}` &&
    getJsonNumber(run, "id") > 0 && getJsonNumber(run, "run_attempt") > 0
  ).sort((a, b) => getJsonNumber(b, "id") - getJsonNumber(a, "id"));
  const latest = matching[0];
  return isJsonRecord(latest) && latest.status === "completed" && latest.conclusion === "success" &&
    Date.parse(getJsonString(latest, "updated_at")) > previous;
}

export async function scanMainCi(
  policyValue: unknown,
  reader: GithubGet,
  dispatch: Dispatch,
  excludedRepository = "",
  reserve?: Reserve,
  onlyRepository = "",
  currentControlHeadSha = "",
  revalidate?: (
    repository: string,
    headSha: string,
    status: unknown,
    targetBranch: string
  ) => Promise<{
    count: number;
    isCurrentDispatched: boolean;
  }>
): Promise<CiIntakeResult> {
  const repositories = repositoriesForCapability(policyValue, "pr").filter(
    (repository) =>
      repository !== excludedRepository && (!onlyRepository || repository === onlyRepository)
  );
  const result: CiIntakeResult = {
    repositories: repositories.length,
    dispatched: 0,
    in_flight: 0,
    already_processed: 0,
    failed_repositories: [],
  };

  for (const repository of repositories) {
    try {
      const { headSha, baseSha, targetBranch, archived, privateRepository } = await defaultHead(reader, repository);
      if (archived) {
        console.log(`::notice::${repository} is archived; central CI intake skipped (read-only).`);
        continue;
      }
      const status = await reader.get(`repos/${repository}/commits/${headSha}/status`);
      const existing = privateRepository ? latestStatus(status, mainCiContext(repository, targetBranch, excludedRepository), repository, headSha) : null;
      // A terminal private result is not a license to rerun private source.
      // New source commits and independently authorized exact CI events retain
      // their existing paths; the intake scan records the unresolved block.
      if (privateRepository && existing && ["failure", "error"].includes(existing.state)) {
        if (await hasFreshNativePrivateRefSuccess(reader, repository, targetBranch, headSha, existing.updated_at)) {
          if (reserve) await reserve(repository, headSha, targetBranch);
          await dispatch(repository, headSha, baseSha, targetBranch);
          result.dispatched += 1;
        } else {
          result.blocked_ci_evidence = (result.blocked_ci_evidence ?? 0) + 1;
        }
        continue;
      }
      if (revalidate && !privateRepository) {
        const recovery = await revalidate(repository, headSha, status, targetBranch);
        result.dispatched += recovery.count;
        if (recovery.isCurrentDispatched) continue;
      }
      const state = await ciState(
        status,
        reader,
        excludedRepository,
        repository,
        headSha,
        targetBranch,
        currentControlHeadSha
      );
      if (state === "in-flight") {
        result.in_flight += 1;
        continue;
      }
      if (state === "processed") {
        result.already_processed += 1;
        continue;
      }
      if (reserve) {
        await reserve(repository, headSha, targetBranch);
      }
      await dispatch(repository, headSha, baseSha, targetBranch);
      result.dispatched += 1;
    } catch (error) {
      result.failed_repositories.push(repository);
      const detail =
        error instanceof GithubHttpError
          ? `GitHub HTTP ${error.status} (${error.kind})`
          : error instanceof CliError
            ? `CLI exit ${error.exitCode}`
            : error instanceof Error
              ? error.name
              : "unknown error";
      console.error(`::error::Main CI reconciliation failed for ${repository}: ${detail}.`);
    }
  }

  return result;
}

async function reserveCiStatus(
  controlRepository: string,
  token: string,
  repository: string,
  headSha: string,
  targetBranch: string
): Promise<void> {
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const serverUrl = (process.env.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  if (!runId) {
    throw new CliError("GITHUB_RUN_ID is required to reserve central CI status.", 64);
  }
  const targetUrl = `${serverUrl}/${controlRepository}/actions/runs/${runId}`;
  await reserveIntakeCommitStatus(
    token,
    repository,
    headSha,
    mainCiContext(repository, targetBranch, controlRepository),
    "Central CI queued by central intake",
    targetUrl
  );
}

async function dispatchCentralCi(
  controlRepository: string,
  token: string,
  repository: string,
  headSha: string,
  baseSha: string,
  targetBranch: string,
  isRevalidation = false
): Promise<void> {
  const safeRepository = repository.replace(/[^A-Za-z0-9_.-]/g, "-");
  const body = {
    event_type: "run-central-ci-ref",
    client_payload: {
      schema_version: "1",
      request_id: `ci-intake:${safeRepository}:${headSha.slice(0, 12)}`,
      repository,
      base_sha: baseSha,
      head_sha: headSha,
      target_branch: targetBranch,
      source: "event",
      ...(isRevalidation ? { revalidation: true } : {}),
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


async function main(): Promise<void> {
  const policyRaw = readRepositoryPolicyText() ?? "";
  const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
  const statusToken = requireIntakeStatusToken(process.env.AW_STATUS_API_TOKEN);
  const ingressToken = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlRepository = process.env.AW_CONTROL_REPOSITORY ?? "";
  const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
  // A task source request needs CI for its own repository now, not on the next scheduled scan.
  const onlyRepository = process.env.AW_CI_INTAKE_REPOSITORY ?? "";

  if (onlyRepository && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(onlyRepository)) {
    throw new CliError("AW_CI_INTAKE_REPOSITORY must be owner/repository.", 64);
  }

  if (!policyRaw || !controlToken || !ingressToken || !controlRepository) {
    throw new CliError(
      "AW_REPOSITORY_POLICY, AW_CONTROL_TOKEN, AW_DISPATCH_API_TOKEN, and AW_CONTROL_REPOSITORY are required.",
      64
    );
  }

  const policy = parseJson(policyRaw, "AW_REPOSITORY_POLICY must be valid JSON.", 65);
  const target = trustedIntakeTarget(policy, process.env.AW_INTAKE_TARGET_REPOSITORY ?? "");
  const baseReader = statusAwareReader(apiUrl, controlToken, statusToken);
  const scanScope = onlyRepository || target;
  const prefetchRepositories = repositoriesForCapability(policy, "pr").filter(
    (repository) =>
      repository !== controlRepository && (!scanScope || repository === scanScope)
  );
  let prefetched: Awaited<ReturnType<typeof prefetchRepositorySnapshots>> = {
    reader: baseReader,
    snapshots: new Map(),
  };
  try {
    prefetched = await prefetchRepositorySnapshots(baseReader, prefetchRepositories);
  } catch {
    console.warn("::notice::GraphQL main-ci prefetch unavailable; using REST reads.");
  }
  const reader = prefetched.reader;
  const controlSha = process.env.GITHUB_SHA ?? "";
  const shouldRevalidate = process.env.GITHUB_EVENT_NAME === "push" || Boolean(target);
  const result = await scanMainCi(
    policy,
    reader,
    async (repository, headSha, baseSha, targetBranch) => {
      await dispatchCentralCi(
        controlRepository,
        ingressToken,
        repository,
        headSha,
        baseSha ?? headSha,
        targetBranch
      );
    },
    controlRepository,
    async (repository, headSha, targetBranch) => {
      await reserveCiStatus(controlRepository, statusToken, repository, headSha, targetBranch);
    },
    onlyRepository || target,
    controlSha,
    shouldRevalidate
      ? async (repository, headSha, status, targetBranch) => {
          const history = await reader.get(`repos/${repository}/commits?sha=${headSha}&per_page=2`);
          const previousSha = previousMainCommitSha(history, headSha);
          let count = 0;
          let isCurrentDispatched = false;
          for (const sha of [headSha, previousSha]) {
            if (!sha) continue;
            const response =
              sha === headSha
                ? status
                : await reader.get(`repos/${repository}/commits/${sha}/status`);
            if (
              await canRevalidateMainCi(
                reader,
                repository,
                sha,
                headSha,
                controlRepository,
                controlSha,
                (jobId) => readJobLog(controlRepository, jobId, controlToken),
                response
              )
            ) {
              // The receiver must recheck the original signed failure before taking the lease.
              // A newer verdict (including a pending run) cannot authorize another revalidation.
              const commit = await reader.get(`repos/${repository}/commits/${sha}`);
              const parent =
                isJsonRecord(commit) && Array.isArray(commit.parents) && isJsonRecord(commit.parents[0])
                  ? getJsonString(commit.parents[0], "sha")
                  : sha;
              await dispatchCentralCi(
                controlRepository,
                ingressToken,
                repository,
                sha,
                shaPattern.test(parent) ? parent : sha,
                targetBranch,
                true
              );
              count += 1;
              if (sha === headSha) isCurrentDispatched = true;
            }
          }
          return { count, isCurrentDispatched };
        }
      : undefined
  );

  console.log(JSON.stringify(result));
  await reportScheduleHistory("intake.yml", controlRepository, apiUrl, process.env.AW_NATIVE_TOKEN ?? "");
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "### Default-branch CI reconciliation (not product acceptance)",
    `Scan execution health: ${result.failed_repositories.length ? "ERROR" : "OK"}; repository read/operation errors: ${result.failed_repositories.length}.`,
    `Dispatched: ${result.dispatched}; in flight: ${result.in_flight}; already processed: ${result.already_processed}; blocked by failed CI evidence: ${result.blocked_ci_evidence ?? 0}.`,
    "An existing verdict or a delivered request does not prove product tests ran."
  ]);
  if (result.failed_repositories.length > 0) {
    throw new CliError(
      `Main CI intake partially failed for ${result.failed_repositories.length} repositories: ${result.failed_repositories.join(", ")}.`,
      1
    );
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
