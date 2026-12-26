import {
  GithubHttpError,
  type GithubReader,
  getJsonString,
  type JsonRecord,
  isJsonRecord,
} from "./github-api.ts";
import { loadGateContract } from "./governance-gate-contract.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const missingResource = Symbol("prefetched-missing-resource");
const supportedStates = new Set(["pending", "success", "failure", "error"]);

/** Any context the gate contract declares for any governed branch. */
function isGateStatusContext(context: string): boolean {
  return Object.values(loadGateContract().branch_status_contexts).some((branches) =>
    Object.values(branches).some((contexts) => Object.values(contexts).includes(context))
  );
}
const restMergeableState: Record<string, string> = {
  BEHIND: "behind",
  BLOCKED: "blocked",
  CLEAN: "clean",
  DIRTY: "dirty",
  DRAFT: "draft",
  HAS_HOOKS: "has_hooks",
  UNKNOWN: "unknown",
  UNSTABLE: "unstable",
};

type GraphqlCapableReader = GithubReader & {
  graphql?<T = unknown>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<T>;
};

export type RepositorySnapshot = {
  repository: string;
  nameWithOwner: string;
  isPrivate: boolean;
  isArchived: boolean;
  defaultBranch: string;
  headSha: string;
  statuses: JsonRecord[];
};

type GraphqlStatusContext = {
  __typename?: string;
  context?: string;
  description?: string;
  state?: string;
  targetUrl?: string;
  createdAt?: string;
};

type GraphqlIssue = {
  __typename?: string;
  number?: number;
  title?: string;
  authorAssociation?: string;
  author?: { __typename?: string; login?: string } | null;
  comments?: {
    totalCount?: number;
    nodes?: Array<{ body?: string; authorAssociation?: string }>;
  };
};

type GraphqlRepository = {
  nameWithOwner?: string;
  isPrivate?: boolean;
  isArchived?: boolean;
  defaultBranchRef?: {
    name?: string;
    target?: {
      oid?: string;
      parents?: { nodes?: Array<{ oid?: string } | null> | null } | null;
      statusCheckRollup?: {
        contexts?: { nodes?: GraphqlStatusContext[] };
      };
    };
  } | null;
  incidents?: { totalCount?: number; nodes?: GraphqlIssue[] } | null;
};

function restStatus(item: GraphqlStatusContext): JsonRecord | undefined {
  if (item.__typename !== "StatusContext") return undefined;
  const context = typeof item.context === "string" ? item.context : "";
  const state = typeof item.state === "string" ? item.state.toLowerCase() : "";
  const description = typeof item.description === "string" ? item.description : "";
  const targetUrl = typeof item.targetUrl === "string" ? item.targetUrl : "";
  const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
  if (!context || !supportedStates.has(state) || !createdAt) return undefined;
  return {
    context,
    state,
    description,
    target_url: targetUrl,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function combinedState(statuses: readonly JsonRecord[]): string {
  if (statuses.some((item) => ["failure", "error"].includes(getJsonString(item, "state")))) {
    return "failure";
  }
  if (statuses.some((item) => getJsonString(item, "state") === "pending")) return "pending";
  return statuses.length > 0 ? "success" : "pending";
}

function snapshotsQuery(names: readonly string[]): string {
  const declarations = names.map((_, index) => `$n${index}: String!`).join(", ");
  const fields = names
    .map(
      (_, index) => `
    r${index}: repository(owner: $o, name: $n${index}) {
      nameWithOwner
      isPrivate
      isArchived
      defaultBranchRef {
        name
        target {
          oid
          ... on Commit {
            parents(first: 1) {
              nodes {
                oid
              }
            }
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on StatusContext {
                    context
                    description
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
      incidents: issues(states: OPEN, first: 100) {
        totalCount
        nodes {
          __typename
          number
          title
          authorAssociation
          author { __typename login }
          comments(first: 100) {
            totalCount
            nodes { body authorAssociation }
          }
        }
      }
    }`
    )
    .join("\n");
  return `query($o: String!, ${declarations}) {${fields}\n}`;
}

/**
 * One GraphQL request resolves repository visibility, default branch, current
 * head SHA and signed status contexts for a bounded batch of repositories.
 * The returned reader serves only those exact prefetched REST paths, so all
 * existing callers retain their validation logic and fall back to REST for
 * every path not included in the snapshot.
 */
export async function prefetchRepositorySnapshots(
  reader: GithubReader,
  repositories: readonly string[]
): Promise<{
  reader: GithubReader;
  snapshots: Map<string, RepositorySnapshot>;
}> {
  const snapshots = new Map<string, RepositorySnapshot>();
  const overrides = new Map<string, unknown>();
  const graphqlReader = reader as GraphqlCapableReader;
  if (typeof graphqlReader.graphql !== "function") {
    return { reader, snapshots };
  }
  const valid = repositories.filter((repository) => repositoryPattern.test(repository));
  const batchSize = 20;
  for (let offset = 0; offset < valid.length; offset += batchSize) {
    const batch = valid.slice(offset, offset + batchSize);
    const variables: Record<string, unknown> = { o: batch[0]!.split("/")[0]! };
    batch.forEach((repository, index) => {
      variables[`n${index}`] = repository.split("/")[1]!;
    });
    const data = await graphqlReader.graphql<Record<string, unknown>>(snapshotsQuery(
      batch.map((repository) => repository.split("/")[1]!)
    ), variables);
    batch.forEach((repository, index) => {
      const raw = data[`r${index}`];
      if (!isJsonRecord(raw)) return;
      const value = raw as GraphqlRepository;
      const nameWithOwner = typeof value.nameWithOwner === "string" ? value.nameWithOwner : "";
      const defaultBranch =
        value.defaultBranchRef && typeof value.defaultBranchRef.name === "string"
          ? value.defaultBranchRef.name
          : "";
      const target = value.defaultBranchRef?.target;
      const headSha = target && typeof target.oid === "string" ? target.oid : "";
      if (
        nameWithOwner.toLowerCase() !== repository.toLowerCase() ||
        !defaultBranch ||
        !shaPattern.test(headSha) ||
        typeof value.isPrivate !== "boolean"
      ) {
        return;
      }
      const parentNodes = Array.isArray(target?.parents?.nodes) ? target.parents.nodes : [];
      const parentSha = parentNodes
        .map((parent) => (parent && typeof parent.oid === "string" ? parent.oid : ""))
        .find((sha) => shaPattern.test(sha));
      const nodes = Array.isArray(target?.statusCheckRollup?.contexts?.nodes)
        ? target.statusCheckRollup.contexts.nodes
        : [];
      const statuses = nodes
        .map(restStatus)
        .filter((item): item is JsonRecord => item !== undefined)
        .sort((left, right) =>
          getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
        );
      const snapshot: RepositorySnapshot = {
        repository,
        nameWithOwner,
        isPrivate: value.isPrivate,
        isArchived: value.isArchived === true,
        defaultBranch,
        headSha,
        statuses,
      };
      snapshots.set(repository, snapshot);
      overrides.set(`repos/${repository}`, {
        name: repository.split("/")[1],
        full_name: repository,
        private: value.isPrivate,
        archived: value.isArchived === true,
        default_branch: defaultBranch,
      });
      overrides.set(`repos/${repository}/commits?per_page=1`, [
        {
          sha: headSha,
          parents: parentSha ? [{ sha: parentSha }] : [],
        },
      ]);
      overrides.set(`repos/${repository}/commits/${headSha}/status`, {
        state: combinedState(statuses),
        statuses,
      });
      const incidentConnection = isJsonRecord(raw.incidents) ? raw.incidents : undefined;
      if (
        incidentConnection &&
        typeof incidentConnection.totalCount === "number" &&
        incidentConnection.totalCount <= 100 &&
        Array.isArray(incidentConnection.nodes)
      ) {
        const issueNodes = incidentConnection.nodes.filter(
          (issue) =>
            isJsonRecord(issue) &&
            issue.__typename !== "PullRequest" &&
            typeof issue.number === "number"
        ) as GraphqlIssue[];
        overrides.set(
          `repos/${repository}/issues?state=open&per_page=100&page=1`,
          issueNodes.map((issue) => ({
            number: issue.number,
            title: typeof issue.title === "string" ? issue.title : "",
            author_association:
              typeof issue.authorAssociation === "string" ? issue.authorAssociation : "",
            user: actorOf(issue.author),
          }))
        );
        for (const issue of issueNodes) {
          const comments = issue.comments;
          if (
            !comments ||
            typeof comments.totalCount !== "number" ||
            comments.totalCount > 100 ||
            !Array.isArray(comments.nodes)
          ) {
            continue;
          }
          overrides.set(
            `repos/${repository}/issues/${issue.number}/comments?per_page=100`,
            comments.nodes
              .filter(isJsonRecord)
              .map((comment) => ({
                body: typeof comment.body === "string" ? comment.body : "",
                author_association:
                  typeof comment.authorAssociation === "string"
                    ? comment.authorAssociation
                    : "",
              }))
          );
        }
      }
    });
  }
  if (overrides.size === 0) return { reader, snapshots };
  return { reader: withPrefetchedPaths(reader, overrides), snapshots };
}

function repositoryOverride(
  repository: string,
  isPrivate: boolean,
  defaultBranch: string
): JsonRecord {
  return {
    name: repository.split("/")[1],
    full_name: repository,
    private: isPrivate,
    default_branch: defaultBranch,
  };
}

function actorOf(value: unknown): JsonRecord | null {
  if (!isJsonRecord(value)) return null;
  const login = getJsonString(value, "login");
  const type = getJsonString(value, "__typename");
  if (!login) return null;
  if (type === "Bot") {
    const normalized = /^(?:app\/)?([^[/]+?)(?:\[bot\])?$/.exec(login)?.[1];
    return { login: normalized ? `${normalized}[bot]` : login, type: "Bot" };
  }
  return { login, type: type || "User" };
}

function pullsQuery(names: readonly string[]): string {
  const declarations = names.map((_, index) => `$n${index}: String!`).join(", ");
  const fields = names
    .map(
      (_, index) => `
    r${index}: repository(owner: $o, name: $n${index}) {
      name
      nameWithOwner
      isPrivate
      defaultBranchRef { name target { oid } }
      queueRefs: refs(refPrefix: "refs/heads/gh-readonly-queue/", first: 100) {
        nodes { name prefix target { oid } }
      }
      pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
        pageInfo { hasNextPage }
        nodes {
          number
          title
          isDraft
          state
          mergeStateStatus
          baseRefName
          baseRefOid
          headRefName
          headRefOid
          authorAssociation
          author { __typename login }
          baseRepository { nameWithOwner }
          headRepository { nameWithOwner }
          commits(last: 1) {
            nodes {
              commit {
                oid
                statusCheckRollup {
                  contexts(first: 100) {
                    nodes {
                      __typename
                      ... on StatusContext {
                        context
                        description
                        state
                        targetUrl
                        createdAt
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }`
    )
    .join("\n");
  return `query($o: String!, ${declarations}) {${fields}\n}`;
}

/**
 * One batched GraphQL query resolves open pull requests, their current head
 * statuses and repository metadata for every managed repository. Only
 * complete, non-truncated listings are cached; anything unusual falls back to
 * the existing REST reads unchanged.
 */
export async function prefetchOpenPullRequests(
  reader: GithubReader,
  repositories: readonly string[]
): Promise<{ reader: GithubReader; openCounts: Map<string, number> }> {
  const overrides = new Map<string, unknown>();
  const openCounts = new Map<string, number>();
  const graphqlReader = reader as GraphqlCapableReader;
  if (typeof graphqlReader.graphql !== "function") {
    return { reader, openCounts };
  }
  const valid = repositories.filter((repository) => repositoryPattern.test(repository));
  const batchSize = 20;
  for (let offset = 0; offset < valid.length; offset += batchSize) {
    const batch = valid.slice(offset, offset + batchSize);
    const variables: Record<string, unknown> = { o: batch[0]!.split("/")[0]! };
    batch.forEach((repository, index) => {
      variables[`n${index}`] = repository.split("/")[1]!;
    });
    const data = await graphqlReader.graphql<Record<string, unknown>>(
      pullsQuery(batch.map((repository) => repository.split("/")[1]!)),
      variables
    );
    batch.forEach((repository, index) => {
      const raw = data[`r${index}`];
      if (!isJsonRecord(raw)) return;
      const isPrivate = typeof raw.isPrivate === "boolean" ? raw.isPrivate : undefined;
      const nameWithOwner = getJsonString(raw, "nameWithOwner");
      if (isPrivate === undefined || nameWithOwner.toLowerCase() !== repository.toLowerCase()) {
        return;
      }
      const defaultBranchRef = isJsonRecord(raw.defaultBranchRef) ? raw.defaultBranchRef : {};
      const defaultBranch = getJsonString(defaultBranchRef, "name");
      if (defaultBranch) {
        overrides.set(
          `repos/${repository}`,
          repositoryOverride(repository, isPrivate, defaultBranch)
        );
      }
      const queueNodes =
        isJsonRecord(raw.queueRefs) && Array.isArray(raw.queueRefs.nodes)
          ? raw.queueRefs.nodes
          : [];
      if (queueNodes.length < 100) {
        const queueRefs = queueNodes.flatMap((node) => {
          if (
            !isJsonRecord(node) ||
            typeof node.name !== "string" ||
            typeof node.prefix !== "string" ||
            !isJsonRecord(node.target) ||
            typeof node.target.oid !== "string"
          ) {
            return [];
          }
          return [
            {
              ref: `${node.prefix}${node.name}`,
              object: { type: "commit", sha: node.target.oid },
            },
          ];
        });
        overrides.set(
          `repos/${repository}/git/matching-refs/heads/gh-readonly-queue`,
          queueRefs
        );
      }
      const connection = isJsonRecord(raw.pullRequests) ? raw.pullRequests : {};
      const pageInfo = isJsonRecord(connection.pageInfo) ? connection.pageInfo : {};
      if (pageInfo.hasNextPage === true) return;
      const nodes = Array.isArray(connection.nodes) ? connection.nodes : [];
      const pulls: JsonRecord[] = [];
      for (const node of nodes) {
        if (!isJsonRecord(node)) continue;
        const number = typeof node.number === "number" ? node.number : 0;
        const headSha = getJsonString(node, "headRefOid");
        if (!Number.isSafeInteger(number) || number < 1 || !shaPattern.test(headSha)) {
          return;
        }
        const commitNodes =
          isJsonRecord(node.commits) && Array.isArray(node.commits.nodes)
            ? node.commits.nodes
            : [];
        const firstCommit = isJsonRecord(commitNodes[0]) && isJsonRecord(commitNodes[0].commit)
          ? commitNodes[0].commit
          : {};
        const commitOid = getJsonString(firstCommit, "oid");
        const rollup = isJsonRecord(firstCommit.statusCheckRollup)
          ? firstCommit.statusCheckRollup
          : {};
        const contexts = isJsonRecord(rollup.contexts) ? rollup.contexts : {};
        const contextNodes = Array.isArray(contexts.nodes) ? contexts.nodes : [];
        const truncated = contextNodes.length >= 100;
        const mappedStatuses = contextNodes
          .filter(isJsonRecord)
          .map((item) => restStatus(item as GraphqlStatusContext))
          .filter((item): item is JsonRecord => item !== undefined)
          .sort((left, right) =>
            getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
          );
        if (
          commitOid === headSha &&
          !truncated &&
          mappedStatuses.some((item) => isGateStatusContext(getJsonString(item, "context")))
        ) {
          overrides.set(`repos/${repository}/commits/${headSha}/status`, {
            state: combinedState(mappedStatuses),
            statuses: mappedStatuses,
          });
        }
        const baseRepoName = getJsonString(node.baseRepository, "nameWithOwner");
        const headRepoName = getJsonString(node.headRepository, "nameWithOwner");
        const mergeState = getJsonString(node, "mergeStateStatus");
        const pull: JsonRecord = {
          number,
          title: getJsonString(node, "title"),
          state: getJsonString(node, "state").toLowerCase(),
          draft: node.isDraft === true,
          author_association: getJsonString(node, "authorAssociation"),
          user: actorOf(node.author),
          head: {
            sha: headSha,
            ref: getJsonString(node, "headRefName"),
            repo: { full_name: headRepoName },
          },
          base: {
            sha: getJsonString(node, "baseRefOid"),
            ref: getJsonString(node, "baseRefName"),
            repo: {
              full_name: baseRepoName,
              private: isPrivate,
              visibility: isPrivate ? "private" : "public",
            },
            current_base_sha: getJsonString(
              isJsonRecord(defaultBranchRef.target) ? defaultBranchRef.target : null,
              "oid"
            ),
          },
          mergeable_state: restMergeableState[mergeState] ?? mergeState.toLowerCase(),
        };
        pulls.push(pull);
        overrides.set(`repos/${repository}/pulls/${number}`, pull);
      }
      overrides.set(`repos/${repository}/pulls?state=open&per_page=100&page=1`, pulls);
      openCounts.set(repository, pulls.length);
    });
  }
  if (overrides.size === 0) return { reader, openCounts };
  return { reader: withPrefetchedPaths(reader, overrides), openCounts };
}

function taskSourceQuery(names: readonly string[]): string {
  const declarations = names.map((_, index) => `$n${index}: String!`).join(", ");
  const fields = names
    .map(
      (_, index) => `
    r${index}: repository(owner: $o, name: $n${index}) {
      nameWithOwner
      isPrivate
      defaultBranchRef {
        name
        target {
          oid
          ... on Commit {
            parents(first: 1) { nodes { oid } }
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on StatusContext {
                    context
                    description
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
      taskSource: object(expression: "HEAD:.github/task-source.json") {
        ... on Blob { text byteSize }
      }
    }`
    )
    .join("\n");
  return `query($o: String!, ${declarations}) {${fields}\n}`;
}

/**
 * Prefetch default-branch heads, parent SHAs, signed status contexts and the
 * task-source manifest blob for task repositories in one GraphQL batch.
 * Missing manifests become real 404 responses for existing fallback logic.
 */
export async function prefetchTaskSourceRepositories(
  reader: GithubReader,
  repositories: readonly string[]
): Promise<{ reader: GithubReader }> {
  const overrides = new Map<string, unknown>();
  const graphqlReader = reader as GraphqlCapableReader;
  if (typeof graphqlReader.graphql !== "function") return { reader };
  const valid = repositories.filter((repository) => repositoryPattern.test(repository));
  const batchSize = 20;
  for (let offset = 0; offset < valid.length; offset += batchSize) {
    const batch = valid.slice(offset, offset + batchSize);
    const variables: Record<string, unknown> = { o: batch[0]!.split("/")[0]! };
    batch.forEach((repository, index) => {
      variables[`n${index}`] = repository.split("/")[1]!;
    });
    const data = await graphqlReader.graphql<Record<string, unknown>>(
      taskSourceQuery(batch.map((repository) => repository.split("/")[1]!)),
      variables
    );
    batch.forEach((repository, index) => {
      const raw = data[`r${index}`];
      if (!isJsonRecord(raw)) return;
      const isPrivate = typeof raw.isPrivate === "boolean" ? raw.isPrivate : undefined;
      const nameWithOwner = getJsonString(raw, "nameWithOwner");
      if (isPrivate === undefined || nameWithOwner.toLowerCase() !== repository.toLowerCase()) {
        return;
      }
      const branchRef = isJsonRecord(raw.defaultBranchRef) ? raw.defaultBranchRef : {};
      const defaultBranch = getJsonString(branchRef, "name");
      const target = isJsonRecord(branchRef.target) ? branchRef.target : {};
      const headSha = getJsonString(target, "oid");
      if (!defaultBranch || !shaPattern.test(headSha)) return;
      overrides.set(
        `repos/${repository}`,
        repositoryOverride(repository, isPrivate, defaultBranch)
      );
      const parentNodes =
        isJsonRecord(target.parents) && Array.isArray(target.parents.nodes)
          ? target.parents.nodes
          : [];
      const parents = parentNodes
        .map((node) => ({ sha: getJsonString(node, "oid") }))
        .filter((node) => shaPattern.test(node.sha));
      overrides.set(`repos/${repository}/commits/${defaultBranch}`, {
        sha: headSha,
        parents,
        commit: { message: "" },
      });
      const rollup = isJsonRecord(target.statusCheckRollup) ? target.statusCheckRollup : {};
      const contexts = isJsonRecord(rollup.contexts) ? rollup.contexts : {};
      const contextNodes = Array.isArray(contexts.nodes) ? contexts.nodes : [];
      const statuses = contextNodes
        .filter(isJsonRecord)
        .map((item) => restStatus(item as GraphqlStatusContext))
        .filter((item): item is JsonRecord => item !== undefined)
        .sort((left, right) =>
          getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
        );
      overrides.set(`repos/${repository}/commits/${headSha}/status`, {
        state: combinedState(statuses),
        statuses,
      });
      const manifestPath = `repos/${repository}/contents/.github/task-source.json?ref=${headSha}`;
      const blob = isJsonRecord(raw.taskSource) ? raw.taskSource : undefined;
      if (blob && typeof blob.text === "string") {
        overrides.set(manifestPath, {
          type: "file",
          encoding: "base64",
          size: typeof blob.byteSize === "number" ? blob.byteSize : Buffer.byteLength(blob.text),
          content: Buffer.from(blob.text, "utf8").toString("base64"),
        });
      } else {
        overrides.set(manifestPath, missingResource);
      }
    });
  }
  if (overrides.size === 0) return { reader };
  return { reader: withPrefetchedPaths(reader, overrides) };
}

const productFileNames = [
  "release.manifest.json",
  "deploy.json",
  "follows.json",
  "deploy.secrets.required",
  "deploy.secrets.allowed",
] as const;
const productMarkerNames = new Set<string>([
  "release.manifest.json",
  "deploy.json",
  "follows.json",
]);
const productNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type GraphqlTreeEntry = {
  name?: string;
  type?: string;
  object?: {
    byteSize?: number;
    entries?: GraphqlTreeEntry[];
  } | null;
};

type GraphqlDeployRepository = {
  nameWithOwner?: string;
  isPrivate?: boolean;
  defaultBranchRef?: {
    name?: string;
    target?: {
      oid?: string;
      statusCheckRollup?: { contexts?: { nodes?: GraphqlStatusContext[] } };
    };
  } | null;
  root?: { entries?: GraphqlTreeEntry[] } | null;
};

function deployRepositoriesQuery(names: readonly string[]): string {
  const declarations = names.map((_, index) => `$n${index}: String!`).join(", ");
  const fields = names
    .map(
      (_, index) => `
    r${index}: repository(owner: $o, name: $n${index}) {
      nameWithOwner
      isPrivate
      defaultBranchRef {
        name
        target {
          oid
          ... on Commit {
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on StatusContext {
                    context
                    description
                    state
                    targetUrl
                    createdAt
                  }
                }
              }
            }
          }
        }
      }
      root: object(expression: "HEAD:") {
        ... on Tree {
          entries {
            name
            type
            object {
              ... on Blob { byteSize }
              ... on Tree {
                entries {
                  name
                  type
                  object {
                    ... on Blob { byteSize }
                    ... on Tree {
                      entries {
                        name
                        type
                        object { ... on Blob { byteSize } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }`
    )
    .join("\n");
  return `query($o: String!, ${declarations}) {${fields}\n}`;
}

function restTreeEntries(entries: readonly GraphqlTreeEntry[] | undefined): JsonRecord[] {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((entry) => typeof entry.name === "string" && (entry.type === "tree" || entry.type === "blob"))
    .map((entry) => ({
      name: entry.name as string,
      type: entry.type === "tree" ? "dir" : "file",
      size:
        entry.type === "blob" && typeof entry.object?.byteSize === "number"
          ? entry.object.byteSize
          : 0,
    }));
}

/**
 * Prefetch deploy-schedule repository facts in two bounded GraphQL rounds:
 * metadata/head/status/tree depth, then only marker manifest file contents
 * needed by product discovery. Any unusual file falls back to REST.
 */
export async function prefetchDeployRepositories(
  reader: GithubReader,
  repositories: readonly string[]
): Promise<{ reader: GithubReader }> {
  const overrides = new Map<string, unknown>();
  const graphqlReader = reader as GraphqlCapableReader;
  if (typeof graphqlReader.graphql !== "function") return { reader };
  const valid = repositories.filter((repository) => repositoryPattern.test(repository));
  const pendingFiles: Array<{ repository: string; headSha: string; path: string; cachePath: string }> = [];
  const batchSize = 20;
  for (let offset = 0; offset < valid.length; offset += batchSize) {
    const batch = valid.slice(offset, offset + batchSize);
    const variables: Record<string, unknown> = { o: batch[0]!.split("/")[0]! };
    batch.forEach((repository, index) => {
      variables[`n${index}`] = repository.split("/")[1]!;
    });
    const data = await graphqlReader.graphql<Record<string, unknown>>(
      deployRepositoriesQuery(batch.map((repository) => repository.split("/")[1]!)),
      variables
    );
    batch.forEach((repository, index) => {
      const probe = data[`r${index}`];
      if (!isJsonRecord(probe)) return;
      const value = probe as GraphqlDeployRepository;
      if (
        typeof value.isPrivate !== "boolean" ||
        getJsonString(value, "nameWithOwner").toLowerCase() !== repository.toLowerCase()
      ) {
        return;
      }
      const branchRef = value.defaultBranchRef;
      const defaultBranch = branchRef && typeof branchRef.name === "string" ? branchRef.name : "";
      const target = branchRef?.target;
      const headSha = target && typeof target.oid === "string" ? target.oid : "";
      if (!defaultBranch || !shaPattern.test(headSha)) return;
      overrides.set(
        `repos/${repository}`,
        repositoryOverride(repository, value.isPrivate, defaultBranch)
      );
      overrides.set(`repos/${repository}/commits/${defaultBranch}`, {
        sha: headSha,
        commit: { message: "" },
      });
      const statusNodes = Array.isArray(target?.statusCheckRollup?.contexts?.nodes)
        ? target.statusCheckRollup.contexts.nodes
        : [];
      const statuses = statusNodes
        .filter(isJsonRecord)
        .map((item) => restStatus(item as GraphqlStatusContext))
        .filter((item): item is JsonRecord => item !== undefined)
        .sort((left, right) =>
          getJsonString(right, "created_at").localeCompare(getJsonString(left, "created_at"))
        );
      overrides.set(`repos/${repository}/commits/${headSha}/status`, {
        state: combinedState(statuses),
        statuses,
      });
      const rootEntries = Array.isArray(value.root?.entries) ? value.root.entries : [];
      const projectsEntry = rootEntries.find((entry) => entry.name === "projects" && entry.type === "tree");
      const githubEntry = rootEntries.find((entry) => entry.name === ".github" && entry.type === "tree");
      const projectsList = projectsEntry?.object?.entries;
      const githubList = githubEntry?.object?.entries;
      overrides.set(
        `repos/${repository}/contents/projects?ref=${headSha}`,
        projectsEntry ? restTreeEntries(projectsList) : missingResource
      );
      overrides.set(
        `repos/${repository}/contents/.github?ref=${headSha}`,
        githubEntry ? restTreeEntries(githubList) : missingResource
      );
      if (Array.isArray(projectsList)) {
        for (const product of projectsList) {
          if (
            product.type !== "tree" ||
            typeof product.name !== "string" ||
            !productNamePattern.test(product.name)
          ) {
            continue;
          }
          const productDir = `projects/${product.name}`;
          overrides.set(
            `repos/${repository}/contents/${productDir}?ref=${headSha}`,
            restTreeEntries(product.object?.entries)
          );
        }
      }
      const productDirs = Array.isArray(projectsList)
        ? projectsList
            .filter(
              (entry) =>
                entry.type === "tree" &&
                typeof entry.name === "string" &&
                productNamePattern.test(entry.name)
            )
            .map((entry) => ({ name: entry.name as string, entries: entry.object?.entries }))
        : [];
      for (const dir of productDirs) {
        const hasMarker = (dir.entries ?? []).some(
          (entry) =>
            entry.type === "blob" &&
            typeof entry.name === "string" &&
            productMarkerNames.has(entry.name)
        );
        if (!hasMarker) continue;
        for (const fileName of productFileNames) {
          const path = `projects/${dir.name}/${fileName}`;
          pendingFiles.push({
            repository,
            headSha,
            path,
            cachePath: `repos/${repository}/contents/${path}?ref=${headSha}`,
          });
        }
      }
      if (
        Array.isArray(githubList) &&
        githubList.some(
          (entry) =>
            entry.type === "blob" &&
            typeof entry.name === "string" &&
            productMarkerNames.has(entry.name)
        )
      ) {
        for (const fileName of productFileNames) {
          pendingFiles.push({
            repository,
            headSha,
            path: `.github/${fileName}`,
            cachePath: `repos/${repository}/contents/.github/${fileName}?ref=${headSha}`,
          });
        }
      }
    });
  }
  const filesPerRepo = new Map<string, typeof pendingFiles>();
  for (const file of pendingFiles) {
    const list = filesPerRepo.get(file.repository) ?? [];
    list.push(file);
    filesPerRepo.set(file.repository, list);
  }
  const allFiles: Array<{ repository: string; cachePath: string; expression: string }> = [];
  for (const [repository, files] of filesPerRepo) {
    for (const file of files) {
      allFiles.push({
        repository,
        cachePath: file.cachePath,
        expression: `HEAD:${file.path}`,
      });
    }
  }
  const aliasBatchSize = 25;
  for (let offset = 0; offset < allFiles.length; offset += aliasBatchSize) {
    const batch = allFiles.slice(offset, offset + aliasBatchSize);
    const variables: Record<string, unknown> = { o: batch[0]!.repository.split("/")[0]! };
    const aliasFields: string[] = [];
    batch.forEach((file, index) => {
      const repoName = file.repository.split("/")[1]!;
      variables[`n${index}`] = repoName;
      variables[`p${index}`] = file.expression;
      aliasFields.push(
        `f${index}: repository(owner: $o, name: $n${index}) { blob: object(expression: $p${index}) { ... on Blob { text byteSize } } }`
      );
    });
    const data = await graphqlReader.graphql<Record<string, unknown>>(
      `query($o: String!, ${batch
        .map((_, index) => `$n${index}: String!, $p${index}: String!`)
        .join(", ")}) { ${aliasFields.join("\n")} }`,
      variables
    );
    batch.forEach((file, index) => {
      const holder = data[`f${index}`];
      const blob =
        isJsonRecord(holder) && isJsonRecord(holder.blob) ? holder.blob : undefined;
      if (blob && typeof blob.text === "string") {
        overrides.set(file.cachePath, {
          type: "file",
          encoding: "base64",
          size: typeof blob.byteSize === "number" ? blob.byteSize : Buffer.byteLength(blob.text),
          content: Buffer.from(blob.text, "utf8").toString("base64"),
        });
      } else {
        overrides.set(file.cachePath, missingResource);
      }
    });
  }
  if (overrides.size === 0) return { reader };
  return { reader: withPrefetchedPaths(reader, overrides) };
}

/** Serve exact prefetched REST paths while delegating everything else to the base reader. */
export function withPrefetchedPaths(
  reader: GithubReader,
  overrides: ReadonlyMap<string, unknown>
): GithubReader {
  return new Proxy(reader, {
    get(target, property, receiver) {
      if (property === "get") {
        return async (path: string): Promise<unknown> => {
          if (!overrides.has(path)) return await target.get(path);
          const value = overrides.get(path);
          if (value === missingResource) {
            throw new GithubHttpError(404, undefined, { kind: "http" });
          }
          return value;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
