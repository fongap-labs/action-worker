import type { JsonReader } from "./ci-evidence.ts";
import type { PrCiScope } from "./ci-scope-receipt.ts";
import { getJsonString, githubEnvironment, isJsonRecord } from "./github-api.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { enqueueManagedPull, readManagedQueueEntry } from "./managed-pr-squash.ts";
import { listPullQueueRefs } from "./merge-group-evidence.ts";
import { CliError, runCommand } from "./runtime-command.ts";
import { isGovernedBranch } from "./branch-publication-policy.ts";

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
  requireCurrent: () => Promise<PrCiScope>,
  beforePrivilege: () => Promise<void> = async () => undefined
): Promise<string> {
  const branch = scope.targetBranch;
  if (!isGovernedBranch(scope.repository, branch)) {
    throw new CliError("Only governed branches are enrolled for queue execution.", 75);
  }
  const pull = await reader.get(`repos/${scope.repository}/pulls/${scope.prNumber}`);
  const nodeId = isJsonRecord(pull) ? getJsonString(pull, "node_id") : "";
  if (!nodeId) throw new CliError("Queue PR identity is unavailable.", 75);
  await requireCurrent();
  const existing = await readManagedQueueEntry(
    scope.repository,
    nodeId,
    scope.headSha,
    branch,
    writeToken
  );
  if (existing) return existing;
  await beforePrivilege();
  const entry = await enqueueManagedPull(nodeId, scope.headSha, writeToken);
  if (!entry) throw new CliError("GitHub did not confirm the queue entry.", 75);
  try {
    await wakeQueueIntakeAfterEnqueue(
      async () => listPullQueueRefs(reader, scope),
      async () => {
        await beforePrivilege();
        await wakeQueueIntake(scope.repository);
      }
    );
  } catch {
    console.warn("::warning::Queue intake wake-up failed; scheduled intake still finds the queue.");
  }
  return entry;
}

