import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  completedDevMergePublisher,
  matchesCompletedDevMerge,
  readDevelopmentBranch,
  requiresDevBootstrapAudit,
} from "../scripts/audit-dev-writes.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";
import { GithubHttpError } from "../scripts/github-api.ts";

const stableBranch = branchNameForRole("stable");
const developmentBranch = branchNameForRole("development");

const control = "fongap-labs/action-worker";
const repository = "fongap-labs/example";
const sha = "a".repeat(40);
const mergeSha = "b".repeat(40);
const url = `https://github.com/${control}/actions/runs/42`;
const run = {
  id: 42,
  repository: { full_name: control },
  path: ".github/workflows/handle-pr-dispatch.yml",
  head_branch: stableBranch,
  event: "repository_dispatch",
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
};

test("a default-branch response is not audited as the development branch", async () => {
  const paths: string[] = [];
  const mainSha = "c".repeat(40);
  const reader = {
    async get(path: string) {
      paths.push(path);
      return { name: stableBranch, commit: { sha: mainSha } };
    },
  };
  assert.equal(await readDevelopmentBranch(reader, repository), undefined);
  assert.deepEqual(paths, [`repos/${repository}/branches/${developmentBranch}`]);
});

test("a real development branch reads status for its own commit", async () => {
  const devSha = "d".repeat(40);
  const paths: string[] = [];
  const reader = {
    async get(path: string) {
      paths.push(path);
      if (path.endsWith(`/branches/${developmentBranch}`)) {
        return { name: developmentBranch, commit: { sha: devSha } };
      }
      return { statuses: [] };
    },
  };
  assert.deepEqual(await readDevelopmentBranch(reader, repository), {
    sha: devSha,
    statuses: { statuses: [] },
  });
  assert.deepEqual(paths, [
    `repos/${repository}/branches/${developmentBranch}`,
    `repos/${repository}/commits/${devSha}/status`,
  ]);
});

test("development branch read failures are never treated as an absent branch", async () => {
  for (const value of [
    null,
    {},
    { name: developmentBranch },
    { name: developmentBranch, commit: { sha: "short" } },
  ]) {
    await assert.rejects(readDevelopmentBranch({ get: async () => value }, repository));
  }
  await assert.rejects(
    readDevelopmentBranch(
      {
        get: async () => {
          throw new GithubHttpError(403);
        },
      },
      repository
    ),
    (error: unknown) => error instanceof GithubHttpError && error.status === 403
  );
});

test("only a trusted completed PR publisher can select a dev audit", async () => {
  assert.equal(await completedDevMergePublisher({ get: async () => run }, control, 42), url);
  assert.equal(
    await completedDevMergePublisher(
      { get: async () => ({ ...run, run_attempt: 2 }) },
      control,
      42
    ),
    url
  );
  for (const invalid of [
    { ...run, status: "in_progress" },
    { ...run, conclusion: "failure" },
    { ...run, head_branch: developmentBranch },
    { ...run, repository: { full_name: repository } },
    { ...run, path: ".github/workflows/intake.yml" },
    { ...run, event: "pull_request" },
    { ...run, run_attempt: 0 },
  ]) {
    await assert.rejects(completedDevMergePublisher({ get: async () => invalid }, control, 42));
  }
  await assert.rejects(completedDevMergePublisher({ get: async () => run }, control, 0));
});

test("only the current SHA signed receipt from that exact run wakes the audit", () => {
  const receipt = {
    context: "Dev Merge Receipt",
    state: "success",
    description: `merge-v1=${mergeSha}`,
    target_url: url,
  };
  const signed = attestFixtureStatuses({ statuses: [receipt] }, repository, sha);
  assert.equal(matchesCompletedDevMerge(signed, repository, sha, url), true);
  assert.equal(matchesCompletedDevMerge(signed, repository, mergeSha, url), false);
  assert.equal(matchesCompletedDevMerge(signed, repository, sha, url + "1"), false);
  assert.equal(matchesCompletedDevMerge({ statuses: [receipt] }, repository, sha, url), false);
  const failed = attestFixtureStatuses(
    { statuses: [{ ...receipt, state: "failure" }] },
    repository,
    sha
  );
  assert.equal(matchesCompletedDevMerge(failed, repository, sha, url), false);
  const conflicting = attestFixtureStatuses(
    {
      statuses: [
        receipt,
        {
          context: "Dev Bootstrap Authorization",
          state: "success",
          description: `init-v1=${sha}`,
        },
      ],
    },
    repository,
    sha
  );
  assert.equal(matchesCompletedDevMerge(conflicting, repository, sha, url), false);
});

test("completion only runs the existing dev audit, not the rest of intake", () => {
  const path = ".github/workflows/intake.yml";
  const intake = parse(readFileSync(path, "utf8"));
  const handler = parse(readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8"));
  assert.deepEqual(intake.on.workflow_run.workflows, [handler.name]);
  assert.equal(intake.on.workflow_run.branches, undefined);
  const auditJob = intake.jobs["dev-merge-audit"] as { if?: string };
  assert.match(auditJob.if ?? "", /workflow_run\.head_branch == github\.event\.repository\.default_branch/);
  for (const name of [
    "pull-requests",
    "main-ci",
    "main-writes",
    "task-sources",
    "task-schedules",
    "deploy-schedules",
    "skill-admissions",
  ]) {
    assert.match(intake.jobs[name].if, /github\.event_name != 'workflow_run'/);
  }
  const check = intake.jobs["dev-merge-check"];
  assert.match(check.if, /github\.event_name == 'workflow_run'/);
  assert.match(check.outputs.merged, /steps\.jobs\.outputs\.merged/);
  assert.match(check.steps[0].run, /Development squash merge \(operational\)/);
  assert.match(check.steps[0].run, /conclusion == "success"/);
  const audit = intake.jobs["dev-merge-audit"];
  assert.deepEqual(audit.needs, ["dev-merge-check"]);
  assert.match(audit.if, /needs\.dev-merge-check\.outputs\.merged == 'true'/);
  assert.match(audit.if, /github\.event\.workflow_run\.conclusion == 'success'/);
  assert.match(audit.if, /github\.event\.workflow_run\.head_repository\.full_name/);
  assert.match(audit.if, /github\.event\.workflow_run\.event == 'repository_dispatch'/);
  assert.deepEqual(audit.environment, { name: "governance-policy", deployment: false });
  const full = intake.jobs["dev-writes"];
  assert.equal(full.needs, "dev-merge-audit");
  assert.match(full.if, /needs\.dev-merge-audit\.outputs\.bootstrap_required == 'true'/);
  assert.match(full.if, /github\.event_name != 'workflow_run'/);
  assert.equal(full.environment.name, "admin-ops");
  assert.equal(audit.outputs.bootstrap_required, "${{ steps.audit.outputs.bootstrap_required }}");
  for (const item of audit.steps) {
    assert.doesNotMatch(JSON.stringify(item), /AW_ADMIN_TOKEN|AW_PROTECTION_READ_TOKEN/);
  }
  const step = audit.steps.find(
    (item: { name?: string }) => item.name === "Audit managed dev branches"
  );
  assert.equal(step.run, "node scripts/audit-dev-writes.ts");
  assert.equal(
    step.env.DEV_WRITE_AUDIT_MODE,
    "${{ github.event_name == 'workflow_run' && 'merge' || 'sweep' }}"
  );
  const wake = audit.steps.find(
    (item: { name?: string }) => item.name === "Wake authorized Beta deployment intake"
  );
  assert.equal(wake.if, "steps.audit.outputs.beta_push_wake == 'true'");
  assert.match(wake.run, /event_type:"run-intake"/);
  assert.match(intake.concurrency.group, /^intake-\$\{\{ github\.event_name \}\}-/);
  assert.match(intake.concurrency.group, /github\.event\.client_payload\.repository/);
  assert.match(intake.concurrency.group, /github\.event\.workflow_run\.id/);
  assert.match(intake.concurrency.group, /github\.ref/);
  assert.equal(intake.concurrency["cancel-in-progress"], false);
  assert.ok(intake.on.schedule.length);
});

test("only signed bootstrap or a matching public baseline requests admin reconciliation", async () => {
  let reads = 0;
  const reader = {
    async get(path: string) {
      assert.equal(path, `repos/${repository}/branches/main`);
      reads += 1;
      return { commit: { sha } };
    },
  };
  const receipt = {
    context: "Dev Bootstrap Authorization",
    state: "success",
    description: `init-v1=${sha}`,
  };
  const merged = {
    context: "Dev Merge Receipt",
    state: "success",
    description: `merge-v1=${mergeSha}`,
  };
  const signed = (status: typeof receipt) =>
    attestFixtureStatuses({ statuses: [status] }, repository, sha);
  const check = (statuses: unknown, isPublic = true, isAutomatic = true) =>
    requiresDevBootstrapAudit(reader, repository, sha, statuses, control, isPublic, isAutomatic);
  assert.equal(await check(signed(receipt)), true);
  assert.equal(await check(signed(merged)), false);
  assert.equal(await check({ statuses: [] }, false), false);
  assert.equal(await check({ statuses: [] }, true, false), false);
  assert.equal(
    await requiresDevBootstrapAudit(reader, control, sha, { statuses: [] }, control, true, true),
    false
  );
  assert.equal(reads, 0);
  assert.equal(await check({ statuses: [] }), true);
  assert.equal(await check({ statuses: [receipt] }), true);
  assert.equal(reads, 2);
  assert.equal(
    await requiresDevBootstrapAudit(
      { get: async () => ({ commit: { sha: mergeSha } }) },
      repository,
      sha,
      { statuses: [] },
      control,
      true,
      true
    ),
    false
  );
});
