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
  existingDevelopmentBranch,
  resolveOrdinaryDevelopmentBranch,
} from "../scripts/branch-publication-policy.ts";
import { GithubHttpError } from "../scripts/github-api.ts";

const stableBranch = branchNameForRole("stable");
const developmentBranch = branchNameForRole("development");
const betaBranch = branchNameForRole("beta");

test("release routes require explicit, non-overlapping user-defined ranges", () => {
  const repository = "fongap-labs/delta";
  const policy = {
    branch_roles: { stable: "main", development: "dev", beta: "next" },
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

test("ordinary development selects the live development branch and never falls back on errors", async () => {
  const repository = "fongap-labs/example";
  const policy = { dev_merge_mode: "automatic" };
  const grants = {
    "fongap-labs/example": ["pr", "dev"],
    "fongap-labs/plugins": ["pr", "dev", "dev-merge-queue"],
  };
  const snapshot = (name: string) => ({
    name,
    commit: { sha: "a".repeat(40), commit: { tree: { sha: "b".repeat(40) } } },
  });
  const reader = (dev: unknown) => async (path: string) => {
    if (path.endsWith(`/${stableBranch}`)) return snapshot(stableBranch);
    assert.equal(path, `repos/${repository}/branches/${developmentBranch}`);
    if (dev instanceof Error) throw dev;
    return dev;
  };
  assert.equal(
    (
      await resolveOrdinaryDevelopmentBranch(
        reader(snapshot(developmentBranch)),
        repository,
        policy,
        grants
      )
    ).branch,
    developmentBranch
  );
  await assert.doesNotReject(
    assertOrdinaryDevelopmentTarget(
      reader(snapshot(developmentBranch)),
      repository,
      developmentBranch,
      policy,
      grants
    )
  );
  await assert.rejects(
    assertOrdinaryDevelopmentTarget(
      reader(snapshot(developmentBranch)),
      repository,
      stableBranch,
      policy,
      grants
    ),
    /Ordinary PR must target/
  );
  await assert.doesNotReject(
    assertOrdinaryDevelopmentTarget(
      reader(new GithubHttpError(404)),
      repository,
      stableBranch,
      policy,
      grants
    )
  );
  assert.equal(
    (
      await resolveOrdinaryDevelopmentBranch(
        reader(new GithubHttpError(404)),
        repository,
        policy,
        grants
      )
    ).branch,
    stableBranch
  );
  for (const value of [new GithubHttpError(403), new GithubHttpError(429), null]) {
    await assert.rejects(
      resolveOrdinaryDevelopmentBranch(reader(value), repository, policy, grants)
    );
  }
  // A missing dev branch may be answered with the default (main) branch object. It is not
  // an existing development branch and must resolve to stable even when dev is retired.
  for (const value of [snapshot(stableBranch), snapshot("wrong")]) {
    assert.equal(
      (
        await resolveOrdinaryDevelopmentBranch(reader(value), repository, policy, grants)
      ).branch,
      stableBranch
    );
    assert.equal(
      (
        await resolveOrdinaryDevelopmentBranch(reader(value), repository, policy, {
          "fongap-labs/example": ["pr"],
        })
      ).branch,
      stableBranch
    );
  }
  await assert.rejects(
      resolveOrdinaryDevelopmentBranch(reader(snapshot(developmentBranch)), repository, policy, {
      "fongap-labs/example": ["pr"],
    }),
    /Existing development branch is disabled/
  );
});

test("only a matching-named development snapshot is accepted as that branch", () => {
  const snapshot = (name: string) => ({ name, commit: { sha: "a".repeat(40) } });
  assert.equal(existingDevelopmentBranch(undefined), undefined);
  assert.equal(existingDevelopmentBranch(snapshot(stableBranch)), undefined);
  assert.equal(existingDevelopmentBranch(snapshot("wrong")), undefined);
  assert.equal(existingDevelopmentBranch(snapshot(developmentBranch))?.name, developmentBranch);
  for (const value of [
    null,
    {},
    { name: developmentBranch },
    { name: developmentBranch, commit: {} },
    { name: developmentBranch, commit: { sha: "short" } },
  ]) {
    assert.throws(() => existingDevelopmentBranch(value), /Managed branch snapshot is invalid/);
  }
});

test("release channels are independent of managed branches", () => {
  assert.doesNotThrow(() => assertBranchReleaseVersion(stableBranch, "v1.2.3", false));
  assert.doesNotThrow(() => assertBranchReleaseVersion(stableBranch, "1.2.3-beta.1", true));
  assert.doesNotThrow(() => assertBranchReleaseVersion(betaBranch, "1.2.3", false));
  assert.doesNotThrow(() => assertBranchReleaseVersion(betaBranch, "1.2.3-beta.1", true));
  for (const [branch, version, prerelease] of [
    [stableBranch, "1.2.3.4", false],
    [stableBranch, "01.2.3", false],
    [stableBranch, "1.2.3-beta.1", false],
    [stableBranch, "1.2.3", true],
    [developmentBranch, "1.2.3", false],
    [developmentBranch, "1.2.3-beta.1", false],
    [developmentBranch, "1.2.3-beta.0", true],
    [betaBranch, "1.2.3-beta.1", false],
    [betaBranch, "1.2.3-beta.0", true],
    [developmentBranch, "1.2.3-rc.1", true],
    ["topic/example", "1.2.3", false],
  ] as const) {
    assert.throws(() => assertBranchReleaseVersion(branch, version, prerelease));
  }
});

test("production and beta destinations follow the stable and beta roles", () => {
  assert.doesNotThrow(() => assertBranchDeployEnvironment(stableBranch, "production"));
  assert.doesNotThrow(() => assertBranchDeployEnvironment(betaBranch, "beta"));
  for (const [branch, environment] of [
    [stableBranch, "beta"],
    [developmentBranch, "production"],
    [betaBranch, "production"],
    [stableBranch, "staging"],
    ["other", "production"],
    [developmentBranch, ""],
  ] as const) {
    assert.throws(() => assertBranchDeployEnvironment(branch, environment));
  }
  assert.doesNotThrow(() => assertStablePublicationBranch(stableBranch));
  for (const branch of [developmentBranch, betaBranch, "topic/example", ""]) {
    assert.throws(() => assertStablePublicationBranch(branch));
  }
});

test("Beta build artifacts cannot use the formal artifact namespace", () => {
  assert.equal(branchReleaseArtifactName(stableBranch, "example"), "example");
  assert.equal(branchReleaseArtifactName(betaBranch, "example"), `${betaBranch}-beta-example`);
  assert.throws(() => branchReleaseArtifactName(stableBranch, `${betaBranch}-beta-example`));
  assert.throws(() => branchReleaseArtifactName(betaBranch, "x".repeat(128)));
});

test("actual tag and version must match the verified branch before publication", () => {
  const key = "delta";
  assert.doesNotThrow(() =>
    assertBranchReleaseTag(stableBranch, key, "1.2.3", false, "v1.2.3")
  );
  assert.doesNotThrow(() =>
    assertBranchReleaseTag(betaBranch, key, "1.2.3-beta.1", true, "v1.2.3-beta.1")
  );
  assert.doesNotThrow(() =>
    assertBranchReleaseTag(stableBranch, key, "1.2.3-beta.1", true, "v1.2.3-beta.1")
  );
  assert.doesNotThrow(() =>
    assertBranchReleaseTag(betaBranch, key, "1.2.3", false, "v1.2.3")
  );
  for (const [branch, version, prerelease, tag] of [
    [stableBranch, "1.2.3", false, "delta-v1.2.3-beta.1"],
    [betaBranch, "1.2.3-beta.1", true, "delta-v1.2.3"],
    [betaBranch, "1.2.3-beta.1", true, "delta-v1.2.3-beta.2"],
    [stableBranch, "1.2.3", false, "other-v1.2.3"],
    [stableBranch, "1.2.3-beta.1", false, "delta-v1.2.3-beta.1"],
    [developmentBranch, "1.2.3", false, "delta-v1.2.3"],
  ] as const) {
    assert.throws(() => assertBranchReleaseTag(branch, key, version, prerelease, tag));
  }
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
