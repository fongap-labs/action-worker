import { readFileSync } from "node:fs";
import { getJsonString, isJsonRecord, runGithubCli } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";
import { isGovernedBranch } from "./branch-publication-policy.ts";
import { parseOperationControlPolicy } from "./global-operation-control.ts";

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

// Native acceptance lives at GitHub, not in the central run. This explicit
// snapshot binds any later drain request to a single public governed PR.
export type NativeMergeScope = Readonly<{
  repository: string;
  prNumber: number;
  nodeId: string;
  headSha: string;
  baseSha: string;
  targetBranch: string;
}>;

export type NativeMergeSnapshot = Readonly<{
  queueEntryId: string | null;
  autoMergeEnabledAt: string | null;
  stackAutoMerge: boolean;
}>;

type DrainOperation = "inspect" | "disable-auto-merge" | "dequeue" | "verify";
export type NativeDrainPermit = Readonly<{
  mode: "draining";
  generation: number;
  decisionRef: string;
  scope: NativeMergeScope;
  operation: DrainOperation;
  snapshot: NativeMergeSnapshot;
}>;
export type NativeDrainAuthorization = (
  scope: NativeMergeScope,
  operation: DrainOperation,
  snapshot: NativeMergeSnapshot
) => Promise<NativeDrainPermit>;
export type NativeMergeTransport = (
  query: string,
  variables: Record<string, string>
) => Promise<unknown>;

function requireDrainScope(scope: NativeMergeScope): void {
  if (
    !repositoryPattern.test(scope.repository) ||
    !Number.isSafeInteger(scope.prNumber) || scope.prNumber < 1 ||
    typeof scope.nodeId !== "string" || !scope.nodeId ||
    !shaPattern.test(scope.headSha) || !shaPattern.test(scope.baseSha) ||
    !isGovernedBranch(scope.repository, scope.targetBranch)
  ) {
    throw new CliError("Invalid immutable native drain scope.", 65);
  }
}

function parseDrainSnapshot(scope: NativeMergeScope, data: unknown): NativeMergeSnapshot {
  const repository = isJsonRecord(data) ? data.repository : undefined;
  const pull = isJsonRecord(repository) ? repository.pullRequest : undefined;
  if (!isJsonRecord(repository) || repository.nameWithOwner !== scope.repository ||
      repository.visibility !== "PUBLIC" || repository.isArchived !== false ||
      !isJsonRecord(pull) || pull.id !== scope.nodeId || pull.number !== scope.prNumber ||
      pull.headRefOid !== scope.headSha || pull.baseRefOid !== scope.baseSha ||
      pull.baseRefName !== scope.targetBranch ||
      !isJsonRecord(pull.repository) || pull.repository.nameWithOwner !== scope.repository ||
      pull.repository.visibility !== "PUBLIC" || pull.repository.isArchived !== false) {
    throw new CliError("Native drain identity or public repository scope changed or unavailable.", 75);
  }
  if (pull.state !== "OPEN" || pull.merged !== false) {
    throw new CliError("Native drain PR is no longer open and unmerged; outcome requires review.", 75);
  }
  const queueEntryId = pull.mergeQueueEntry === null ? null :
    getJsonString(pull.mergeQueueEntry, "id");
  const auto = pull.autoMergeRequest;
  const autoMergeEnabledAt = auto === null ? null : getJsonString(auto, "enabledAt");
  if (
    (queueEntryId !== null && !queueEntryId) ||
    (autoMergeEnabledAt !== null && (
      !autoMergeEnabledAt || !Number.isFinite(Date.parse(autoMergeEnabledAt)) ||
      !isJsonRecord(auto) || !isJsonRecord(auto.pullRequest) || auto.pullRequest.id !== scope.nodeId
    )) ||
    !(pull.stackAutoMerge === null || isJsonRecord(pull.stackAutoMerge))
  ) {
    throw new CliError("Native drain queue or auto-merge evidence is incomplete.", 75);
  }
  return Object.freeze({ queueEntryId, autoMergeEnabledAt, stackAutoMerge: pull.stackAutoMerge !== null });
}

async function inspectNativeMerge(scope: NativeMergeScope, transport: NativeMergeTransport): Promise<NativeMergeSnapshot> {
  requireDrainScope(scope);
  const [owner, name] = scope.repository.split("/") as [string, string];
  const variables = { owner, name };
  // Verify public, active target metadata before asking for a PR. Query by the
  // exact repository + validated numeric PR number; never resolve an arbitrary
  // untrusted node ID that could reference another repository.
  const metadata = await transport(
    `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { nameWithOwner visibility isArchived }
    }`, variables
  );
  const repo = isJsonRecord(metadata) ? metadata.repository : undefined;
  if (!isJsonRecord(repo) || repo.nameWithOwner !== scope.repository ||
      repo.visibility !== "PUBLIC" || repo.isArchived !== false) {
    throw new CliError("Native drain public repository scope unavailable.", 75);
  }
  return parseDrainSnapshot(scope, await transport(
    `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        nameWithOwner visibility isArchived
        pullRequest(number: ${scope.prNumber}) {
          id number headRefOid baseRefOid baseRefName state merged
          repository { nameWithOwner visibility isArchived }
          mergeQueueEntry { id }
          autoMergeRequest(includeStack: false) { enabledAt pullRequest { id } }
          stackAutoMerge: autoMergeRequest(includeStack: true) { pullRequest { id } }
        }
      }
    }`, variables
  ));
}

/** Independent read-only observation; no write credentials or operation-control changes required. */
export async function readManagedNativeMerge(scope: NativeMergeScope, readToken: string): Promise<NativeMergeSnapshot> {
  const immutable = Object.freeze({ ...scope });
  return await inspectNativeMerge(immutable, (query, variables) => queueGraphql(query, variables, readToken));
}

function matchesNativeSnapshot(a: NativeMergeSnapshot, b: NativeMergeSnapshot): boolean {
  return a.queueEntryId === b.queueEntryId && a.autoMergeEnabledAt === b.autoMergeEnabledAt &&
    a.stackAutoMerge === b.stackAutoMerge;
}

/**
 * Transport core. Both transport and live authorization must be injected;
 * it has no default write transport. Every new acceptance must be reviewed.
 * GitHub's two drain mutations lack an expectedHeadOid precondition:
 * even an immediately preceding read cannot make the mutation atomic.
 * Any ambiguous response, changed scope or concurrent rearm fails closed.
 */
export async function executeNativeMergeDrain(
  input: NativeMergeScope,
  expected: NativeMergeSnapshot,
  authorize: NativeDrainAuthorization,
  transport: NativeMergeTransport
): Promise<NativeMergeSnapshot> {
  const scope = Object.freeze({ ...input });
  requireDrainScope(scope);
  if (typeof authorize !== "function" || typeof transport !== "function") {
    throw new CliError("Native drain requires explicit live authorization and transport.", 77);
  }
  // The operator's reviewed snapshot is fixed even if a caller mutates its input later.
  const reviewed = Object.freeze({ ...expected });
  let current = await inspectNativeMerge(scope, transport);
  if (!matchesNativeSnapshot(current, reviewed) || current.stackAutoMerge) {
    throw new CliError("Native drain snapshot changed or stack auto-merge exceeds approved scope.", 75);
  }
  let firstPermit: NativeDrainPermit | undefined;
  async function requireAuthorization(operation: DrainOperation, snapshot: NativeMergeSnapshot): Promise<void> {
    const permit = await authorize(scope, operation, snapshot);
    if (!permit || permit.mode !== "draining" ||
        !Number.isSafeInteger(permit.generation) || permit.generation < 1 ||
        typeof permit.decisionRef !== "string" || !/^[A-Za-z0-9._:/-]{1,160}$/.test(permit.decisionRef) ||
        !permit.scope || permit.scope.repository !== scope.repository || permit.scope.prNumber !== scope.prNumber ||
        permit.scope.nodeId !== scope.nodeId || permit.scope.headSha !== scope.headSha ||
        permit.scope.baseSha !== scope.baseSha || permit.scope.targetBranch !== scope.targetBranch ||
        permit.operation !== operation || !permit.snapshot || !matchesNativeSnapshot(permit.snapshot, snapshot) ||
        (firstPermit && (permit.generation !== firstPermit.generation || permit.decisionRef !== firstPermit.decisionRef))) {
      throw new CliError("Native drain authorization missing, changed or outside exact approved scope.", 75);
    }
    firstPermit ??= Object.freeze({ ...permit });
  }
  await requireAuthorization("inspect", current);
  async function recheck(operation: DrainOperation, prior: NativeMergeSnapshot): Promise<NativeMergeSnapshot> {
    // The callback is required to check live draining generation and exact approved scope.
    await requireAuthorization(operation, prior);
    const observed = await inspectNativeMerge(scope, transport);
    if (!matchesNativeSnapshot(observed, prior) || observed.stackAutoMerge) {
      throw new CliError("Native merge acceptance changed during drain; re-review required.", 75);
    }
    await requireAuthorization(operation, observed);
    return observed;
  }
  async function mutateAndObserve(query: string): Promise<{ response: unknown; after: NativeMergeSnapshot }> {
    let response: unknown;
    let unconfirmed = false;
    try {
      response = await transport(query, { id: scope.nodeId });
    } catch {
      // A transport failure may happen after GitHub accepted a mutation.
      // Always independently observe the actual PR, but never retry or
      // represent an uncertain transport as success.
      unconfirmed = true;
    }
    const after = await inspectNativeMerge(scope, transport);
    if (unconfirmed) {
      throw new CliError("Native drain mutation transport unconfirmed; re-review observed outcome.", 75);
    }
    return { response, after };
  }
  if (current.autoMergeEnabledAt !== null) {
    current = await recheck("disable-auto-merge", current);
    const { response, after } = await mutateAndObserve(
      `mutation($id: ID!) {
        disablePullRequestAutoMerge(input: {pullRequestId: $id, includeStack: false}) {
          pullRequest { id }
        }
      }`
    );
    const payload = isJsonRecord(response) ? response.disablePullRequestAutoMerge : undefined;
    if (!isJsonRecord(payload) || getJsonString(payload.pullRequest, "id") !== scope.nodeId) {
      throw new CliError("Native auto-merge disable receipt unconfirmed; re-read and review.", 75);
    }
    // GitHub may have removed the queue entry when it disabled auto-merge.
    if (after.autoMergeEnabledAt !== null || after.stackAutoMerge ||
        (after.queueEntryId !== null && after.queueEntryId !== current.queueEntryId)) {
      throw new CliError("Native auto-merge remained or acceptance changed; re-review required.", 75);
    }
    current = after;
  }
  if (current.queueEntryId !== null) {
    current = await recheck("dequeue", current);
    const { response, after } = await mutateAndObserve(
      `mutation($id: ID!) {
        dequeuePullRequest(input: {id: $id}) { mergeQueueEntry { id } }
      }`
    );
    const payload = isJsonRecord(response) ? response.dequeuePullRequest : undefined;
    if (!isJsonRecord(payload) || getJsonString(payload.mergeQueueEntry, "id") !== current.queueEntryId) {
      throw new CliError("Native dequeue receipt unconfirmed; re-read and review.", 75);
    }
    if (after.queueEntryId !== null || after.autoMergeEnabledAt !== null || after.stackAutoMerge) {
      throw new CliError("Native queue remained or acceptance changed; re-review required.", 75);
    }
    current = after;
  }
  const final = await recheck("verify", current);
  if (final.queueEntryId !== null || final.autoMergeEnabledAt !== null || final.stackAutoMerge) {
    throw new CliError("Native drain not verified; re-review required.", 75);
  }
  return final;
}

/**
 * Explicitly invoked production adapter, not wired to a workflow. It cannot
 * write while the committed central policy is staged. The caller must supply
 * a separate scoped write token and live authorized draining callback.
 * A successful return proves this one PR's observed state, never global drain.
 */
export async function drainManagedNativeMerge(
  scope: NativeMergeScope,
  expected: NativeMergeSnapshot,
  scopedWriteToken: string,
  authorize: NativeDrainAuthorization
): Promise<NativeMergeSnapshot> {
  if (!scopedWriteToken || typeof authorize !== "function") {
    throw new CliError("Native drain requires scoped write token and explicit live authorization.", 77);
  }
  const requireEnforced = () => {
    let policy: ReturnType<typeof parseOperationControlPolicy>;
    try {
      policy = parseOperationControlPolicy(JSON.parse(
        readFileSync(new URL("../policies/global-operation-control.json", import.meta.url), "utf8")
      ));
    } catch {
      throw new CliError("Native drain policy unavailable; refusing remote mutation.", 77);
    }
    if (policy.enforcement !== "enforced") {
      throw new CliError("Native drain is unavailable while operation control is staged.", 77);
    }
  };
  requireEnforced();
  return await executeNativeMergeDrain(
    scope, expected, async (identity, operation, snapshot) => {
      requireEnforced();
      return await authorize(identity, operation, snapshot);
    },
    (query, variables) => queueGraphql(query, variables, scopedWriteToken)
  );
}
