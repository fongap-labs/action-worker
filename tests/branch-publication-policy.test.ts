import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertReleaseRouteVersion,
  assertBranchDeployEnvironment,
  assertBranchReleaseTag,
  assertBranchReleaseVersion,
  assertStablePublicationBranch,
  assertOrdinaryDevelopmentTarget,
  branchNameForRole,
  branchReleaseArtifactName,
  resolveOrdinaryDevelopmentBranch,
} from "../scripts/branch-publication-policy.ts";
import { GithubHttpError } from "../scripts/github-api.ts";

const stableBranch = branchNameForRole("stable");
const betaBranch = branchNameForRole("beta");

test("release routes require explicit, non-overlapping user-defined ranges", () => {
  const repository = "fongap-labs/delta";
  const policy = {
    branch_roles: { stable: "main", beta: "next" },
    release_routes: {
      [repository]: {
        main: { min_inclusive: "1.0.0", max_exclusive: "2.0.0" },
        next: { min_inclusive: "2.0.0", max_exclusive: "3.0.0" },
      },
    },
  };
  assert.doesNotThrow(() => assertReleaseRouteVersion(repository, "main", "1.999999999999999999999.0", policy));
  assert.doesNotThrow(() => assertReleaseRouteVersion(repository, "next", "2.0.0-beta.1", policy));
  assert.throws(() => assertReleaseRouteVersion(repository, "main", "2.0.0", policy));
  assert.throws(() => assertReleaseRouteVersion(repository, "main", "1.0.0", {
    ...policy, release_routes: { [repository]: { main: null, next: null } },
  }));
  assert.throws(() => assertReleaseRouteVersion(repository, "main", "1.0.0", {
    ...policy, release_routes: { [repository]: {
      ...policy.release_routes[repository],
      next: { min_inclusive: "1.5.0", max_exclusive: "3.0.0" },
    } },
  }));
});

test("Beta build artifacts cannot use the formal artifact namespace", () => {
  assert.equal(branchReleaseArtifactName(stableBranch, "example"), "example");
  assert.equal(branchReleaseArtifactName(betaBranch, "example"), `${betaBranch}-beta-example`);
  assert.throws(() => branchReleaseArtifactName(stableBranch, `${betaBranch}-beta-example`));
  assert.throws(() => branchReleaseArtifactName(betaBranch, "x".repeat(128)));
});

test("next PR admission is independent of dev and requires an existing public branch", async () => {
  const repository = "fongap-labs/example";
  const policy = { dev_merge_mode: "automatic" };
  const grants = { "fongap-labs/example": ["pr"] };
  const reader = async (path: string) => {
    if (path === `repos/${repository}`) return { full_name: repository, private: false };
    assert.equal(path, `repos/${repository}/branches/${betaBranch}`);
    return { name: betaBranch, commit: { sha: "a".repeat(40) } };
  };
  await assert.doesNotReject(
    assertOrdinaryDevelopmentTarget(reader, repository, betaBranch, policy, grants)
  );
  await assert.rejects(
    assertOrdinaryDevelopmentTarget(
      async (path) =>
        path === `repos/${repository}` ? { full_name: repository, private: true } : undefined,
      repository,
      betaBranch,
      policy,
      grants
    ),
    /existing public beta branch/
  );
});
