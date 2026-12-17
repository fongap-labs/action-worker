import {
  type GithubReader,
  getJsonString,
  type JsonRecord,
  isJsonRecord,
} from "./github-api.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const supportedStates = new Set(["pending", "success", "failure", "error"]);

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
