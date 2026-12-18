import { trustedControlRunId } from "./ci-evidence.ts";
import { parseManagedQueueHead, readCurrentPrCiScope } from "./ci-scope-receipt.ts";
import { isGovernedBranch } from "./branch-publication-policy.ts";
import {
  getGithubJsonIfExists,
  getJsonString,
  githubEnvironment,
  isJsonRecord,
} from "./github-api.ts";
import { gateContextsForBranch, loadGateContract } from "./governance-gate-contract.ts";
import { verifyReusablePrCiForQueue } from "./merge-group-evidence.ts";
import { repositoriesForCapability } from "./repository-policy.ts";
import { CliError, runCommand } from "./runtime-command.ts";
import { hasValidStatusAttestation } from "./status-attestation.ts";

type Reader = { get(path: string): Promise<unknown> };

export type MergeQueueEntry = Readonly<{
  repository: string;
  targetBranch: string;
  prNumber: number;
  headRef: string;
  headSha: string;
  baseSha: string;
}>;

export type MergeQueueDispatch = (entry: MergeQueueEntry) => Promise<void>;
export type MergeQueueReserve = (
  repository: string,
  headSha: string,
  context: string,
  description: string
) => Promise<void>;

export type MergeQueueResult = {
  repositories: number;
  queued_commits: number;
  dispatched: number;
  in_flight: number;
  already_processed: number;
  skipped_private: number;
  errors: number;
};

/** Intake's reservation must outlive the gap until Central CI attaches its own lease. */
export const MERGE_QUEUE_LEASE_MS = 600_000;

const shaPattern = /^[0-9a-f]{40}$/;
const activeRunStates = new Set(["queued", "in_progress", "pending", "waiting", "requested"]);

type ControlStatus = { state: string; runId: number; updatedAt: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function mergeQueueRequestId(entry: MergeQueueEntry): string {
  const safeRepository = entry.repository.replace(/[^A-Za-z0-9_.-]/g, "-");
  return `intake-queue-${safeRepository}-${entry.prNumber}-${entry.headSha.slice(0, 12)}`;
}

/** The payload only wakes Central CI; it re-reads the queue ref and its parent before testing. */
export function mergeQueueDispatchPayload(entry: MergeQueueEntry): Record<string, string> {
  return {
    schema_version: "1",
    request_id: mergeQueueRequestId(entry),
    repository: entry.repository,
    target_branch: entry.targetBranch,
    head_ref: entry.headRef,
    head_sha: entry.headSha,
    merge_group_base_sha: entry.baseSha,
  };
}

async function listQueueEntries(reader: Reader, repository: string): Promise<MergeQueueEntry[]> {
  const prefix = `repos/${repository}`;
  const refs = await getGithubJsonIfExists(
    `${prefix}/git/matching-refs/heads/gh-readonly-queue`,
    (path) => reader.get(path)
  );
  if (refs === undefined) return [];
  if (!Array.isArray(refs)) {
    throw new CliError("GitHub matching refs response is invalid.", 65);
  }
  const entries: MergeQueueEntry[] = [];
  const bases = new Map<string, string>();
  for (const item of refs) {
    if (!isJsonRecord(item)) continue;
    const headRef = getJsonString(item, "ref");
    const queueHead = parseManagedQueueHead(headRef);
    const targetBranch = queueHead?.target_branch;
    const headSha = getJsonString(item.object, "sha");
    const prNumber = queueHead?.pr_number ?? 0;
    if (
      !targetBranch ||
      !isGovernedBranch(repository, targetBranch) ||
      getJsonString(item.object, "type") !== "commit" ||
      !shaPattern.test(headSha) ||
      !Number.isSafeInteger(prNumber)
    ) {
      continue;
    }
    const commit = await getGithubJsonIfExists(`${prefix}/git/commits/${headSha}`, (path) =>
      reader.get(path)
    );
    if (
      !isJsonRecord(commit) ||
      commit.sha !== headSha ||
      !Array.isArray(commit.parents) ||
      ![1, 2].includes(commit.parents.length)
    ) {
      continue;
    }
    let baseSha = bases.get(targetBranch);
    if (!baseSha) {
      const branch = await getGithubJsonIfExists(
        `${prefix}/branches/${encodeURIComponent(targetBranch)}`, (path) => reader.get(path)
      );
      if (!isJsonRecord(branch) || branch.name !== targetBranch) continue;
      baseSha = getJsonString(branch.commit, "sha");
      if (!shaPattern.test(baseSha)) continue;
      bases.set(targetBranch, baseSha);
    }
    if (baseSha === headSha) continue;
    entries.push({ repository, targetBranch, prNumber, headRef, headSha, baseSha });
  }
  return entries;
}

function controlStatuses(
  value: unknown,
  controlRepository: string,
  repository: string,
  sha: string
): Map<string, ControlStatus> {
  if (!isJsonRecord(value) || !Array.isArray(value.statuses)) {
    throw new CliError("GitHub commit status response is invalid.", 65);
  }
  const statuses = new Map<string, ControlStatus>();
  for (const item of value.statuses) {
    if (!isJsonRecord(item)) continue;
    const context = getJsonString(item, "context");
    const state = getJsonString(item, "state");
    const runId = trustedControlRunId(getJsonString(item, "target_url"), controlRepository);
    if (!context || !state || !runId || statuses.has(context)) continue;
    if (!hasValidStatusAttestation(item, { repository, sha, context })) continue;
    statuses.set(context, { state, runId, updatedAt: getJsonString(item, "updated_at") });
  }
  return statuses;
}

async function queueReusesVerifiedPrCi(
  reader: Reader,
  entry: MergeQueueEntry,
  controlRepository: string
): Promise<boolean> {
  const pull = await getGithubJsonIfExists(
    `repos/${entry.repository}/pulls/${entry.prNumber}`,
    (path) => reader.get(path)
  );
  if (
    !isJsonRecord(pull) ||
    pull.state !== "open" ||
    !isJsonRecord(pull.base) ||
    !isJsonRecord(pull.head) ||
    getJsonString(pull.base, "ref") !== entry.targetBranch
  ) {
    return false;
  }
  const headSha = getJsonString(pull.head, "sha");
  if (!shaPattern.test(headSha)) return false;
  let scope: Awaited<ReturnType<typeof readCurrentPrCiScope>>;
  try {
    scope = await readCurrentPrCiScope(
      reader,
      entry.repository,
      entry.prNumber,
      headSha,
      entry.targetBranch
    );
  } catch (error) {
    if (error instanceof CliError && error.exitCode === 75) return false;
    throw error;
  }
  if (!scope) return false;
  return Boolean(await verifyReusablePrCiForQueue(reader, scope, controlRepository));
}

async function queueAction(
  reader: Reader,
  entry: MergeQueueEntry,
  controlRepository: string,
  nowMs: number
): Promise<"dispatch" | "in-flight" | "processed"> {
  const contexts = gateContextsForBranch(
    loadGateContract(),
    entry.repository,
    entry.targetBranch
  );
  const statuses = controlStatuses(
    await reader.get(`repos/${entry.repository}/commits/${entry.headSha}/status`),
    controlRepository,
    entry.repository,
    entry.headSha
  );
  const gate = statuses.get(contexts.merge_validation);
  // A queue commit is immutable: once its merge gate has a verdict, GitHub acts on it.
  if (gate && gate.state !== "pending") return "processed";
  // Successful queue CI is already the verdict; the queue executor publishes the merge gate.
  // Dispatching again here would overwrite the success with a pending reservation and repeat CI.
  if (statuses.get(contexts.ci_evidence)?.state === "success") return "in-flight";
  const pending = [gate, statuses.get(contexts.ci_evidence)].filter(
    (item): item is ControlStatus => item?.state === "pending"
  );
  for (const fact of pending) {
    const run = await getGithubJsonIfExists(
      `repos/${controlRepository}/actions/runs/${fact.runId}`,
      (path) => reader.get(path)
    );
    if (isJsonRecord(run) && activeRunStates.has(getJsonString(run, "status"))) {
      return "in-flight";
    }
    const updatedAtMs = Date.parse(fact.updatedAt);
    if (
      Number.isFinite(updatedAtMs) &&
      nowMs >= updatedAtMs &&
      nowMs - updatedAtMs < MERGE_QUEUE_LEASE_MS
    ) {
      return "in-flight";
    }
  }
  // The queue candidate has the same Git tree as the verified PR snapshot; the executor publishes
  // the merge gate directly instead of repeating the full platform CI run.
  if (
    !statuses.get(contexts.ci_evidence) &&
    (await queueReusesVerifiedPrCi(reader, entry, controlRepository))
  ) {
    return "in-flight";
  }
  return "dispatch";
}

/**
 * Finds queued combined commits from their refs, so a downstream merge_group event that never
 * starts cannot strand a queue entry without its central verdict.
 */
export async function scanMergeQueues(
  policyValue: unknown,
  reader: Reader,
  dispatch: MergeQueueDispatch,
  controlRepository: string,
  reserve?: MergeQueueReserve,
  onlyRepository = "",
  nowMs = Date.now()
): Promise<MergeQueueResult> {
  // The control plane validates its own queue natively; downstream queues are found here.
  const repositories = repositoriesForCapability(policyValue, "pr").filter(
    (repository) =>
      repository !== controlRepository && (!onlyRepository || repository === onlyRepository)
  );
  const result: MergeQueueResult = {
    repositories: repositories.length,
    queued_commits: 0,
    dispatched: 0,
    in_flight: 0,
    already_processed: 0,
    skipped_private: 0,
    errors: 0,
  };
  for (const repository of repositories) {
    try {
      const facts = await reader.get(`repos/${repository}`);
      // Queue CI is public-only until private queue commits have source-owned evidence.
      if (!isJsonRecord(facts) || facts.private !== false) {
        result.skipped_private += 1;
        continue;
      }
      for (const entry of await listQueueEntries(reader, repository)) {
        result.queued_commits += 1;
        const action = await queueAction(reader, entry, controlRepository, nowMs);
        if (action === "processed") {
          result.already_processed += 1;
          continue;
        }
        if (action === "in-flight") {
          result.in_flight += 1;
          continue;
        }
        const context = gateContextsForBranch(
          loadGateContract(),
          repository,
          entry.targetBranch
        ).ci_evidence;
        if (reserve) {
          await reserve(
            repository,
            entry.headSha,
            context,
            "Merge queue CI queued by central intake"
          );
        }
        await dispatch(entry);
        result.dispatched += 1;
        console.log(
          `Merge queue CI dispatched: ${repository}#${entry.prNumber} ${entry.targetBranch}`
        );
      }
    } catch (error) {
      result.errors += 1;
      console.warn(
        `::warning::Merge queue scan unavailable for ${repository}: ${errorMessage(error)}`
      );
    }
  }
  return result;
}

export async function postMergeQueueDispatch(
  controlRepository: string,
  token: string,
  entry: MergeQueueEntry
): Promise<void> {
  await runCommand(
    "gh",
    ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
    {
      env: githubEnvironment(token),
      input: JSON.stringify({
        event_type: "run-central-ci-merge-group",
        client_payload: mergeQueueDispatchPayload(entry),
      }),
      timeoutMs: 30_000,
      maxBuffer: 1024 * 1024,
    }
  );
}
