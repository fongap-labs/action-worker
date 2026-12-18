import { getJsonString, isJsonRecord, runGithubCli } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";
import { isGovernedBranch } from "./branch-publication-policy.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;

/** Shared write transport; callers must first verify branch-specific admission. */
export async function squashManagedPull(
  repository: string,
  prNumber: number,
  headSha: string,
  token: string,
  run: typeof runGithubCli = runGithubCli
): Promise<{ merged: true; sha: string }> {
  if (
    !repositoryPattern.test(repository) ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !shaPattern.test(headSha)
  ) {
    throw new CliError("Invalid immutable squash merge identity.", 64);
  }
  if (!token) throw new CliError("Scoped merge write token required.", 77);
  const result: unknown = JSON.parse(
    await run(
      [
        "api",
        "--method",
        "PUT",
        `repos/${repository}/pulls/${prNumber}/merge`,
        "-f",
        `sha=${headSha}`,
        "-f",
        "merge_method=squash",
      ],
      token
    )
  );
  const sha = getJsonString(result, "sha");
  if (!isJsonRecord(result) || result.merged !== true || !shaPattern.test(sha)) {
    throw new CliError("GitHub did not confirm the immutable-head squash merge.", 75);
  }
  return { merged: true, sha };
}

async function queueGraphql(
  query: string,
  variables: Record<string, string>,
  token: string
): Promise<unknown> {
  if (!token) throw new CliError("A token with access to the merge queue is required.", 77);
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
  const result: unknown = JSON.parse(await runGithubCli(args, token));
  if (!isJsonRecord(result) || result.errors || !isJsonRecord(result.data)) {
    throw new CliError("GitHub merge queue GraphQL request failed.", 75);
  }
  return result.data;
}

export async function readManagedQueueEntry(
  repository: string,
  nodeId: string,
  headSha: string,
  branch: string,
  token: string
): Promise<string> {
  if (
    !repositoryPattern.test(repository) ||
    !nodeId ||
    !shaPattern.test(headSha) ||
    !isGovernedBranch(repository, branch)
  ) {
    throw new CliError("Invalid queue read identity.", 65);
  }
  const data = await queueGraphql(
    `query($id: ID!) {
      node(id: $id) {
        ... on PullRequest { id headRefOid baseRefName mergeQueueEntry { id } }
      }
    }`,
    { id: nodeId },
    token
  );
  const pull = isJsonRecord(data) ? data.node : undefined;
  if (
    !isJsonRecord(pull) ||
    pull.id !== nodeId ||
    pull.headRefOid !== headSha ||
    pull.baseRefName !== branch
  ) {
    throw new CliError("Queue read no longer matches the approved PR.", 75);
  }
  if (pull.mergeQueueEntry === null) return "";
  const entry = getJsonString(pull.mergeQueueEntry, "id");
  if (!entry) throw new CliError("The queue entry response is invalid.", 75);
  return entry;
}

/** Live base-branch queue state; the central policy alone never proves the queue exists. */
export async function isPullMergeQueueEnabled(nodeId: string, token: string): Promise<boolean> {
  if (!nodeId) throw new CliError("Invalid queue read identity.", 65);
  const data = await queueGraphql(
    `query($id: ID!) {
      node(id: $id) {
        ... on PullRequest { id isMergeQueueEnabled }
      }
    }`,
    { id: nodeId },
    token
  );
  const pull = isJsonRecord(data) ? data.node : undefined;
  if (!isJsonRecord(pull) || pull.id !== nodeId || typeof pull.isMergeQueueEnabled !== "boolean") {
    throw new CliError("The merge queue state is unavailable.", 75);
  }
  return pull.isMergeQueueEnabled;
}

export async function enqueueManagedPull(
  nodeId: string,
  headSha: string,
  token: string
): Promise<string> {
  if (!nodeId || !shaPattern.test(headSha)) {
    throw new CliError("Invalid queue write identity.", 65);
  }
  const data = await queueGraphql(
    `mutation($id: ID!, $head: GitObjectID!) {
      enqueuePullRequest(input: {pullRequestId: $id, expectedHeadOid: $head}) {
        mergeQueueEntry { id }
      }
    }`,
    { id: nodeId, head: headSha },
    token
  );
  const payload = isJsonRecord(data) ? data.enqueuePullRequest : undefined;
  const entry = isJsonRecord(payload) ? getJsonString(payload.mergeQueueEntry, "id") : "";
  if (!entry) {
    throw new CliError("GitHub did not confirm that the pull request was added to the queue.", 75);
  }
  return entry;
}
