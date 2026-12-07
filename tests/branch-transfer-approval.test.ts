import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertAutomaticBootstrapTransferAuthorization,
  assertBranchTransferExecutionAuthorization,
  assertManualBranchAuthorization,
  isAutomaticBootstrapTransferInvocation,
} from "../scripts/branch-transfer-approval.ts";
import {
  mergeGroupBootstrapPath,
  mergeGroupBootstrapRequestMarker,
} from "../scripts/branch-transfer-bootstrap.ts";
import { branchAuthorizationWorkflow } from "../scripts/dev-bootstrap-authorization.ts";

const control = "org/control";
const repository = "org/product";
const actor = { id: 9, login: "operator", type: "User" };
const runId = 42;

function fixture() {
  const run = {
    id: runId,
    run_attempt: 1,
    repository: { full_name: control },
    head_branch: "main",
    path: branchAuthorizationWorkflow,
    event: "workflow_dispatch",
    status: "in_progress",
    actor,
    triggering_actor: actor,
  };
  const permission = { permission: "admin", user: actor };
  const runPath = `repos/${control}/actions/runs/${runId}`;
  const controlPath = `repos/${control}/collaborators/${actor.login}/permission`;
  const targetPath = `repos/${repository}/collaborators/${actor.login}/permission`;
  const entries = new Map<string, unknown>([
    [runPath, run],
    [controlPath, permission],
    [targetPath, permission],
  ]);
  const reader = {
    async get(path: string): Promise<unknown> {
      assert.ok(entries.has(path), path);
      return entries.get(path);
    },
  };
  const verify = () => assertManualBranchAuthorization(reader, control, repository, runId, 1);
  return { reader, verify, entries, run, runPath, controlPath, targetPath, permission };
}

test("fresh manual administrator dispatch works without a dedicated Environment lookup", async () => {
  await fixture().verify();
});

test("transfer execution preserves manual authorization and rejects unknown modes", async () => {
  const world = fixture();
  await assertBranchTransferExecutionAuthorization(world.reader, {
    authorizationMode: "manual",
    eventName: "workflow_dispatch",
    controlRepository: control,
    repository,
    prNumber: 103,
    sourceSha: "b".repeat(40),
    promotionPath: "",
    requestId: "",
    authorizationRunId: runId,
    authorizationRunAttempt: 1,
    dispatchRunId: 0,
    dispatchRunAttempt: 0,
  });
  await assert.rejects(
    assertBranchTransferExecutionAuthorization(world.reader, {
      authorizationMode: "unrecognized",
      eventName: "workflow_dispatch",
      controlRepository: control,
      repository,
      prNumber: 103,
      sourceSha: "b".repeat(40),
      promotionPath: "",
      requestId: "",
      authorizationRunId: runId,
      authorizationRunAttempt: 1,
      dispatchRunId: 0,
      dispatchRunAttempt: 0,
    }),
    /Unsupported branch authorization mode/
  );
});

test("bots, reruns, scheduled events and other workflows cannot authorize branch operations", async () => {
  const world = fixture();
  for (const change of [
    { actor: { ...actor, type: "Bot" } },
    { triggering_actor: { ...actor, id: 10 } },
    { run_attempt: 2 },
    { event: "repository_dispatch" },
    { head_branch: "dev" },
    { path: ".github/workflows/intake.yml" },
    { status: "completed" },
  ]) {
    world.entries.set(world.runPath, { ...world.run, ...change });
    await assert.rejects(world.verify());
  }
  await assert.rejects(
    assertManualBranchAuthorization(world.reader, control, repository, runId, 2),
    /fresh manual run/
  );
});

test("both current repository administrator grants must match the exact user", async () => {
  for (const field of ["controlPath", "targetPath"] as const) {
    const world = fixture();
    for (const permission of [
      { ...world.permission, permission: "write" },
      { ...world.permission, user: { ...actor, id: 10 } },
      { ...world.permission, user: { ...actor, type: "Bot" } },
    ]) {
      world.entries.set(world[field], permission);
      await assert.rejects(world.verify(), /current administrator access/);
    }
  }
});

test("controller initialization uses the same human authorization; transfer stays excluded", async () => {
  const world = fixture();
  await assert.rejects(
    assertManualBranchAuthorization(world.reader, control, control, runId, 1),
    /fresh manual run/
  );
  await assertManualBranchAuthorization(world.reader, control, control, runId, 1, true);
  world.entries.set(world.controlPath, { ...world.permission, permission: "write" });
  await assert.rejects(
    assertManualBranchAuthorization(world.reader, control, control, runId, 1, true),
    /current administrator access/
  );
});

test("automatic bootstrap transfer requires trusted routing and protected dispatch evidence", async () => {
  const bootstrapControl = "fongap-labs/action-worker";
  const bootstrapPr = 103;
  const repositoryId = 91;
  const sourceRunId = 84;
  const dispatchRunId = 99;
  const authorizationRunId = 100;
  const sourceSha = "b".repeat(40);
  const requestId = "pr-" + repositoryId + "-" + bootstrapPr + "-" + sourceRunId + "-1";
  const repoObject = { id: repositoryId, full_name: repository, type: "Organization" };
  const automationActor = { id: 1, login: "github-actions[bot]", type: "Bot" };
  const dispatchRun = {
    id: dispatchRunId,
    run_attempt: 1,
    repository: { full_name: bootstrapControl },
    head_branch: "main",
    path: ".github/workflows/handle-pr-dispatch.yml",
    event: "repository_dispatch",
    status: "completed",
    conclusion: "success",
    actor,
    triggering_actor: actor,
  };
  const authorizationRun = {
    id: authorizationRunId,
    run_attempt: 1,
    repository: { full_name: bootstrapControl },
    head_branch: "main",
    path: branchAuthorizationWorkflow,
    event: "workflow_dispatch",
    status: "in_progress",
    actor: automationActor,
    triggering_actor: automationActor,
  };
  const dispatchJobs = {
    jobs: [
      { name: "Route legacy PR notification", status: "completed", conclusion: "success" },
      {
        name: "Dispatch trusted bootstrap authorization",
        status: "completed",
        conclusion: "success",
      },
    ],
  };
  const pull = {
    number: bootstrapPr,
    state: "open",
    draft: false,
    body: mergeGroupBootstrapRequestMarker,
    user: actor,
    head: { ref: "dev", sha: sourceSha, repo: repoObject },
    base: { ref: "main", sha: "a".repeat(40), repo: repoObject },
  };
  const sourceRun = {
    id: sourceRunId,
    run_attempt: 1,
    repository: { full_name: repository },
    head_branch: "dev",
    head_sha: sourceSha,
    path: ".github/workflows/notify-action-worker.yml",
    event: "pull_request_target",
    status: "completed",
    conclusion: "success",
    actor,
    triggering_actor: actor,
    pull_requests: [
      {
        number: bootstrapPr,
        head: { ref: "dev", sha: sourceSha, repo: repoObject },
        base: { ref: "main", repo: repoObject },
      },
    ],
  };
  const dispatchRunPath = "repos/" + bootstrapControl + "/actions/runs/" + dispatchRunId;
  const authorizationRunPath = "repos/" + bootstrapControl + "/actions/runs/" + authorizationRunId;
  const dispatchJobsPath =
    "repos/" + bootstrapControl + "/actions/runs/" + dispatchRunId + "/jobs?per_page=100";
  const pullPath = "repos/" + repository + "/pulls/" + bootstrapPr;
  const sourceRunPath = "repos/" + repository + "/actions/runs/" + sourceRunId;
  const controlPermissionPath = "repos/" + bootstrapControl + "/collaborators/operator/permission";
  const targetPermissionPath = "repos/" + repository + "/collaborators/operator/permission";
  const permission = { permission: "admin", user: actor };
  const entries = new Map<string, unknown>([
    [dispatchRunPath, dispatchRun],
    [authorizationRunPath, authorizationRun],
    [dispatchJobsPath, dispatchJobs],
    [pullPath, pull],
    [sourceRunPath, sourceRun],
    [controlPermissionPath, permission],
    [targetPermissionPath, permission],
  ]);
  const reader = {
    async get(path: string): Promise<unknown> {
      assert.ok(entries.has(path), path);
      return entries.get(path);
    },
  };
  const request = () =>
    assertAutomaticBootstrapTransferAuthorization(reader, {
      controlRepository: bootstrapControl,
      repository,
      prNumber: bootstrapPr,
      sourceSha,
      promotionPath: mergeGroupBootstrapPath,
      requestId,
      authorizationRunId,
      authorizationRunAttempt: 1,
      dispatchRunId,
      dispatchRunAttempt: 1,
    });
  const requestExecution = () =>
    assertBranchTransferExecutionAuthorization(reader, {
      authorizationMode: "automatic-bootstrap-transfer",
      eventName: "workflow_dispatch",
      controlRepository: bootstrapControl,
      repository,
      prNumber: bootstrapPr,
      sourceSha,
      promotionPath: mergeGroupBootstrapPath,
      requestId,
      authorizationRunId,
      authorizationRunAttempt: 1,
      dispatchRunId,
      dispatchRunAttempt: 1,
    });

  assert.equal(
    isAutomaticBootstrapTransferInvocation({
      eventName: "workflow_dispatch",
      dispatchRunId,
      dispatchRunAttempt: 1,
      authorizationRunAttempt: 1,
    }),
    true
  );
  for (const change of [
    { eventName: "repository_dispatch" },
    { dispatchRunId: 0 },
    { dispatchRunAttempt: 2 },
    { authorizationRunAttempt: 2 },
  ]) {
    assert.equal(
      isAutomaticBootstrapTransferInvocation({
        eventName: "workflow_dispatch",
        dispatchRunId,
        dispatchRunAttempt: 1,
        authorizationRunAttempt: 1,
        ...change,
      }),
      false
    );
  }

  await request();
  await requestExecution();
  entries.set(authorizationRunPath, { ...authorizationRun, actor, triggering_actor: actor });
  await request();
  await requestExecution();
  entries.set(authorizationRunPath, authorizationRun);

  const badRequests: Array<{
    pull?: unknown;
    sourceRun?: unknown;
    dispatchRun?: unknown;
    authorizationRun?: unknown;
    dispatchJobs?: unknown;
  }> = [
    { pull: { ...pull, body: "no authorization marker" } },
    { pull: { ...pull, head: { ...pull.head, sha: "c".repeat(40) } } },
    { pull: { ...pull, user: { ...actor, id: 10 } } },
    { sourceRun: { ...sourceRun, actor: { ...actor, id: 10, login: "other" } } },
    { sourceRun: { ...sourceRun, path: ".github/workflows/untrusted.yml" } },
    { sourceRun: { ...sourceRun, conclusion: "failure" } },
    { dispatchRun: { ...dispatchRun, conclusion: "failure" } },
    { dispatchRun: { ...dispatchRun, status: "in_progress" } },
    { dispatchJobs: { jobs: [dispatchJobs.jobs[0]] } },
    {
      dispatchJobs: {
        jobs: [dispatchJobs.jobs[0], { ...dispatchJobs.jobs[1], conclusion: "failure" }],
      },
    },
    { authorizationRun: { ...authorizationRun, path: ".github/workflows/intake.yml" } },
    {
      authorizationRun: {
        ...authorizationRun,
        actor: { ...actor, id: 10, login: "other" },
        triggering_actor: { ...actor, id: 10, login: "other" },
      },
    },
  ];
  for (const bad of badRequests) {
    if (bad.pull) entries.set(pullPath, bad.pull);
    if (bad.sourceRun) entries.set(sourceRunPath, bad.sourceRun);
    if (bad.dispatchRun) entries.set(dispatchRunPath, bad.dispatchRun);
    if (bad.authorizationRun) entries.set(authorizationRunPath, bad.authorizationRun);
    if (bad.dispatchJobs) entries.set(dispatchJobsPath, bad.dispatchJobs);
    await assert.rejects(request());
    await assert.rejects(requestExecution());
    entries.set(pullPath, pull);
    entries.set(sourceRunPath, sourceRun);
    entries.set(dispatchRunPath, dispatchRun);
    entries.set(authorizationRunPath, authorizationRun);
    entries.set(dispatchJobsPath, dispatchJobs);
  }

  entries.set(targetPermissionPath, { permission: "write", user: actor });
  await assert.rejects(request(), /current administrator access/);
  await assert.rejects(requestExecution(), /current administrator access/);
});
