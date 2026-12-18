import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertOrdinaryTarget,
  defaultBranch,
  repositoryBranches,
  supportsChannel,
} from "../scripts/branch-publication-policy.ts";

const repository = "fongap-labs/app-source";
const stableBranch = defaultBranch(repository);
const betaBranch = repositoryBranches(repository).find((record) =>
  supportsChannel(repository, record.branch, "beta")
)!.branch;
import {
  hasManagedPullHead,
  isGovernedPullDirection,
  isManagedTransferDirection,
  isStagedTransferDirection,
  pullAllowsFacts,
  pullRepositoryId,
  resolvePullDiffBaseSha,
} from "../scripts/resolve-pr-facts.ts";

test("PR governance only attests feature branches targeting the stable role", () => {
  const valid = { base: { ref: stableBranch }, head: { ref: "fix/issue" } };
  assert.equal(isGovernedPullDirection(valid, repository, stableBranch), true);
  assert.equal(
    isGovernedPullDirection(
      { base: { ref: stableBranch }, head: { ref: stableBranch } },
      repository,
      stableBranch
    ),
    false
  );
  assert.equal(
    isGovernedPullDirection(
      { base: { ref: "fix/issue" }, head: { ref: stableBranch } },
      repository,
      stableBranch
    ),
    false
  );
  assert.equal(
    isGovernedPullDirection(
      { base: { ref: "release" }, head: { ref: "fix/issue" } },
      repository,
      stableBranch
    ),
    false
  );
  assert.equal(
    isGovernedPullDirection({ base: { ref: stableBranch }, head: {} }, repository, stableBranch),
    false
  );
  assert.equal(isGovernedPullDirection(null, repository, stableBranch), false);
});

test("repository identity is read from PR repository metadata without extra requests", () => {
  assert.equal(
    pullRepositoryId({ base: { repo: { id: 1810 } }, head: { repo: { full_name: repository } } }),
    1810
  );
  assert.equal(pullRepositoryId({ head: { repo: { id: 42 } } }), 42);
  assert.equal(pullRepositoryId({ base: { repo: { id: "42" } } }), undefined);
  assert.equal(pullRepositoryId({ base: { repo: { id: 0 } } }), undefined);
  assert.equal(pullRepositoryId(null), undefined);
});

test("PR scope keeps the reviewed base when stable moves before CI dispatch", () => {
  const pullBase = {
    ref: stableBranch,
    sha: "5a6e1ff12a0f96116ba5927217e5b499afc9020d",
    repo: { full_name: repository },
  };
  assert.equal(
    resolvePullDiffBaseSha(pullBase, repository),
    "5a6e1ff12a0f96116ba5927217e5b499afc9020d"
  );
});

test("PR diff base rejects a different repository", () => {
  assert.throws(
    () =>
      resolvePullDiffBaseSha(
        { ref: stableBranch, sha: "a".repeat(40), repo: { full_name: "other/project" } },
        repository
      ),
    /base repository does not match/
  );
});

test("PR diff base rejects an invalid SHA", () => {
  assert.throws(
    () => resolvePullDiffBaseSha({ ref: stableBranch, repo: { full_name: repository } }, repository),
    /diff base SHA is invalid/
  );
});

test("beta-capable branches are ordinary targets instead of a legacy wake path", async () => {
  const pull = {
    state: "open",
    base: { ref: betaBranch, repo: { private: false, full_name: repository } },
    head: { ref: "fix/issue", sha: "a".repeat(40), repo: { full_name: repository } },
  };
  assert.equal(isGovernedPullDirection(pull, repository, betaBranch), true);
  assert.equal(pullAllowsFacts(pull, false), true);
  assert.equal(pullAllowsFacts({ ...pull, state: "closed" }, false), false);
  assert.equal(
    isGovernedPullDirection(
      { ...pull, base: { ...pull.base, ref: stableBranch } },
      repository,
      betaBranch
    ),
    false
  );
  const reader = (isPrivate: boolean) => async (path: string): Promise<unknown> => {
    if (path === `repos/${repository}`) return { full_name: repository, private: isPrivate };
    return { name: betaBranch, commit: { sha: "b".repeat(40) } };
  };
  await assert.doesNotReject(assertOrdinaryTarget(reader(false), repository, betaBranch));
  await assert.rejects(
    assertOrdinaryTarget(reader(true), repository, betaBranch),
    /public governed branch/
  );
});

test("managed transfers never enter ordinary governance", () => {
  const repo = { full_name: repository };
  assert.equal(hasManagedPullHead({ head: { ref: "fix/example" } }), false);
  for (const target of [stableBranch, betaBranch]) {
    const pull = { head: { ref: betaBranch, repo }, base: { ref: target, repo } };
    assert.equal(hasManagedPullHead(pull), true);
    assert.equal(isGovernedPullDirection(pull, repository, target), false);
  }
  // Distinct governed branches form a managed transfer; the same branch does not.
  assert.equal(
    isManagedTransferDirection(
      { head: { ref: betaBranch, repo }, base: { ref: stableBranch, repo } },
      repository
    ),
    true
  );
  assert.equal(
    isManagedTransferDirection(
      { head: { ref: stableBranch, repo }, base: { ref: stableBranch, repo } },
      repository
    ),
    false
  );
  assert.equal(
    isGovernedPullDirection(
      { head: { ref: "fix/example" }, base: { ref: betaBranch } },
      repository,
      betaBranch
    ),
    true
  );
});

test("the complete staging namespace is reserved and cannot enter ordinary PR governance", () => {
  const repo = { full_name: repository };
  const pull = {
    state: "open",
    head: { ref: `aw-transfer/${stableBranch}/103/42`, repo },
    base: { ref: stableBranch, repo },
  };
  assert.equal(
    isStagedTransferDirection(pull, repository),
    false,
    "no managed transfer pair exists without a second managed branch"
  );
  assert.equal(isManagedTransferDirection(pull, repository), false);
  for (const ref of [
    "aw-transfer",
    "aw-transfer/invalid",
    pull.head.ref,
    "gh-readonly-queue",
    `gh-readonly-queue/${stableBranch}/pr-7-example`,
  ]) {
    const candidate = { ...pull, head: { ...pull.head, ref } };
    assert.equal(hasManagedPullHead(candidate), true);
    assert.equal(isGovernedPullDirection(candidate, repository, stableBranch), false);
  }
  assert.equal(
    isStagedTransferDirection({ ...pull, base: { ref: stableBranch, repo } }, repository),
    false
  );
  assert.equal(
    isStagedTransferDirection(
      { ...pull, head: { ...pull.head, repo: { full_name: "other/fork" } } },
      repository
    ),
    false
  );
});
