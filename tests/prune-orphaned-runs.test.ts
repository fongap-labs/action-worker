import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { GithubReader } from "../scripts/github-api.ts";
import {
  defaultBranch,
  isDefaultWorkflowRef,
  repositoryBranches,
} from "../scripts/branch-publication-policy.ts";
import {
  describeRequestFailure,
  gracePeriodMs,
  isDeletableRun,
  isPastGracePeriod,
  maxDeletionsPerRun,
  orphanedWorkflows,
  readWorkflowRuns,
} from "../scripts/prune-orphaned-runs.ts";

test("a failed GitHub request names the path that was refused", () => {
  const path = "repos/fongap-labs/action-worker/actions/workflows?per_page=100";
  const error = describeRequestFailure(path, new Error("GitHub API returned HTTP 404."));
  assert.equal(
    error.message,
    `::error::GitHub request failed for ${path}: GitHub API returned HTTP 404.`
  );
  assert.equal(error.exitCode, 1);
});

test("a removed workflow GitHub answers 404 for is skipped, any other failure stops the job", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const reader = new GithubReader("https://api.example.test", "token", {
    attemptLimit: 1,
    retryDelayMs: 0,
  });
  const path = "repos/fongap-labs/action-worker/actions/workflows/365531601/runs?per_page=100";
  const answer = (status: number, body: unknown) => {
    globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  };

  answer(404, { message: "Not Found" });
  assert.equal(await readWorkflowRuns(reader, path), undefined);

  answer(200, { workflow_runs: [{ id: 7, status: "completed" }] });
  assert.deepEqual(await readWorkflowRuns(reader, path), [{ id: 7, status: "completed" }]);

  answer(500, {});
  await assert.rejects(
    () => readWorkflowRuns(reader, path),
    (error: Error) =>
      error.message === `::error::GitHub request failed for ${path}: GitHub API returned HTTP 500.`
  );
});

test("only workflow files missing from main are orphaned", () => {
  const listed = {
    workflows: [
      { id: 1, name: "Intake", path: ".github/workflows/intake.yml" },
      { id: 2, name: "PR Intake", path: ".github/workflows/pr-intake.yml" },
      { id: 3, name: "Dependabot Updates", path: "dynamic/dependabot/dependabot-updates" },
      { id: 4, name: "Broken", path: "../outside.yml" },
    ],
  };
  const onMain = new Set([".github/workflows/intake.yml"]);
  assert.deepEqual(
    orphanedWorkflows(listed, (path) => onMain.has(path)),
    [{ id: 2, name: "PR Intake", path: ".github/workflows/pr-intake.yml" }]
  );
});

test("a removed workflow keeps its runs during the grace period", () => {
  const now = Date.parse("2026-10-13T12:00:00Z");
  const recent = { updated_at: new Date(now - gracePeriodMs + 60_000).toISOString() };
  const old = { updated_at: new Date(now - gracePeriodMs - 60_000).toISOString() };
  assert.equal(isPastGracePeriod(recent, now), false);
  assert.equal(isPastGracePeriod(old, now), true);
  assert.equal(isPastGracePeriod({}, now), false);
});

test("only completed runs are deleted, within the token's hourly budget", () => {
  assert.equal(isDeletableRun({ id: 7, status: "completed" }), true);
  assert.equal(isDeletableRun({ id: 7, status: "in_progress" }), false);
  assert.equal(isDeletableRun({ status: "completed" }), false);
  assert.ok(maxDeletionsPerRun < 1000);
});

test("the prune workflow deletes runs only from the stable branch checkout", async () => {
  const workflow = await readFile(".github/workflows/prune-stale-state.yml", "utf8");
  const runs = workflow.slice(workflow.indexOf("  runs:"), workflow.indexOf("  deployments:"));
  assert.match(runs, /permissions:\n\s+actions: write\n\s+contents: read\n/);
  assert.match(runs, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(runs, /secrets\./);
  const script = await readFile("scripts/prune-orphaned-runs.ts", "utf8");
  assert.match(script, /isDefaultWorkflowRef\(\)/);
  assert.match(script, /The running workflow file is not in this checkout/);
  const repository = "fongap-labs/action-worker";
  const stableBranch = defaultBranch(repository);
  const betaBranch = repositoryBranches(repository).find(
    (record) => !record.isDefault && record.channels.includes("beta")
  )!.branch;
  assert.equal(
    isDefaultWorkflowRef({ GITHUB_REPOSITORY: repository, GITHUB_REF: `refs/heads/${stableBranch}` }),
    true
  );
  assert.equal(
    isDefaultWorkflowRef({ GITHUB_REPOSITORY: repository, GITHUB_REF: `refs/heads/${betaBranch}` }),
    false
  );
});
