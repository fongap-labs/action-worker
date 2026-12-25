import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertBetaProducer,
  betaReleaseCandidate,
  betaReleaseEnabled,
  formalTagProtection,
  protectsFormalTags,
  readBetaReleasePolicy,
  verifyBetaReleaseSource,
} from "../scripts/beta-release-authorization.ts";
import { defaultBranch, repositoryBranches } from "../scripts/branch-publication-policy.ts";

const repository = "fongap-labs/delta";
const control = "fongap-labs/action-worker";
const grants = { [repository]: ["pr", "release-source", "release-target"] };
const stableBranch = defaultBranch(control);
const betaBranch = (repositoryBranches(repository).find((record) => !record.isDefault && record.channels.includes("beta")) ?? repositoryBranches(repository).find((record) => record.channels.includes("beta")))!.branch;

test("Beta publication uses existing grants; closed policy denies before source reads", async () => {
  assert.equal(betaReleaseEnabled(readBetaReleasePolicy(), repository, grants, control), true);
  const closed = { schema_version: 1, mode: "closed" };
  const disabled = "fongap-labs/external-vault";
  const disabledGrants = { [disabled]: ["pr", "release-source", "release-target"] };
  assert.equal(
    betaReleaseEnabled(closed, disabled, disabledGrants, control),
    false
  );
  assert.equal(
    protectsFormalTags(
      formalTagProtection(readBetaReleasePolicy(), disabled, disabledGrants, control),
      disabled
    ),
    true
  );
  await assert.rejects(
    verifyBetaReleaseSource(
      {
        async get() {
          return assert.fail("disabled policy must not read target");
        },
      },
      repository,
      "a".repeat(40),
      control,
      closed,
      grants
    ),
    /disabled/
  );
});

test("Beta producer must be the exact completed central manual build", () => {
  const request = {
    source_repository: repository,
    source_branch: betaBranch,
    artifact_repository: control,
    artifact_run_id: 123,
    request_id: "release-build-123-1",
  };
  const run = {
    id: 123,
    repository: { full_name: control },
    path: ".github/workflows/release-app.yml",
    event: "workflow_dispatch",
    head_branch: stableBranch,
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
  };
  assert.doesNotThrow(() => assertBetaProducer(request, run, control));
  for (const invalid of [
    { head_branch: betaBranch === stableBranch ? `${stableBranch}-other` : betaBranch },
    { run_attempt: 2 },
    { path: ".github/workflows/ci.yml" },
    { event: "repository_dispatch" },
    { conclusion: "failure" },
  ]) {
    assert.throws(() => assertBetaProducer(request, { ...run, ...invalid }, control));
  }
});

test("formal tag protection permits only the formal App to bypass", () => {
  const rule = {
    target: "tag",
    enforcement: "active",
    conditions: { ref_name: { include: ["refs/tags/**"], exclude: ["refs/tags/v*-beta.*", "refs/tags/*-v*-beta.*"] } },
    bypass_actors: [{ actor_type: "Integration", actor_id: 5609149, bypass_mode: "always" }],
    rules: ["creation", "update", "deletion"].map((type) => ({ type })),
  };
  const tagRepository = "fongap-labs/action-worker";
  assert.equal(protectsFormalTags(rule, tagRepository), true);
  assert.equal(protectsFormalTags({ ...rule, enforcement: "disabled" }, tagRepository), false);
  assert.equal(protectsFormalTags({ ...rule, bypass_actors: [] }, tagRepository), false);
  assert.equal(protectsFormalTags({ ...rule, rules: rule.rules.slice(1) }, tagRepository), false);
});

test("Beta preparation derives candidates from existing grants without enabling publication", () => {
  const prepare = { schema_version: 1, mode: "prepare" };
  const automatic = { schema_version: 1, mode: "automatic" };
  const closed = { schema_version: 1, mode: "closed" };
  assert.equal(betaReleaseCandidate(repository, grants, control), true);
  assert.equal(betaReleaseEnabled(prepare, repository, grants, control), false);
  assert.equal(betaReleaseEnabled(automatic, repository, grants, control), true);
  assert.equal(betaReleaseEnabled(closed, repository, grants, control), false);
  assert.equal(
    protectsFormalTags(formalTagProtection(prepare, repository, grants, control), repository),
    true
  );
  assert.equal(formalTagProtection(closed, repository, grants, control), undefined);
  const sourceOnly = { [repository]: ["pr", "release-source"] };
  assert.equal(betaReleaseEnabled(automatic, repository, sourceOnly, control), false);
  const target = "fongap-labs/release-vault";
  const routed = { ...sourceOnly, [target]: grants[repository] };
  assert.equal(betaReleaseEnabled(automatic, repository, routed, control, target), true);
  assert.equal(betaReleaseEnabled(closed, repository, routed, control, target), false);
  assert.equal(
    betaReleaseEnabled(automatic, repository, routed, control, "fongap-labs/ungranted"),
    false
  );
  assert.equal(formalTagProtection(prepare, repository, sourceOnly, control), undefined);
  assert.equal(betaReleaseCandidate(control, { [control]: grants[repository] }, control), false);
  const next = "fongap-labs/new-repository";
  const expanded = { ...grants, [next]: grants[repository] };
  assert.equal(betaReleaseEnabled(automatic, next, expanded, control), true);
  assert.equal(
    protectsFormalTags(formalTagProtection(prepare, next, expanded, control), next),
    true
  );
  assert.throws(() =>
    betaReleaseEnabled({ schema_version: 1, repositories: [] }, repository, grants, control)
  );
});
