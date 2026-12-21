import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { isCurrentCentralRun, isReusableStatusRun } from "../scripts/central-ci-dedupe.ts";

test("private CI poller is scheduled only on the Action Worker default branch", async () => {
  const source = await readFile(".github/workflows/private-ci-poller.yml", "utf8");
  const workflow = parse(source) as {
    on?: { schedule?: Array<{ cron?: string }>; workflow_dispatch?: { inputs?: Record<string, unknown> } };
    permissions?: Record<string, unknown>;
    jobs?: Record<string, { if?: string; steps?: Array<{ run?: string; env?: Record<string, unknown> }> }>;
  };
  assert.equal(workflow.on?.schedule?.[0]?.cron, "7/5 * * * *");
  assert.ok(workflow.on?.workflow_dispatch?.inputs);
  for (const input of ["repository", "pr_number", "base_sha", "head_sha", "target_branch", "force"]) {
    assert.ok(workflow.on?.workflow_dispatch?.inputs?.[input], input);
  }
  assert.match(workflow.jobs?.poll?.if ?? "", /github\.event\.repository\.default_branch/);
  const run = workflow.jobs?.poll?.steps?.find((step) => step.run?.includes("private-ci-poller.ts"));
  assert.ok(run);
  assert.equal(run?.env?.AW_POLLER_TARGET_READ_TOKEN, "${{ steps.target_read.outputs.token }}");
  assert.equal(run?.env?.AW_DISPATCH_API_TOKEN, "${{ steps.central_dispatch.outputs.token }}");
  assert.equal(run?.env?.AW_STATUS_KEYRING, "${{ secrets.AW_STATUS_KEYRING }}");
  assert.equal(workflow.permissions?.contents, "read");
  assert.equal(workflow.permissions?.statuses, "read");
  assert.equal(source.includes("secrets:"), false);
});

test("central CI serializes event and poller requests by repository, base and head", async () => {
  const source = await readFile(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.match(
    source,
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ github\.event\.client_payload\.base_sha \|\| github\.event\.client_payload\.merge_group_base_sha \|\| github\.event\.client_payload\.head_sha \}\}-\$\{\{ github\.event\.client_payload\.head_sha \}\}/
  );
  assert.match(source, /source: \$\{\{ steps\.request_metadata\.outputs\.source/);
  assert.match(source, /run: node scripts\/central-ci-dedupe\.ts/);
  assert.match(source, /AW_STATUS_KEYRING: \$\{\{ secrets\.AW_STATUS_KEYRING \}\}/);
  assert.match(source, /steps\.central_dedupe\.outputs\.should_run == 'true'/);
  assert.match(source, /cancel-in-progress: false/);
});

test("central CI deduplication ignores the current workflow run", () => {
  assert.equal(isCurrentCentralRun(42, "42"), true);
  assert.equal(isCurrentCentralRun(41, "42"), false);
  assert.equal(isCurrentCentralRun(42, "invalid"), false);
});

test("a final status from a previous base or request cannot suppress the current run", () => {
  const reusable = {
    id: 42,
    name: "Central CI central-ci-current-snapshot",
    display_title: "Central CI central-ci-current-snapshot",
    path: ".github/workflows/central-ci-dispatch.yml",
    event: "repository_dispatch",
    status: "completed",
    conclusion: "success",
    repository: { full_name: "fongap-labs/action-worker" },
  };
  assert.equal(isReusableStatusRun(reusable, "central-ci-current-snapshot", "fongap-labs/action-worker", false, "success"), true);
  assert.equal(isReusableStatusRun(reusable, "central-ci-new-base", "fongap-labs/action-worker", false, "success"), false);
  assert.equal(isReusableStatusRun(reusable, "central-ci-current-snapshot", "fongap-labs/action-worker", true, "success"), false);
});
