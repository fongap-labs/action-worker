import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hasVerifiedCiEvidence } from "../scripts/ci-evidence.ts";
import { mergeGroupCiScopeDescription } from "../scripts/ci-scope-receipt.ts";
import { parseMergeGroupCiRequest, verifyLiveMergeGroup } from "../scripts/merge-group-ci.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { resolveCiSuccessDescription } from "../scripts/write-commit-status.ts";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/plugins";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const prHeadSha = "c".repeat(40);
const developmentBranch = branchNameForRole("development");
const stableBranch = branchNameForRole("stable");
const headRef = `refs/heads/gh-readonly-queue/${developmentBranch}/pr-638-${prHeadSha}`;
const refPath = `repos/${repository}/git/ref/heads/gh-readonly-queue/${developmentBranch}/pr-638-${prHeadSha}`;
const commitPath = `repos/${repository}/git/commits/${headSha}`;
const payload = {
  schema_version: "1",
  request_id: "queue-1-42-1",
  repository,
  target_branch: developmentBranch,
  head_ref: headRef,
  head_sha: headSha,
  merge_group_base_sha: baseSha,
};

function reader(responses: Map<string, unknown>) {
  return {
    get: async (path: string): Promise<unknown> => {
      if (!responses.has(path)) throw new CliError(`gh: Not Found (HTTP 404) ${path}`, 1);
      const value = responses.get(path);
      return typeof value === "function" ? (value as () => unknown)() : value;
    },
  };
}

function liveQueue(overrides: { ref?: unknown; commit?: unknown } = {}) {
  return new Map<string, unknown>([
    [refPath, overrides.ref ?? { ref: headRef, object: { type: "commit", sha: headSha } }],
    [commitPath, overrides.commit ?? { sha: headSha, parents: [{ sha: baseSha }] }],
  ]);
}

test("merge group CI requests bind repository, queue ref, base and combined commit", () => {
  assert.deepEqual(parseMergeGroupCiRequest(payload), {
    repository,
    targetBranch: "dev",
    headRef,
    baseSha,
    headSha,
    requestId: "queue-1-42-1",
  });
  assert.equal(
    parseMergeGroupCiRequest({
      ...payload,
      target_branch: "next",
      head_ref: `refs/heads/gh-readonly-queue/next/pr-9-${prHeadSha}`,
    }).targetBranch,
    "next"
  );
  for (const changed of [
    { ...payload, schema_version: "2" },
    { ...payload, target_branch: stableBranch },
    { ...payload, head_ref: "refs/heads/feature/x" },
    { ...payload, head_ref: `refs/heads/gh-readonly-queue/release/pr-638-${prHeadSha}` },
    { ...payload, head_sha: baseSha },
    { ...payload, merge_group_base_sha: "abc" },
    { ...payload, repository: "fongap-labs/.." },
    { ...payload, request_id: "" },
    null,
  ]) {
    assert.throws(() => parseMergeGroupCiRequest(changed), CliError);
  }
});

test("merge group CI runs only while the queue still points at the combined commit", async () => {
  const request = parseMergeGroupCiRequest(payload);
  assert.equal(await verifyLiveMergeGroup(reader(liveQueue()), request), true);
  // A later entry of a multi-PR queue is built on the previous entry, not on the branch tip.
  const previousEntry = "d".repeat(40);
  assert.equal(
    await verifyLiveMergeGroup(
      reader(liveQueue({ commit: { sha: headSha, parents: [{ sha: previousEntry }] } })),
      parseMergeGroupCiRequest({ ...payload, merge_group_base_sha: previousEntry })
    ),
    true
  );
  const removed = liveQueue();
  removed.delete(refPath);
  let reads = 0;
  const rebuiltDuringRead = () => {
    reads += 1;
    return {
      ref: headRef,
      object: { type: "commit", sha: reads === 1 ? headSha : "e".repeat(40) },
    };
  };
  for (const responses of [
    removed,
    liveQueue({ ref: { ref: headRef, object: { type: "commit", sha: "e".repeat(40) } } }),
    liveQueue({ ref: { ref: headRef, object: { type: "tag", sha: headSha } } }),
    liveQueue({ commit: { sha: headSha, parents: [{ sha: "f".repeat(40) }] } }),
    liveQueue({ commit: { sha: headSha, parents: [] } }),
    liveQueue({ ref: rebuiltDuringRead }),
  ]) {
    assert.equal(await verifyLiveMergeGroup(reader(responses), request), false);
  }
  await assert.rejects(
    verifyLiveMergeGroup(
      {
        get: async () => {
          throw new CliError("gh: Server Error (HTTP 500)", 1);
        },
      },
      request
    )
  );
});

test("merge gate on a queue commit carries the same queue scope as its CI Evidence", () => {
  const env = {
    AW_CI_SCOPE_MERGE_GROUP_REF: headRef,
    AW_CI_SCOPE_PR_NUMBER: "0",
    AW_CI_SCOPE_BRANCH: "dev",
    AW_CI_SCOPE_BASE_SHA: baseSha,
  };
  const expected = mergeGroupCiScopeDescription({
    repository,
    targetBranch: "dev",
    headRef,
    baseSha,
    headSha,
  });
  for (const context of ["Dev CI Evidence", "validate-merge-dev"]) {
    assert.equal(
      resolveCiSuccessDescription(repository, headSha, context, "passed", env),
      expected
    );
  }
  assert.throws(
    () => resolveCiSuccessDescription(repository, headSha, "validate-merge", "passed", env),
    CliError
  );
  assert.throws(
    () =>
      resolveCiSuccessDescription(repository, headSha, "validate-merge-dev", "passed", {
        ...env,
        AW_CI_SCOPE_PR_NUMBER: "638",
      }),
    CliError
  );
  // PR and branch gates keep their own receipts; only queue commits get the queue scope.
  assert.equal(
    resolveCiSuccessDescription(repository, headSha, "validate-merge-dev", "receipt", {}),
    "receipt"
  );
});

test("queue-scoped CI Evidence never verifies as branch or PR CI evidence", async () => {
  const targetRepository = "fongap/example";
  const targetSha = "a".repeat(40);
  const run = {
    id: 42,
    repository: { full_name: "fongap-labs/action-worker" },
    path: ".github/workflows/central-ci-dispatch.yml",
    head_branch: "main",
    status: "completed",
    conclusion: "success",
    run_started_at: "2026-10-02T13:10:15Z",
    updated_at: "2026-10-02T13:11:57Z",
  };
  const evidence = (description: string) =>
    attestFixtureStatuses(
      {
        statuses: [
          {
            context: "CI Evidence",
            state: "success",
            description,
            target_url: "https://github.com/fongap-labs/action-worker/actions/runs/42",
            created_at: "2026-10-02T13:11:43Z",
          },
        ],
      },
      targetRepository,
      targetSha
    );
  const runs = { get: async () => run };
  const options = { targetRepository, targetSha, retryDelayMs: 0, runAttempts: 1 };
  assert.equal(await hasVerifiedCiEvidence(runs, evidence("Central CI passed"), options), true);
  const queue = mergeGroupCiScopeDescription({
    repository: targetRepository,
    targetBranch: stableBranch,
    headRef: `refs/heads/gh-readonly-queue/${stableBranch}/pr-7-${"c".repeat(40)}`,
    baseSha: "b".repeat(40),
    headSha: targetSha,
  });
  assert.equal(await hasVerifiedCiEvidence(runs, evidence(queue), options), false);
});

test("central CI validates a merge group without release, deploy or PR evidence reuse", () => {
  const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.match(
    workflow,
    /types: \[run-central-ci, run-central-ci-ref, run-central-ci-merge-group\]/
  );
  const prepare = workflow.slice(
    workflow.indexOf("  prepare:"),
    workflow.indexOf("  native-private-pilot:")
  );
  assert.match(
    prepare,
    /id: queue_facts\n\s+if: github\.event\.action == 'run-central-ci-merge-group'/
  );
  assert.match(prepare, /run: node scripts\/merge-group-ci\.ts/);
  assert.match(
    prepare,
    /Require a public repository for queued commit CI[\s\S]*?run: test "\$IS_PRIVATE" = "false"/
  );
  assert.match(
    prepare,
    /merge_group_ref: \$\{\{ steps\.queue_facts\.outputs\.merge_group_ref \|\| '' \}\}/
  );
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(
    finalize,
    /AW_CI_SCOPE_MERGE_GROUP_REF: \$\{\{ needs\.prepare\.outputs\.merge_group_ref \}\}/
  );
  assert.match(finalize, /no verdict for the stale queue commit\./);
  assert.match(finalize, /gate=merge_validation/);
  // Only the merge executor may release a green queue gate, after rechecking the PR approval.
  assert.match(
    finalize,
    /if \[\[ "\$state" == "success" \]\]; then\n\s+echo "Queue gate is left to the merge executor\."\n\s+else\n\s+node scripts\/write-commit-status\.ts "\$REPOSITORY" "\$HEAD_SHA" "\$state" \\\n\s+"\$gate"/
  );
  for (const name of [
    "Classify failed CI evidence",
    "Dispatch asynchronous CI follow-ups",
    "Send CI follow-up event",
  ]) {
    const start = finalize.indexOf(`- name: ${name}`);
    assert.notEqual(start, -1, name);
    const step = finalize.slice(start, finalize.indexOf("- name:", start + 1));
    assert.match(step, /needs\.prepare\.outputs\.merge_group_ref == ''/, name);
  }
  const failure = workflow.slice(workflow.indexOf("  prepare-failure:"));
  assert.match(failure, /github\.event\.action == 'run-central-ci-merge-group'/);
  assert.match(failure, /MERGE_GROUP_REF: \$\{\{ needs\.prepare\.outputs\.merge_group_ref \}\}/);
  assert.match(failure, /gate=merge_validation/);
});
