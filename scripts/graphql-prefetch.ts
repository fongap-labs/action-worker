import {
  type GithubReader,
  getJsonString,
  type JsonRecord,
  isJsonRecord,
} from "./github-api.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const supportedStates = new Set(["pending", "success", "failure", "error"]);
const gateStatusContexts = new Set([
  "PR Governance",
  "CI Evidence",
  "validate-merge",
  "Next PR Governance",
  "Next CI Evidence",
  "validate-merge-next",
]);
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

type GraphqlRepository = {
  nameWithOwner?: string;
  isPrivate?: boolean;
  defaultBranchRef?: {
    name?: string;
    target?: {
      oid?: string;
      statusCheckRollup?: {
        contexts?: { nodes?: GraphqlStatusContext[] };
      };
    };
  } | null;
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
        defaultBranch,
        headSha,
        statuses,
      };
      snapshots.set(repository, snapshot);
      overrides.set(`repos/${repository}`, {
        name: repository.split("/")[1],
        full_name: repository,
        private: value.isPrivate,
        default_branch: defaultBranch,
      });
      overrides.set(`repos/${repository}/commits?per_page=1`, [{ sha: headSha }]);
      overrides.set(`repos/${repository}/commits/${headSha}/status`, {
        state: combinedState(statuses),
        statuses,
      });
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
          mappedStatuses.some((item) => gateStatusContexts.has(getJsonString(item, "context")))
        ) {
          overrides.set(`repos/${repository}/commits/${headSha}/status`, {
            state: combinedState(mappedStatuses),
            statuses: mappedStatuses,
          });
        }
        const baseRepoName = getJsonString(node.baseRepository, "nameWithOwner");
        const headRepoName = getJsonString(node.headRepository, "nameWithOwner");
        const mergeState = getJsonString(node, "mergeStateStatus");
        pulls.push({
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
          },
          mergeable_state: restMergeableState[mergeState] ?? mergeState.toLowerCase(),
        });
      }
      overrides.set(`repos/${repository}/pulls?state=open&per_page=100&page=1`, pulls);
      openCounts.set(repository, pulls.length);
    });
  }
  if (overrides.size === 0) return { reader, openCounts };
  return { reader: withPrefetchedPaths(reader, overrides), openCounts };
}

/** Serve exact prefetched REST paths while delegating everything else to the base reader. */
export function withPrefetchedPaths(
  reader: GithubReader,
  overrides: ReadonlyMap<string, unknown>
): GithubReader {
  return new Proxy(reader, {
    get(target, property, receiver) {
      if (property === "get") {
        return async (path: string): Promise<unknown> =>
          overrides.has(path) ? overrides.get(path) : await target.get(path);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
