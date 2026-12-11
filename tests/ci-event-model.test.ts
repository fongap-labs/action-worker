import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CiEventInput,
  ciEventOutputLines,
  normalizeCiEvent,
} from "../scripts/ci-event-model.ts";
import { gateContextsForBranch, loadGateContract } from "../scripts/governance-gate-contract.ts";

const contract = loadGateContract();
const repository = "fongap-labs/plugins";
const base = "a".repeat(40);
const head = "b".repeat(40);
const combined = "c".repeat(40);
const policy = "d".repeat(40);
const queueRef = `refs/heads/gh-readonly-queue/dev/pr-638-${base}`;

function pullRequest(branch: string): CiEventInput {
  return {
    eventName: "pull_request",
    payload: {
      repository: { full_name: repository },
      pull_request: {
        base: { ref: branch, sha: base, repo: { full_name: repository } },
        head: { sha: head },
      },
    },
    repository,
    ref: "refs/pull/7/merge",
    sha: combined,
    policyRevision: policy,
  };
}

function mergeGroup(
  group: Record<string, unknown> = {},
  input: Partial<CiEventInput> = {},
  action = "checks_requested"
): CiEventInput {
  return {
    eventName: "merge_group",
    payload: {
      action,
      repository: { full_name: repository },
      merge_group: {
        head_sha: combined,
        head_ref: queueRef,
        base_sha: base,
        base_ref: "refs/heads/dev",
        head_commit: { id: combined },
        ...group,
      },
    },
    repository,
    ref: queueRef,
    sha: combined,
    policyRevision: policy,
    ...input,
  };
}

function push(ref: string): CiEventInput {
  return {
    eventName: "push",
    payload: { repository: { full_name: repository }, ref, before: base, after: head },
    repository,
    ref,
    sha: head,
    policyRevision: policy,
  };
}

test("pull requests to every active branch share one event model", () => {
  for (const branch of ["main", "dev", "next"] as const) {
    assert.deepEqual(normalizeCiEvent(pullRequest(branch), contract), {
      repository,
      event_type: "pull_request",
      target_branch: branch,
      base_sha: base,
      head_sha: head,
      validation_sha: combined,
      validation_scope: "pull-request-merge",
      policy_revision: policy,
      check_context: gateContextsForBranch(contract, branch).merge_validation,
    });
  }
});

test("merge groups validate the combined queue commit without a pull request object", () => {
  const event = normalizeCiEvent(mergeGroup(), contract);
  const context = gateContextsForBranch(contract, "dev").merge_validation;
  assert.deepEqual(event, {
    repository,
    event_type: "merge_group",
    target_branch: "dev",
    base_sha: base,
    head_sha: combined,
    validation_sha: combined,
    validation_scope: "merge-group",
    policy_revision: policy,
    check_context: context,
  });
  assert.deepEqual(ciEventOutputLines(event), [
    `repository=${repository}`,
    "event_type=merge_group",
    "target_branch=dev",
    `base_sha=${base}`,
    `head_sha=${combined}`,
    `validation_sha=${combined}`,
    "validation_scope=merge-group",
    `policy_revision=${policy}`,
    `check_context=${context}`,
  ]);
});

test("merge groups with inconsistent queue refs or commits are rejected", () => {
  const legacyQueueRef = `refs/heads/gh-readonly-queue/legacy/v1/pr-1-${base}`;
  const cases: CiEventInput[] = [
    mergeGroup({ head_ref: "refs/heads/feature/topic" }, { ref: "refs/heads/feature/topic" }),
    mergeGroup({ head_ref: legacyQueueRef }, { ref: legacyQueueRef }),
    mergeGroup({ base_ref: "refs/heads/main" }),
    mergeGroup({ head_commit: { id: head } }),
    mergeGroup({ head_commit: null }),
    mergeGroup({}, { ref: "refs/heads/dev" }),
    mergeGroup({}, { sha: head }),
    mergeGroup({}, { repository: "fongap-labs/delta" }),
    mergeGroup({}, {}, "destroyed"),
  ];
  for (const input of cases) {
    assert.throws(() => normalizeCiEvent(input, contract), /Untrusted CI event/);
  }
});

test("unauthorized targets and temporary refs are never treated as active branches", () => {
  for (const input of [
    pullRequest("legacy/v1"),
    pullRequest("feature/topic"),
    push(queueRef),
    push("refs/heads/legacy/v1"),
    push("refs/tags/v1.0.0"),
  ]) {
    assert.throws(() => normalizeCiEvent(input, contract), /Untrusted CI event/);
  }
});

test("push events validate the exact pushed branch commit", () => {
  assert.equal(normalizeCiEvent(push("refs/heads/main"), contract).validation_scope, "branch-push");
  assert.throws(
    () => normalizeCiEvent({ ...push("refs/heads/main"), sha: combined }, contract),
    /Untrusted CI event/
  );
});

test("non-validation events fail closed", () => {
  assert.throws(
    () => normalizeCiEvent({ ...push("refs/heads/main"), eventName: "workflow_run" }, contract),
    /Untrusted CI event/
  );
});
