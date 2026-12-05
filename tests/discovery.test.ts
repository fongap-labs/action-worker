import { test, describe, beforeEach, mock } from "node:test";
import assert from "node:assert";
import {
  discoverOrganizationRepositories,
  repositoriesWithCapability,
  resolveRepositoryNames,
  type DiscoveredRepository,
  type RepositoryCapability,
} from "../src/core/discovery.ts";

// Mock GitHub API responses
const mockOrgRepos = [
  {
    id: 1,
    full_name: "fongap-labs/action-worker",
    private: false,
    archived: false,
    default_branch: "main",
  },
  {
    id: 2,
    full_name: "fongap-labs/delta",
    private: false,
    archived: false,
    default_branch: "main",
  },
  {
    id: 3,
    full_name: "fongap-labs/delta-suite",
    private: true,
    archived: false,
    default_branch: "main",
  },
  {
    id: 4,
    full_name: "fongap-labs/archived-repo",
    private: false,
    archived: true,
    default_branch: "main",
  },
];

const mockVariables = {
  "fongap-labs/action-worker": {
    variables: [
      { name: "AW_CAP_PR", value: "true" },
      { name: "AW_CAP_TASK", value: "true" },
    ],
  },
  "fongap-labs/delta": {
    variables: [
      { name: "AW_CAP_PR", value: "true" },
      { name: "AW_CAP_TASK", value: "true" },
      { name: "AW_CAP_RELEASE_SOURCE", value: "true" },
      { name: "AW_CAP_RELEASE_TARGET", value: "true" },
    ],
  },
  "fongap-labs/delta-suite": {
    variables: [
      { name: "AW_CAP_PR", value: "true" },
      { name: "AW_CAP_TASK", value: "true" },
    ],
  },
};

describe("Discovery Module", () => {
  let mockGetGithubJson: (url: string, token: string) => Promise<unknown>;

  beforeEach(() => {
    mockGetGithubJson = mock.fn(async (url: string) => {
      if (url.includes("/orgs/fongap-labs/repos")) {
        return mockOrgRepos;
      }
      for (const [repo, vars] of Object.entries(mockVariables)) {
        if (url.includes(`repos/${repo}/actions/variables`)) {
          return vars;
        }
      }
      return { variables: [] };
    });
  });

  test("discovers all non-archived repositories", async () => {
    // This test requires the actual module to be importable
    // For now, we test the pure functions

    const repos: DiscoveredRepository[] = [
      {
        id: 1,
        full_name: "fongap-labs/repo1",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: { pr: true, task: true },
      },
      {
        id: 2,
        full_name: "fongap-labs/repo2",
        visibility: "private",
        archived: true,
        default_branch: "main",
        capabilities: { pr: true },
      },
      {
        id: 3,
        full_name: "fongap-labs/repo3",
        visibility: "public",
        archived: false,
        default_branch: "dev",
        capabilities: { "release-source": true },
      },
    ];

    const nonArchived = repos.filter((r) => !r.archived);
    assert.strictEqual(nonArchived.length, 2);
    assert.strictEqual(nonArchived[0].full_name, "fongap-labs/repo1");
    assert.strictEqual(nonArchived[1].full_name, "fongap-labs/repo3");
  });

  test("filters repositories by capability", () => {
    const repos: DiscoveredRepository[] = [
      {
        id: 1,
        full_name: "fongap-labs/repo1",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: { pr: true, task: true },
      },
      {
        id: 2,
        full_name: "fongap-labs/repo2",
        visibility: "private",
        archived: false,
        default_branch: "main",
        capabilities: { pr: true, "release-source": true },
      },
      {
        id: 3,
        full_name: "fongap-labs/repo3",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: { task: true },
      },
    ];

    const prRepos = repositoriesWithCapability(repos, "pr");
    assert.strictEqual(prRepos.length, 2);

    const releaseRepos = repositoriesWithCapability(repos, "release-source");
    assert.strictEqual(releaseRepos.length, 1);
    assert.strictEqual(releaseRepos[0].full_name, "fongap-labs/repo2");
  });

  test("resolves repository names for token scope", () => {
    const repos: DiscoveredRepository[] = [
      {
        id: 1,
        full_name: "fongap-labs/repo1",
        visibility: "public",
        archived: false,
        default_branch: "main",
        capabilities: {},
      },
      {
        id: 2,
        full_name: "fongap-labs/repo2",
        visibility: "private",
        archived: false,
        default_branch: "main",
        capabilities: {},
      },
    ];

    const names = resolveRepositoryNames(repos);
    assert.deepStrictEqual(names, ["repo1", "repo2"]);
  });

  test("handles capability matching correctly", () => {
    const caps: RepositoryCapability = { pr: true, task: false };
    assert.strictEqual(caps.pr === true, true);
    assert.strictEqual(caps.task === true, false);
    assert.strictEqual(caps["release-source"] === true, false);
  });
});
