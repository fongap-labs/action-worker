import assert from "node:assert/strict";
import { test } from "node:test";
import {
  prefetchOpenPullRequests,
  prefetchRepositorySnapshots,
  type RepositorySnapshot,
} from "../scripts/graphql-prefetch.ts";
import type { GithubReader } from "../scripts/github-api.ts";

const head = "a".repeat(40);
const base = "b".repeat(40);

function graphqlReader(data: unknown, rest: (path: string) => unknown = () => {
  throw new Error("REST fallback should not run");
}): GithubReader {
  return {
    get: async (path: string) => rest(path),
    graphql: async () => data,
  } as unknown as GithubReader;
}

test("prefetched snapshots serve repository metadata, head and signed status paths", async () => {
  const status = {
    __typename: "StatusContext",
    context: "Main Write Guard",
    description: "Trusted main write via PR #7 [aw2:k1:1:abc]",
    state: "SUCCESS",
    targetUrl: "https://github.com/fongap-labs/action-worker/actions/runs/7",
    createdAt: "2026-10-02T13:11:43Z",
  };
  const reader = graphqlReader({
    r0: {
      nameWithOwner: "fongap-labs/mcp-hub",
      isPrivate: false,
      defaultBranchRef: {
        name: "main",
        target: {
          oid: head,
          parents: { nodes: [{ oid: base }] },
          statusCheckRollup: { contexts: { nodes: [status] } },
        },
      },
    },
  });
  const prefetched = await prefetchRepositorySnapshots(reader, ["fongap-labs/mcp-hub"]);
  const snapshot = prefetched.snapshots.get("fongap-labs/mcp-hub") as RepositorySnapshot;
  assert.equal(snapshot.headSha, head);
  assert.equal(snapshot.statuses.length, 1);
  assert.deepEqual(
    await prefetched.reader.get("repos/fongap-labs/mcp-hub/commits?per_page=1"),
    [{ sha: head, parents: [{ sha: base }] }]
  );
  const repo = (await prefetched.reader.get("repos/fongap-labs/mcp-hub")) as Record<string, unknown>;
  assert.equal(repo.default_branch, "main");
  assert.equal(repo.private, false);
  const statuses = (await prefetched.reader.get(
    `repos/fongap-labs/mcp-hub/commits/${head}/status`
  )) as { statuses: Array<Record<string, unknown>> };
  assert.equal(statuses.statuses[0]?.context, "Main Write Guard");
  assert.equal(statuses.statuses[0]?.state, "success");
  assert.equal(statuses.statuses[0]?.updated_at, "2026-10-02T13:11:43Z");
});

test("prefetched snapshots expose archived repository state to intake and audit", async () => {
  const reader = graphqlReader({
    r0: {
      nameWithOwner: "fongap-labs/frozen",
      isPrivate: false,
      isArchived: true,
      defaultBranchRef: {
        name: "main",
        target: {
          oid: head,
          parents: { nodes: [] },
          statusCheckRollup: { contexts: { nodes: [] } },
        },
      },
    },
  });
  const prefetched = await prefetchRepositorySnapshots(reader, ["fongap-labs/frozen"]);
  assert.equal(prefetched.snapshots.get("fongap-labs/frozen")?.isArchived, true);
  const repo = (await prefetched.reader.get("repos/fongap-labs/frozen")) as Record<string, unknown>;
  assert.equal(repo.archived, true);
});

test("prefetched open pull requests map GraphQL facts into REST-shaped snapshots", async () => {
  const reader = graphqlReader({
    r0: {
      nameWithOwner: "fongap-labs/mcp-hub",
      isPrivate: false,
      defaultBranchRef: { name: "main", target: { oid: base } },
      pullRequests: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            number: 42,
            title: "Fix queue",
            isDraft: false,
            state: "OPEN",
            mergeStateStatus: "BEHIND",
            baseRefName: "main",
            baseRefOid: base,
            headRefName: "feature/fix",
            headRefOid: head,
            authorAssociation: "MEMBER",
            author: { __typename: "User", login: "fongap" },
            baseRepository: { nameWithOwner: "fongap-labs/mcp-hub" },
            headRepository: { nameWithOwner: "fongap-labs/mcp-hub" },
            commits: {
              nodes: [
                {
                  commit: {
                    oid: head,
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          {
                            __typename: "StatusContext",
                            context: "PR Governance",
                            description: "title-sha256=abc [aw2:k1:1:abc]",
                            state: "FAILURE",
                            targetUrl:
                              "https://github.com/fongap-labs/action-worker/actions/runs/9",
                            createdAt: "2026-10-02T13:11:43Z",
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    },
  });
  const prefetched = await prefetchOpenPullRequests(reader, ["fongap-labs/mcp-hub"]);
  const pulls = (await prefetched.reader.get(
    "repos/fongap-labs/mcp-hub/pulls?state=open&per_page=100&page=1"
  )) as Array<Record<string, unknown>>;
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0]?.number, 42);
  assert.equal(pulls[0]?.mergeable_state, "behind");
  assert.ok(pulls[0]);
  assert.equal((pulls[0].base as Record<string, unknown>).sha, base);
  assert.equal((pulls[0].head as Record<string, unknown>).sha, head);
  const statuses = (await prefetched.reader.get(
    `repos/fongap-labs/mcp-hub/commits/${head}/status`
  )) as { statuses: Array<Record<string, unknown>> };
  assert.equal(statuses.statuses[0]?.context, "PR Governance");
  assert.equal(statuses.statuses[0]?.state, "failure");
});

test("prefetch maps trusted automation incidents and live merge-queue refs", async () => {
  const queueRef = `refs/heads/gh-readonly-queue/main/pr-5-${base}`;
  const reader = graphqlReader({
    r0: {
      nameWithOwner: "fongap-labs/mcp-hub",
      isPrivate: false,
      defaultBranchRef: { name: "main", target: { oid: head, statusCheckRollup: { contexts: { nodes: [] } } } },
      incidents: {
        totalCount: 1,
        nodes: [
          {
            __typename: "Issue",
            number: 9,
            title: "Main write incident: abcdef123456",
            authorAssociation: "CONTRIBUTOR",
            author: { __typename: "Bot", login: "fongap-ops" },
            comments: {
              totalCount: 1,
              nodes: [{ body: "/resolve", authorAssociation: "MEMBER" }],
            },
          },
        ],
      },
      queueRefs: {
        nodes: [
          {
            name: queueRef.replace("refs/heads/", ""),
            prefix: "refs/heads/",
            target: { oid: head },
          },
        ],
      },
    },
  });
  const prefetched = await prefetchRepositorySnapshots(reader, ["fongap-labs/mcp-hub"]);
  const issues = (await prefetched.reader.get(
    "repos/fongap-labs/mcp-hub/issues?state=open&per_page=100&page=1"
  )) as Array<Record<string, unknown>>;
  assert.equal(issues[0]?.number, 9);
  assert.ok(issues[0]);
  assert.equal((issues[0].user as Record<string, unknown>).login, "fongap-ops[bot]");
  const comments = (await prefetched.reader.get(
    "repos/fongap-labs/mcp-hub/issues/9/comments?per_page=100"
  )) as Array<Record<string, unknown>>;
  assert.equal(comments[0]?.body, "/resolve");
  const pullsPrefetched = await prefetchOpenPullRequests(reader, ["fongap-labs/mcp-hub"]);
  const refs = (await pullsPrefetched.reader.get(
    "repos/fongap-labs/mcp-hub/git/matching-refs/heads/gh-readonly-queue"
  )) as Array<Record<string, unknown>>;
  assert.equal(refs[0]?.ref, queueRef);
  assert.ok(refs[0]);
  assert.equal((refs[0].object as Record<string, unknown>).sha, head);
});

test("truncated pull request status contexts fall back to REST reads", async () => {
  const reader = graphqlReader(
    {
      r0: {
        nameWithOwner: "fongap-labs/mcp-hub",
        isPrivate: false,
        defaultBranchRef: { name: "main", target: { oid: base } },
        pullRequests: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              number: 42,
              title: "Fix",
              isDraft: false,
              state: "OPEN",
              mergeStateStatus: "CLEAN",
              baseRefName: "main",
              baseRefOid: base,
              headRefName: "fix",
              headRefOid: head,
              authorAssociation: "MEMBER",
              author: { __typename: "User", login: "fongap" },
              baseRepository: { nameWithOwner: "fongap-labs/mcp-hub" },
              headRepository: { nameWithOwner: "fongap-labs/mcp-hub" },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: {
                        contexts: {
                          nodes: Array.from({ length: 100 }, () => ({
                            __typename: "CheckRun",
                          })),
                        },
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    },
    (path) => (path.includes("/status") ? "rest-status" : [])
  );
  const prefetched = await prefetchOpenPullRequests(reader, ["fongap-labs/mcp-hub"]);
  assert.equal(
    await prefetched.reader.get(`repos/fongap-labs/mcp-hub/commits/${head}/status`),
    "rest-status"
  );
});

test("repository snapshot query fetches the default head parent for commit-list overrides", async () => {
  let query = "";
  const reader = {
    get: async () => {
      throw new Error("REST fallback should not run");
    },
    graphql: async <T>(request: string): Promise<T> => {
      query = request;
      return {
        r0: {
          nameWithOwner: "fongap-labs/mcp-hub",
          isPrivate: false,
          defaultBranchRef: {
            name: "main",
            target: {
              oid: head,
              parents: { nodes: [{ oid: base }] },
              statusCheckRollup: { contexts: { nodes: [] } },
            },
          },
        },
      } as T;
    },
  } as unknown as GithubReader;
  const prefetched = await prefetchRepositorySnapshots(reader, ["fongap-labs/mcp-hub"]);
  assert.match(query, /parents\(first: 1\)/);
  assert.deepEqual(await prefetched.reader.get("repos/fongap-labs/mcp-hub/commits?per_page=1"), [
    { sha: head, parents: [{ sha: base }] },
  ]);
});

test("repository snapshot leaves root commits without a synthetic parent", async () => {
  const reader = graphqlReader({
    r0: {
      nameWithOwner: "fongap-labs/mcp-hub",
      isPrivate: false,
      defaultBranchRef: {
        name: "main",
        target: {
          oid: head,
          parents: { nodes: [] },
          statusCheckRollup: { contexts: { nodes: [] } },
        },
      },
    },
  });
  const prefetched = await prefetchRepositorySnapshots(reader, ["fongap-labs/mcp-hub"]);
  assert.deepEqual(await prefetched.reader.get("repos/fongap-labs/mcp-hub/commits?per_page=1"), [
    { sha: head, parents: [] },
  ]);
});
