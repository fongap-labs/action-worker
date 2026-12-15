import assert from "node:assert/strict";
import { test } from "node:test";
import {
  branchNameForRole,
} from "../scripts/branch-publication-policy.ts";
import { resolveBranchCiRefFacts } from "../scripts/resolve-branch-ci-ref.ts";

const repository = "fongap-labs/delta";
const sha = "a".repeat(40);
const parentSha = "b".repeat(40);

function readerFor(branch: string) {
  const entries = new Map<string, unknown>([
    [`repos/${repository}`, { full_name: repository, private: false, default_branch: "main" }],
    [`repos/${repository}/branches/${branch}`, { name: branch, commit: { sha } }],
    [`repos/${repository}/commits/${sha}`, { sha, parents: [{ sha: parentSha }] }],
  ]);
  return async (path: string) => {
    assert.ok(entries.has(path), `unexpected GitHub path: ${path}`);
    return entries.get(path);
  };
}

test("development branch pushes do not start a CI whose verdict cannot be published", async () => {
  const branch = branchNameForRole("development");
  const facts = await resolveBranchCiRefFacts(repository, sha, branch, readerFor(branch), {
    authorizationPolicy: { [repository]: ["dev"] },
  });
  assert.equal(facts.role, "development");
  assert.equal(facts.shouldRun, false);
});

test("beta branch pushes still run because the beta head is the release source proof", async () => {
  const branch = branchNameForRole("beta");
  const facts = await resolveBranchCiRefFacts(repository, sha, branch, readerFor(branch));
  assert.equal(facts.role, "beta");
  assert.equal(facts.shouldRun, true);
});
