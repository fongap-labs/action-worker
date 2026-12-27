import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { hasVerifiedCiEvidence } from "../scripts/ci-evidence.ts";
import { mergeGroupCiScopeDescription } from "../scripts/ci-scope-receipt.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { resolveCiSuccessDescription } from "../scripts/write-commit-status.ts";
import {
  defaultBranch,
  repositoryBranches,
  supportsChannel,
} from "../scripts/branch-publication-policy.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/ai-gateway";
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const prHeadSha = "c".repeat(40);
const stableBranch = defaultBranch(repository);
const betaBranch = repositoryBranches(repository).find((record) =>
  supportsChannel(repository, record.branch, "beta")
)!.branch;
const headRef = `refs/heads/gh-readonly-queue/${betaBranch}/pr-638-${prHeadSha}`;
test("merge gate on a queue commit carries the same queue scope as its CI Evidence", () => {
  const env = {
    AW_CI_SCOPE_MERGE_GROUP_REF: headRef,
    AW_CI_SCOPE_PR_NUMBER: "0",
    AW_CI_SCOPE_BRANCH: betaBranch,
    AW_CI_SCOPE_BASE_SHA: baseSha,
  };
  const expected = mergeGroupCiScopeDescription({
    repository,
    targetBranch: betaBranch,
    headRef,
    baseSha,
    headSha,
  });
  for (const context of ["Next CI Evidence", "validate-merge-next"]) {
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
      resolveCiSuccessDescription(repository, headSha, "validate-merge-next", "passed", {
        ...env,
        AW_CI_SCOPE_PR_NUMBER: "638",
      }),
    CliError
  );
  // PR and branch gates keep their own receipts; only queue commits get the queue scope.
  assert.equal(
    resolveCiSuccessDescription(repository, headSha, "validate-merge-next", "receipt", {}),
    "receipt"
  );
});

test("queue-scoped CI Evidence never verifies as branch or PR CI evidence", async () => {
  const targetRepository = "fongap-labs/ai-gateway";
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
  assert.match(prepare, /aw-engine" merge-group-ci/);
  assert.match(
    prepare,
    /Require a public repository for queued commit CI[\s\S]*?run: test "\$IS_PRIVATE" = "false"/
  );
  assert.doesNotMatch(workflow, /needs\.prepare\.outputs\.merge_group_ref/);
  assert.match(prepare, /queue_verified: .*steps\.queue_facts\.outcome == 'success'/);
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(
    finalize,
    /Mint queued commit verdict read token\s+if: github\.event\.action == 'run-central-ci-merge-group'/
  );
  assert.match(finalize, /AW_CI_SCOPE_MERGE_GROUP_REF=.*client_payload\.head_ref.*GITHUB_EVENT_PATH/);
  assert.match(finalize, /export AW_CI_SCOPE_MERGE_GROUP_REF/);
  assert.match(finalize, /no verdict for the stale queue commit\./);
  // A queue commit that actually merged keeps its verdict: GitHub deletes the queue ref on
  // merge, so the publish step distinguishes a landed commit from a rebuilt queue entry.
  assert.match(
    finalize,
    /merged_pulls="\$\(GH_TOKEN="\$QUEUE_READ_TOKEN" gh api "repos\/\$REPOSITORY\/commits\/\$HEAD_SHA\/pulls"/
  );
  assert.match(finalize, /any\(\.\[\]\?; \.merge_commit_sha == \$sha/);
  // The queue gate is published only while the queue still holds the commit; a landed or
  // ordinary branch run publishes CI Evidence alone.
  assert.match(
    finalize,
    /queue_gate=false[\s\S]*?if .*CI_ACTION.*run-central-ci-merge-group/
  );
  assert.match(finalize, /if \[\[ "\$queue_head" == "\$HEAD_SHA" \]\]; then\n\s+queue_gate=true/);
  assert.match(
    finalize,
    /if \[\[ "\$queue_gate" == "true" \]\]; then\n\s+# The queue's required gate/
  );
  assert.match(finalize, /gate=merge_validation/);
  // A green queue gate is released only after central CI re-verifies PR approval and evidence.
  assert.match(
    finalize,
    /if \[\[ "\$state" == "success" \]\]; then\n\s+set \+e\n\s+if \[\[ "\$AW_QUEUE_GATE_CONTROL_OUTCOME" == "success" \]\]; then\n\s+AW_GLOBAL_CONTROL_READ_TOKEN="\$queue_gate_control_token" AW_GLOBAL_CONTROL_RECEIPT="\$queue_gate_control_receipt" node scripts\/publish-merge-group-gate\.ts\n\s+gate_code=\$\?\n\s+else[\s\S]*?gate_code=77\n\s+fi\n\s+set -e/
  );
  assert.match(finalize, /publish-merge-group-gate\.ts/);
  assert.match(finalize, /Merge group gate publication failed/);
  assert.doesNotMatch(finalize, /Queue gate is left to the merge executor/);
  for (const name of [
    "Classify failed CI evidence",
    "Dispatch asynchronous CI follow-ups",
    "Send CI follow-up event",
  ]) {
    const start = finalize.indexOf(`- name: ${name}`);
    assert.notEqual(start, -1, name);
    const step = finalize.slice(start, finalize.indexOf("- name:", start + 1));
    assert.match(step, /github\.event\.action != 'run-central-ci-merge-group'/, name);
  }
  const failure = workflow.slice(workflow.indexOf("  prepare-failure:"));
  assert.match(failure, /github\.event\.action == 'run-central-ci-merge-group'/);
  assert.match(failure, /"\$QUEUE_VERIFIED" == "true" .*exit 0/);
  assert.match(failure, /MERGE_GROUP_REF=.*client_payload\.head_ref.*GITHUB_EVENT_PATH/);
  assert.match(failure, /gate=merge_validation/);
});

test("merge-group routing survives a dropped masked queue output", () => {
  const parsed = parse(readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8")) as {
    jobs: Record<
      string,
      {
        outputs?: Record<string, unknown>;
        steps?: Array<{
          id?: string;
          name?: string;
          if?: string;
          env?: Record<string, unknown>;
          run?: string;
        }>;
      }
    >;
  };
  const prepare = parsed.jobs.prepare;
  const finalize = parsed.jobs.finalize;
  const prepareFailure = parsed.jobs["prepare-failure"];
  assert.ok(prepare && finalize && prepareFailure);

  // Simulate Actions omitting an output because its value contains a masked SHA.
  const availableOutputs = { ...prepare.outputs, merge_group_ref: undefined };
  assert.equal(availableOutputs.merge_group_ref, undefined);
  assert.equal(prepare.outputs?.merge_group_ref, undefined);

  const publish = finalize.steps?.find((step) => step.id === "ci_publish");
  assert.ok(publish);
  assert.equal(publish.env?.CI_ACTION, "${{ github.event.action }}");
  assert.match(publish.run ?? "", /CI_ACTION.*run-central-ci-merge-group/);
  assert.match(publish.run ?? "", /client_payload\.head_ref.*GITHUB_EVENT_PATH/);
  assert.doesNotMatch(JSON.stringify(finalize), /needs\.prepare\.outputs\.merge_group_ref/);

  const failure = prepareFailure.steps?.find((step) => step.id === "prepare_publish");
  assert.ok(failure);
  assert.equal(failure.env?.CI_ACTION, "${{ github.event.action }}");
  assert.equal(failure.env?.QUEUE_VERIFIED, "${{ needs.prepare.outputs.queue_verified }}");
  assert.match(failure.run ?? "", /client_payload\.head_ref.*GITHUB_EVENT_PATH/);

  const eventPath = join(mkdtempSync(join(tmpdir(), "merge-group-routing-")), "event.json");
  try {
    const expectedRef = `refs/heads/gh-readonly-queue/${stableBranch}/pr-638-${prHeadSha}`;
    writeFileSync(eventPath, JSON.stringify({ client_payload: { head_ref: expectedRef } }));
    for (const step of [publish, failure]) {
      const readRef = step.run?.split("\n").find((line) =>
        line.includes('MERGE_GROUP_REF="$(jq -er')
      );
      assert.ok(readRef);
      const outputVariable = readRef.split("=", 1)[0]?.trim();
      assert.ok(outputVariable);
      const result = spawnSync("bash", ["-c", `${readRef}\nprintf '%s' "$${outputVariable}"`], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_PATH: eventPath },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expectedRef);
    }
  } finally {
    rmSync(join(eventPath, ".."), { recursive: true, force: true });
  }
});
