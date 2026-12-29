import assert from "node:assert/strict";
import { test } from "node:test";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";
import { GithubHttpError } from "../scripts/github-api.ts";
import { scanDefaultBranchSecurity } from "../scripts/intake-security-scans.ts";

const sha = "a".repeat(40);

function encoded(value: unknown): unknown {
  return {
    encoding: "base64",
    content: Buffer.from(JSON.stringify(value)).toString("base64"),
  };
}

test("security scan intake dispatches only repositories with enabled trusted manifests", async () => {
  const dispatched: string[] = [];
  const paths: string[] = [];
  const result = await scanDefaultBranchSecurity(
    {
      "fongap-labs/control": ["pr"],
      "fongap-labs/enabled": ["pr"],
      "fongap-labs/disabled": ["pr"],
      "fongap-labs/no-manifest": ["pr"],
      "fongap-labs/private": ["pr"],
    },
    {
      async get(path: string): Promise<unknown> {
        paths.push(path);
        if (path.endsWith("/enabled")) return { default_branch: "main", private: false };
        if (path.endsWith("/disabled")) return { default_branch: "main", private: false };
        if (path.endsWith("/no-manifest")) return { default_branch: "main", private: false };
        if (path.endsWith("/private")) return { default_branch: "main", private: true };
        if (path.endsWith("/commits/main")) return { sha };
        if (path.includes("/enabled/contents/")) {
          return encoded({
            schema_version: "1",
            engine: "codeql",
            runner_profile: "linux-standard",
            build_mode: "none",
            languages: ["python"],
            pull_requests: true,
            default_branch: true,
          });
        }
        if (path.includes("/no-manifest/contents/")) {
          throw new GithubHttpError(404);
        }
        if (path.includes("/disabled/contents/")) {
          return encoded({
            schema_version: "1",
            engine: "codeql",
            runner_profile: "linux-standard",
            build_mode: "none",
            languages: ["python"],
            pull_requests: true,
            default_branch: false,
          });
        }
        throw new Error(`unexpected path: ${path}`);
      },
    },
    async (repository) => {
      dispatched.push(repository);
    },
    "fongap-labs/control"
  );

  assert.deepEqual(dispatched, ["fongap-labs/enabled"]);
  assert.equal(result.repositories, 4);
  assert.equal(result.manifests, 2);
  assert.equal(result.dispatched, 1);
  assert.equal(result.skipped, 3);
  assert.equal(
    paths.filter((path) => path.includes("/contents/")).length,
    3,
    "one content lookup per public repository, including the missing manifest"
  );
  assert.equal(
    paths.some((path) => path.includes("fongap-labs/control")),
    false
  );
});

test("weekly intake scans CI-only public governed branches, not beta or mirrors", async () => {
  const repository = "fongap-labs/delta";
  const branches = repositoryBranches(repository);
  const defaultBranch = branches.find((entry) => entry.isDefault)!.branch;
  const ciOnly = branches.find((entry) => entry.ciOnly)!.branch;
  const branchSha = "b".repeat(40);
  const dispatched: Array<[string, string, string | undefined]> = [];
  const calls: string[] = [];
  const manifest = encoded({
    schema_version: "1", engine: "codeql", runner_profile: "linux-standard",
    build_mode: "none", languages: ["rust"], pull_requests: true, default_branch: true,
  });
  const result = await scanDefaultBranchSecurity({ [repository]: ["pr"] }, {
    async get(path) {
      calls.push(path);
      if (path === `repos/${repository}`) return { default_branch: defaultBranch, private: false };
      if (path.endsWith(`/commits/${encodeURIComponent(defaultBranch)}`)) return { sha };
      if (path.endsWith(`/commits/${encodeURIComponent(ciOnly)}`)) return { sha: branchSha };
      if (path.includes("/contents/.github/security-scan.json?ref=")) return manifest;
      throw new Error(`unexpected path: ${path}`);
    },
  }, async (repo, commit, branch) => { dispatched.push([repo, commit, branch]); }, "fongap-labs/control");
  assert.deepEqual(dispatched, [[repository, sha, undefined], [repository, branchSha, ciOnly]]);
  assert.deepEqual(result, { repositories: 1, manifests: 2, dispatched: 2, skipped: 0 });
  assert.equal(calls.filter((path) => path.includes("/commits/")).length, 2);
});
