import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertAutomaticBootstrapTransferAuthorization,
  assertManualBranchAuthorization,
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

test("explicit bootstrap transfer requires matching trusted dispatch and source workflow actors", async () => {
  const bootstrapControl = "fongap-labs/action-worker";
  const bootstrapPr = 103;
  const repositoryId = 91;
  const sourceRunId = 84;
  const sourceSha = "b".repeat(40);
  const requestId = "pr-" + repositoryId + "-" + bootstrapPr + "-" + sourceRunId + "-1";
  const repoObject = { id: repositoryId, full_name: repository, type: "Organization" };
  const dispatchRun = {
    id: 99,
    run_attempt: 1,
    repository: { full_name: bootstrapControl },
    head_branch: "main",
    path: ".github/workflows/handle-pr-dispatch.yml",
    event: "repository_dispatch",
    status: "in_progress",
    actor,
    triggering_actor: actor,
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
  const entries = new Map<string, unknown>([
    ["repos/" + bootstrapControl + "/actions/runs/99", dispatchRun],
    ["repos/" + repository + "/pulls/103", pull],
    ["repos/" + repository + "/actions/runs/84", sourceRun],
    [
      "repos/" + bootstrapControl + "/collaborators/operator/permission",
      { permission: "admin", user: actor },
    ],
    [
      "repos/" + repository + "/collaborators/operator/permission",
      { permission: "admin", user: actor },
    ],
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
      runId: 99,
      attempt: 1,
    });
  await request();

  const badRequests: Array<{ pull?: unknown; sourceRun?: unknown; dispatchRun?: unknown }> = [
    { pull: { ...pull, body: "no authorization marker" } },
    { pull: { ...pull, head: { ...pull.head, sha: "c".repeat(40) } } },
    { pull: { ...pull, user: { ...actor, id: 10 } } },
    { sourceRun: { ...sourceRun, actor: { ...actor, id: 10, login: "other" } } },
    { sourceRun: { ...sourceRun, path: ".github/workflows/untrusted.yml" } },
    { sourceRun: { ...sourceRun, conclusion: "failure" } },
    { dispatchRun: { ...dispatchRun, event: "workflow_dispatch" } },
    { dispatchRun: { ...dispatchRun, path: ".github/workflows/intake.yml" } },
  ];
  for (const bad of badRequests) {
    if (bad.pull) entries.set("repos/" + repository + "/pulls/103", bad.pull);
    if (bad.sourceRun) entries.set("repos/" + repository + "/actions/runs/84", bad.sourceRun);
    if (bad.dispatchRun)
      entries.set("repos/" + bootstrapControl + "/actions/runs/99", bad.dispatchRun);
    await assert.rejects(request());
    entries.set("repos/" + repository + "/pulls/103", pull);
    entries.set("repos/" + repository + "/actions/runs/84", sourceRun);
    entries.set("repos/" + bootstrapControl + "/actions/runs/99", dispatchRun);
  }

  entries.set("repos/" + repository + "/collaborators/operator/permission", {
    permission: "write",
    user: actor,
  });
  await assert.rejects(request(), /current administrator access/);
});
