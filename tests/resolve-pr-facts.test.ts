import assert from "node:assert/strict";
import { test } from "node:test";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";

const stableBranch = branchNameForRole("stable");
const betaBranch = branchNameForRole("beta");
import {
  hasManagedPullHead,
  isGovernedPullDirection,
  isManagedTransferDirection,
  isStagedTransferDirection,
  legacyNextGovernanceWake,
  pullRepositoryId,
  resolvePullDiffBaseSha,
} from "../scripts/resolve-pr-facts.ts";

const repository = "fongap-labs/app-source";

test("PR governance only attests feature branches targeting the stable role", () => {
  const valid = { base: { ref: stableBranch }, head: { ref: "fix/issue" } };
  assert.equal(isGovernedPullDirection(valid), true);
  assert.equal(isGovernedPullDirection({ base: { ref: stableBranch }, head: { ref: stableBranch } }), false);
  assert.equal(
    isGovernedPullDirection({ base: { ref: "fix/issue" }, head: { ref: stableBranch } }),
    false
  );
  assert.equal(
    isGovernedPullDirection({ base: { ref: "release" }, head: { ref: "fix/issue" } }),
    false
  );
  assert.equal(isGovernedPullDirection({ base: { ref: stableBranch }, head: {} }), false);
  assert.equal(isGovernedPullDirection(null), false);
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

test("legacy bridge notifications wake Next governance only for public same-repo PRs", () => {
  const pull = {
    state: "open",
    base: { ref: betaBranch, repo: { private: false, full_name: repository } },
    head: { ref: "fix/issue", sha: "a".repeat(40), repo: { full_name: repository } },
  };
  assert.equal(legacyNextGovernanceWake(pull, repository), true);
  assert.equal(legacyNextGovernanceWake({ ...pull, state: "closed" }, repository), false);
  assert.equal(
    legacyNextGovernanceWake({ ...pull, base: { ...pull.base, ref: stableBranch } }, repository),
    false
  );
  assert.equal(
    legacyNextGovernanceWake(
      { ...pull, base: { ...pull.base, repo: { ...pull.base.repo, private: true } } },
      repository
    ),
    false
  );
  assert.equal(
    legacyNextGovernanceWake(
      { ...pull, head: { ...pull.head, repo: { full_name: "other/fork" } } },
      repository
    ),
    false
  );
});

test("managed transfers never enter ordinary governance", () => {
  const repo = { full_name: repository };
  assert.equal(hasManagedPullHead({ head: { ref: "fix/example" } }), false);
  for (const target of [stableBranch, betaBranch]) {
    const pull = { head: { ref: betaBranch, repo }, base: { ref: target, repo } };
    assert.equal(hasManagedPullHead(pull), true);
    assert.equal(isManagedTransferDirection(pull, repository), false);
    assert.equal(isGovernedPullDirection(pull, target), false);
  }
  assert.equal(
    isGovernedPullDirection({ head: { ref: "fix/example" }, base: { ref: betaBranch } }, betaBranch),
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
    assert.equal(isGovernedPullDirection(candidate), false);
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
