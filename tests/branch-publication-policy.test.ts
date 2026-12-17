import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertBranchReleaseVersion,
  assertOrdinaryTarget,
  branchNameForRole,
  branchReleaseArtifactName,
  branchRoleOf,
  branchRolesFor,
  managedBranchNames,
} from "../scripts/branch-publication-policy.ts";

const stableBranch = branchNameForRole("stable");
const betaBranch = branchNameForRole("beta");

test("Beta build artifacts cannot use the formal artifact namespace", () => {
  assert.equal(branchReleaseArtifactName(stableBranch, "example"), "example");
  assert.equal(branchReleaseArtifactName(betaBranch, "example"), `${betaBranch}-beta-example`);
  assert.throws(() => branchReleaseArtifactName(stableBranch, `${betaBranch}-beta-example`));
  assert.throws(() => branchReleaseArtifactName(betaBranch, "x".repeat(128)));
});

test("branch names and role counts come from policy, never fixed names", async () => {
  const single = { branch_roles: { stable: "trunk" } };
  assert.deepEqual(branchRolesFor(single), ["stable"]);
  assert.throws(
    () => branchRolesFor({ branch_roles: { stable: "main", beta: "next", legacy_prefix: "legacy/" } }),
    /invalid/,
  );
  assert.throws(
    () => branchRolesFor({ branch_roles: { stable: "main", legacy_prefix: "../legacy" } }),
    /invalid/,
  );
  assert.deepEqual(managedBranchNames(single), ["trunk"]);
  assert.equal(branchRoleOf("trunk", single), "stable");
  assert.equal(branchRoleOf("main", single), undefined);
  assert.throws(() => branchNameForRole("beta", single), /invalid/);
  const reader = async () => {
    throw new Error("stable target must not require a branch lookup");
  };
  await assert.doesNotReject(assertOrdinaryTarget(reader, "fongap-labs/example", "trunk", single));

  const multi = {
    branch_roles: { stable: "trunk", beta: "preview", canary: "release-canary" },
  };
  assert.deepEqual(branchRolesFor(multi), ["stable", "beta", "canary"]);
  assert.equal(branchRoleOf("release-canary", multi), "canary");
  assert.throws(
    () => assertBranchReleaseVersion("release-canary", "1.2.3", false),
    /does not match/,
  );
  assert.doesNotThrow(() => assertBranchReleaseVersion(betaBranch, "2.0.0-beta.1", true));
  assert.throws(() => branchNameForRole("missing", multi), /invalid/);
  assert.throws(() => branchRolesFor({ branch_roles: { beta: "preview" } }), /invalid/);
  assert.throws(() => branchRolesFor({ branch_roles: { stable: "trunk", beta: "trunk" } }), /invalid/);
  assert.throws(() => branchRolesFor({ branch_roles: {} }), /invalid/);
  await assert.rejects(
    assertOrdinaryTarget(reader, "fongap-labs/example", "feature", multi),
    /Ordinary PR target branch is invalid/,
  );
});

test("next PR admission accepts only stable and beta and requires an existing public beta branch", async () => {
  const repository = "fongap-labs/example";
  const policy = {};
  const grants = { "fongap-labs/example": ["pr"] };
  const reader = async (path: string) => {
    if (path === `repos/${repository}`) return { full_name: repository, private: false };
    assert.equal(path, `repos/${repository}/branches/${betaBranch}`);
    return { name: betaBranch, commit: { sha: "a".repeat(40) } };
  };
  await assert.doesNotReject(
    assertOrdinaryTarget(reader, repository, betaBranch, policy, grants)
  );
  await assert.rejects(
    assertOrdinaryTarget(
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
