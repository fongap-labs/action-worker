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
  fetchPullFacts,
  hasManagedPullHead,
  isGovernedPullDirection,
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

test("direct PR facts defer only an exact live public managed DSH draft", async () => {
  const repository = "fongap-labs/delta";
  const branch = defaultBranch(repository);
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const repo = { full_name: repository, private: false };
  const pull = {
    number: 577, state: "open", draft: true, title: "chore(deps): update DSH",
    user: { login: "fongap-ops[bot]", type: "Bot" }, author_association: "CONTRIBUTOR",
    base: { ref: branch, sha: baseSha, repo },
    head: { ref: "automation/dsh-upgrade-0.4.0-rc.2-29eacede0b60", sha: headSha, repo },
  };
  async function facts(candidate: typeof pull, expected = headSha) {
    return await fetchPullFacts(repository, "577", "fixture", false, branch, expected, async path => {
      if (path === `repos/${repository}/pulls/577`) return candidate;
      if (path.startsWith(`repos/${repository}/contents/`)) return {};
      throw Error(`unexpected read: ${path}`);
    });
  }
  assert.equal((await facts(pull)).waitingDshNativeValidation, true);
  assert.equal((await facts(pull)).authorLogin, "fongap-ops[bot]");
  assert.equal((await facts(pull)).authorType, "Bot");
  assert.equal((await facts({ ...pull, user: { login: "dependabot[bot]", type: "Bot" } })).authorLogin, "dependabot[bot]");
  assert.equal((await facts(pull, "c".repeat(40))).waitingDshNativeValidation, false);
  assert.equal((await facts({...pull, draft: false})).waitingDshNativeValidation, false);
  assert.equal((await facts({...pull, head: {...pull.head, ref: "fix/ordinary"}})).waitingDshNativeValidation, false);
  assert.equal((await facts({...pull, user: {...pull.user, login: "other[bot]"}})).waitingDshNativeValidation, false);
  assert.equal((await facts({...pull, base: {...pull.base, repo: {...repo, private: true}}})).waitingDshNativeValidation, false);
  assert.equal((await facts({...pull, head: {...pull.head, repo: {...repo, full_name: "external/fork"}}})).waitingDshNativeValidation, false);
});
