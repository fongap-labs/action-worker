import { readFileSync } from "node:fs";
import { controlRepositoryOf, type JsonReader } from "./ci-evidence.ts";
import { type PrCiScope, verifyMergeGroupRun } from "./ci-scope-receipt.ts";
import { getJsonArray, getJsonString, githubEnvironment, isJsonRecord } from "./github-api.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { enqueueManagedPull, readManagedQueueEntry } from "./managed-pr-squash.ts";
import {
  listPullQueueRefs,
  queueEvidenceVerdictAvailable,
  verifyCentralMergeGroupEvidence,
  verifyReusablePrCiForQueue,
} from "./merge-group-evidence.ts";
import { CliError, runCommand } from "./runtime-command.ts";
import { branchRoleOf } from "./branch-publication-policy.ts";

const shaPattern = /^[0-9a-f]{40}$/;

// Central queue CI needs one intake cycle plus a full run; GitHub's queue timeout is 30 minutes.
export const queueValidationAttempts = 64;
export const queueValidationDelayMs = 30_000;
export const queueWaitingDelayMs = 60_000;

/** Poll quickly while GitHub creates the first group, then back off. */
export function queuePollDelayMs(hasGroup: boolean, attempt: number, justApproved: boolean): number {
  if (justApproved) return 5_000;
  if (hasGroup) return queueValidationDelayMs;
  return [5_000, 10_000, 20_000][attempt] ?? queueWaitingDelayMs;
}

/** Starts central intake as soon as the queue ref exists; the schedule remains the fallback. */
async function wakeQueueIntake(repository: string): Promise<void> {
  const token = process.env.AW_DISPATCH_API_TOKEN ?? "";
  const controlRepository = process.env.GITHUB_REPOSITORY ?? "";
  if (!token || !controlRepository) return;
  try {
    await runCommand(
      "gh",
      ["api", "--method", "POST", `repos/${controlRepository}/dispatches`, "--input", "-"],
      {
        env: githubEnvironment(token),
        input: JSON.stringify({ event_type: "run-intake", client_payload: { repository } }),
        timeoutMs: 30_000,
        maxBuffer: 1024 * 1024,
      }
    );
  } catch {
    console.warn(
      "::warning::Central intake wake-up failed; scheduled intake still finds the queue."
    );
  }
}

type QueueTransport = {
  enqueue: () => Promise<string>;
  entry: () => Promise<string>;
  runs: () => Promise<unknown[]>;
  approve: (run: unknown) => Promise<boolean>;
  result: () => Promise<{ merged: true; sha: string } | undefined>;
  wait: (attempt: number, justApproved: boolean) => Promise<void>;
};

/** Never interpret admission to a queue as a completed merge. */
export async function completeQueuedMerge(transport: QueueTransport, attempts = 60) {
  let entry = (await transport.entry()) || (await transport.enqueue());
  if (!entry) throw new CliError("Merge queue did not return an entry.", 75);
  // GitHub rebuilds a group when the base advances or the queue is reordered. A verdict for the
  // previous group never carries over: the rebuilt entry must be verified again.
  let approvedEntry = "";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await transport.result();
    if (result) {
      if (approvedEntry !== entry) throw new CliError("Queue merged before central approval.", 75);
      return result;
    }
    const current = await transport.entry();
    if (!current) throw new CliError("Merge queue entry was removed.", 75);
    entry = current;
    let justApproved = false;
    if (approvedEntry !== entry) {
      for (const run of await transport.runs()) {
        if (await transport.approve(run)) {
          approvedEntry = entry;
          justApproved = true;
          break;
        }
      }
    }
    if (attempt + 1 < attempts) await transport.wait(attempt, justApproved);
  }
  throw new CliError("Merge queue did not complete within the bounded validation window.", 75);
}

/**
 * Bounded wake-up after enqueue: wait briefly for GitHub to materialize the
 * queue ref, then ask central intake to start merge-group verification. The
 * Runner is never held for the whole queue validation window.
 */
export async function wakeQueueIntakeAfterEnqueue(
  readGroups: () => Promise<unknown[]>,
  wake: () => Promise<void>,
  wait: (milliseconds: number) => Promise<void> = sleep,
  attempts = 5,
  delayMs = 3_000
): Promise<boolean> {
  if (
    !Number.isSafeInteger(attempts) ||
    attempts < 1 ||
    attempts > 20 ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < 0
  ) {
    throw new CliError("Queue intake wake-up bounds are invalid.", 64);
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if ((await readGroups()).length > 0) {
      await wake();
      return true;
    }
    if (attempt + 1 < attempts) await wait(delayMs);
  }
  return false;
}

/**
 * Enqueue an already approved PR snapshot and return immediately. Central CI
 * publishes the merge-group gate from its event-driven run; this job no longer
 * waits for the queue to finish.
 */
export async function enqueueVerifiedQueue(
  reader: JsonReader,
  scope: PrCiScope,
  writeToken: string,
  requireCurrent: () => Promise<PrCiScope>
): Promise<string> {
  const branch = scope.targetBranch;
  if (!branchRoleOf(branch)) {
    throw new CliError("Only managed branch roles are enrolled for queue execution.", 75);
  }
  const pull = await reader.get(`repos/${scope.repository}/pulls/${scope.prNumber}`);
  const nodeId = isJsonRecord(pull) ? getJsonString(pull, "node_id") : "";
  if (!nodeId) throw new CliError("Queue PR identity is unavailable.", 75);
  await requireCurrent();
  const existing = await readManagedQueueEntry(nodeId, scope.headSha, branch, writeToken);
  if (existing) return existing;
  const entry = await enqueueManagedPull(nodeId, scope.headSha, writeToken);
  if (!entry) throw new CliError("GitHub did not confirm the queue entry.", 75);
  try {
    await wakeQueueIntakeAfterEnqueue(
      async () => listPullQueueRefs(reader, scope),
      async () => {
        await wakeQueueIntake(scope.repository);
      }
    );
  } catch {
    console.warn("::warning::Queue intake wake-up failed; scheduled intake still finds the queue.");
  }
  return entry;
}

/** Queue transport is shared by every managed role and explicitly authorized transfer PRs.
 * Callers must independently revalidate their branch-specific admission before publication. */
export async function executeVerifiedQueue(
  reader: JsonReader,
  scope: PrCiScope,
  writeToken: string,
  requireCurrent: () => Promise<PrCiScope>,
  publish: (sha: string) => Promise<void>
) {
  const branch = scope.targetBranch;
  if (!branchRoleOf(branch)) {
    throw new CliError("Only managed branch roles are enrolled for queue execution.", 75);
  }
  const prefix = `repos/${scope.repository}`;
  const pullPath = `${prefix}/pulls/${scope.prNumber}`;
  const approvedBridge = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");
  const pull = await reader.get(pullPath);
  const publicRepository =
    isJsonRecord(pull) && isJsonRecord(pull.base) && isJsonRecord(pull.base.repo) &&
    pull.base.repo.private === false;
  const nodeId = getJsonString(pull, "node_id");
  if (!nodeId) throw new CliError("Queue PR identity is unavailable.", 75);
  await requireCurrent();
  let queueEntry = "";
  let isIntakeWoken = false;
  let hasQueuedGroup = false;
  const centralEvidence = Symbol("central queue CI evidence");
  const entry = async () => {
    const current = await readManagedQueueEntry(nodeId, scope.headSha, branch, writeToken);
    if (current) queueEntry = current;
    return current;
  };
  return completeQueuedMerge(
    {
      entry,
      enqueue: async () => {
        queueEntry = await enqueueManagedPull(nodeId, scope.headSha, writeToken);
        return queueEntry;
      },
      runs: async () => {
        // Queued PRs behind the active entry have no queue ref yet; checking bridge runs or
        // requiring full current-scope reads every cycle would burn the shared API quota.
        const groups = await listPullQueueRefs(reader, scope);
        hasQueuedGroup = groups.length > 0;
        if (!hasQueuedGroup) return [];
        if (!isIntakeWoken) {
          isIntakeWoken = true;
          await wakeQueueIntake(scope.repository);
        }
        const groupHeads = new Set(groups.map((group) => group.headRef.replace(/^refs\/heads\//, "")));
        const bridgeRuns = getJsonArray(
          await reader.get(
            `${prefix}/actions/workflows/notify-action-worker.yml/runs?event=merge_group&status=success&per_page=20`
          ),
          "workflow_runs"
        ).filter((run) => isJsonRecord(run) && groupHeads.has(getJsonString(run, "head_branch")));
        return [...bridgeRuns, centralEvidence];
      },
      approve: async (run) => {
        if (run === centralEvidence && !(await queueEvidenceVerdictAvailable(reader, scope))) {
          const current = await requireCurrent();
          const reusable = await verifyReusablePrCiForQueue(
            reader,
            current,
            controlRepositoryOf()
          );
          if (!reusable) return false;
          if (!(await entry())) throw new CliError("The queue entry could not be verified.", 75);
          const latest = await requireCurrent();
          const verified = await verifyReusablePrCiForQueue(
            reader,
            latest,
            controlRepositoryOf()
          );
          if (
            !verified ||
            verified.headRef !== reusable.headRef ||
            verified.headSha !== reusable.headSha
          ) {
            return false;
          }
          await publish(verified.headSha);
          return true;
        }
        const current = await requireCurrent();
        const verify = () =>
          run === centralEvidence
            ? verifyCentralMergeGroupEvidence(
                reader,
                current,
                controlRepositoryOf(),
                requireCurrent
              )
            : verifyMergeGroupRun(reader, current, run, approvedBridge, requireCurrent);
        const group = await verify();
        if (!group) return false;
        if (!(await entry())) throw new CliError("The queue entry could not be verified.", 75);
        if (!(await verify())) return false;
        await publish(group.headSha);
        return true;
      },
      result: async () => {
        const current = await reader.get(pullPath);
        const sha = getJsonString(current, "merge_commit_sha");
        if (isJsonRecord(current) && current.merged === true && shaPattern.test(sha)) {
          return { merged: true, sha };
        }
        if (
          getJsonString(current, "state") !== "open" ||
          !isJsonRecord(current) ||
          getJsonString(current.head, "sha") !== scope.headSha ||
          getJsonString(current.base, "ref") !== branch
        ) {
          throw new CliError("Queue PR changed or closed without a merge.", 75);
        }
        return undefined;
      },
      wait: (attempt, justApproved) =>
        sleep(publicRepository
          ? queuePollDelayMs(hasQueuedGroup, attempt, justApproved)
          : hasQueuedGroup ? queueValidationDelayMs : queueWaitingDelayMs),
    },
    publicRepository ? queueValidationAttempts : 60
  );
}
