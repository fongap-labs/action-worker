import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  centralCiWait,
  completedPrRunReader,
  hasVerifiedCiEvidence,
  hasVerifiedControlStatus,
  isVerifiedCiFailureRun,
  latestCiStatus,
  mainWriteGuardWorkflowPaths,
  requireVerifiedCiEvidence,
  trustedCiStatus,
  trustedControlRunId,
  verificationRecorder,
} from "../scripts/ci-evidence.ts";
import {
  mergeGroupCiScopeDescription,
  mergeGroupRunIdentity,
  mergeGroupWorkflowPath,
  prCiScopeDescription,
  readCurrentPrCiScope,
  verifyMergeGroupSnapshot,
} from "../scripts/ci-scope-receipt.ts";
import { managedBranchWriteContext } from "../scripts/managed-branch-provenance.ts";
import { hasValidStatusAttestation } from "../scripts/status-attestation.ts";
import { resolveCiSuccessDescription } from "../scripts/write-commit-status.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";
import { defaultBranch, repositoryBranches } from "../scripts/branch-publication-policy.ts";

const controlRepository = "fongap-labs/action-worker";
const targetRepository = "fongap-labs/ai-gateway";
const stableBranch = defaultBranch(targetRepository);
const betaBranch = repositoryBranches(targetRepository).find(
  (record) => !record.isDefault && record.channels.includes("beta")
)!.branch;
const targetSha = "a".repeat(40);
const verified = { targetRepository, targetSha };

test("trusted control run URLs are exact and repository-scoped", () => {
  assert.equal(
    trustedControlRunId(
      "https://github.com/fongap-labs/action-worker/actions/runs/123",
      controlRepository
    ),
    123
  );
  assert.equal(
    trustedControlRunId("https://github.com/fongap-labs/other/actions/runs/123", controlRepository),
    null
  );
  assert.equal(
    trustedControlRunId(
      "https://example.com/fongap-labs/action-worker/actions/runs/123",
      controlRepository
    ),
    null
  );
});

test("a later untrusted status does not shadow the newest trusted CI status", () => {
  const response = {
    statuses: [
      {
        context: "CI Evidence",
        state: "pending",
        target_url: "https://github.com/fongap-labs/mcp-hub/actions/runs/9",
        created_at: "2026-10-02T13:12:00Z",
      },
      {
        context: "CI Evidence",
        state: "success",
        target_url: "https://github.com/fongap-labs/action-worker/actions/runs/8",
        created_at: "2026-10-02T13:11:43Z",
      },
    ],
  };
  assert.equal(latestCiStatus(response, "CI Evidence")?.state, "pending");
  assert.equal(trustedCiStatus(response, "CI Evidence", controlRepository)?.state, "success");
});

const centralRunPath = ".github/workflows/central-ci-dispatch.yml";
const evidenceRunUrl = "https://github.com/fongap-labs/action-worker/actions/runs/42";
const noDelay = { retryDelayMs: 0, ...verified };

function evidenceStatus(overrides: Record<string, unknown> = {}) {
  return attestFixtureStatuses(
    {
      statuses: [
        {
          context: "CI Evidence",
          state: "success",
          target_url: evidenceRunUrl,
          created_at: "2026-10-02T13:11:43Z",
          ...overrides,
        },
      ],
    },
    targetRepository,
    targetSha
  );
}

function controlRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    repository: { full_name: controlRepository },
    path: centralRunPath,
    head_branch: stableBranch,
    status: "completed",
    conclusion: "success",
    run_started_at: "2026-10-02T13:10:15Z",
    updated_at: "2026-10-02T13:11:57Z",
    ...overrides,
  };
}

function runReader(runs: Array<unknown | Error>) {
  const requested: string[] = [];
  let index = 0;
  return {
    requested,
    async get(path: string): Promise<unknown> {
      requested.push(path);
      const next = runs[Math.min(index, runs.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test("verified CI evidence needs a successful control run of a publishing workflow", async () => {
  const reader = runReader([controlRun()]);
  assert.equal(
    await hasVerifiedCiEvidence(reader, evidenceStatus(), { ...noDelay, ...verified }),
    true
  );
  assert.deepEqual(reader.requested, ["repos/fongap-labs/action-worker/actions/runs/42"]);
  assert.equal(
    await hasVerifiedCiEvidence(
      runReader([controlRun({ path: ".github/workflows/handle-pr-dispatch.yml" })]),
      evidenceStatus(),
      { ...noDelay, ...verified }
    ),
    true
  );
});

test("a newer untrusted pending status does not hide a governed success", async () => {
  const bridgePending = {
    context: "CI Evidence",
    state: "pending",
    target_url: "https://github.com/fongap-labs/mcp-hub/actions/runs/9",
    created_at: "2026-10-02T13:12:00Z",
  };
  const response = { statuses: [bridgePending, ...evidenceStatus().statuses] };
  assert.equal(latestCiStatus(response, "CI Evidence")?.state, "pending");
  const reader = runReader([controlRun()]);
  assert.equal(await hasVerifiedCiEvidence(reader, response, { ...noDelay, ...verified }), true);
  assert.deepEqual(reader.requested, ["repos/fongap-labs/action-worker/actions/runs/42"]);
});

test("a newer trusted pending status still blocks the gate", async () => {
  const pending = attestFixtureStatuses(
    {
      context: "CI Evidence",
      state: "pending",
      target_url: evidenceRunUrl,
      created_at: "2026-10-02T13:12:00Z",
    },
    targetRepository,
    targetSha
  );
  const response = { statuses: [pending, ...evidenceStatus().statuses] };
  const reader = runReader([controlRun()]);
  assert.equal(await hasVerifiedCiEvidence(reader, response, { ...noDelay, ...verified }), false);
  assert.deepEqual(reader.requested, []);
});

test("a rerun verifies the original signed successful attempt, not the latest time window", async () => {
  const identity = { head_sha: "b".repeat(40), event: "repository_dispatch" };
  const original = controlRun({ ...identity, run_attempt: 1 });
  const latest = controlRun({
    ...identity,
    run_attempt: 2,
    run_started_at: "2026-10-02T14:00:00Z",
    updated_at: "2026-10-02T14:05:00Z",
  });
  const response = evidenceStatus();
  const reader = runReader([latest, original]);
  assert.equal(await hasVerifiedCiEvidence(reader, response, noDelay), true);
  assert.deepEqual(reader.requested, [
    "repos/fongap-labs/action-worker/actions/runs/42",
    "repos/fongap-labs/action-worker/actions/runs/42/attempts/1",
  ]);
  for (const invalid of [
    { ...original, run_attempt: 2 },
    { ...original, conclusion: "failure" },
    { ...original, head_sha: "c".repeat(40) },
    { ...original, updated_at: "2026-10-02T13:00:00Z" },
    new Error("GitHub API returned HTTP 404."),
  ]) {
    assert.equal(
      await hasVerifiedCiEvidence(runReader([latest, invalid]), response, noDelay),
      false
    );
  }
});

test("a run cancelled after its gate job published the signed success still verifies", async () => {
  const cancelled = controlRun({
    run_attempt: 1,
    conclusion: "cancelled",
    updated_at: "2026-10-02T13:20:00Z",
  });
  const gate = {
    name: "PR Governance",
    status: "completed",
    conclusion: "success",
    started_at: "2026-10-02T13:10:20Z",
    completed_at: "2026-10-02T13:11:50Z",
  };
  const readerWith = (jobs: unknown[]) => {
    const requested: string[] = [];
    return {
      requested,
      async get(path: string): Promise<unknown> {
        requested.push(path);
        return path.includes("/jobs?") ? { jobs } : cancelled;
      },
    };
  };

  // The signed status (13:11:43) was created while the gate job was running and the run was
  // cancelled later, so the run summary must not turn the write into an untrusted one.
  const accepted = readerWith([gate]);
  assert.equal(
    await hasVerifiedControlStatus(accepted, evidenceStatus(), "CI Evidence", noDelay),
    true
  );
  assert.deepEqual(accepted.requested, [
    "repos/fongap-labs/action-worker/actions/runs/42",
    "repos/fongap-labs/action-worker/actions/runs/42/attempts/1/jobs?per_page=100&page=1",
  ]);

  for (const jobs of [
    [],
    [{ ...gate, conclusion: "cancelled" }],
    [{ ...gate, completed_at: "2026-10-02T13:11:00Z" }],
    [{ ...gate, status: "in_progress", completed_at: null }],
  ]) {
    assert.equal(
      await hasVerifiedControlStatus(readerWith(jobs), evidenceStatus(), "CI Evidence", noDelay),
      false,
      JSON.stringify(jobs)
    );
  }
});

test("a signed attempt cancelled after its gate job published success verifies over a later successful attempt", async () => {
  const identity = { head_sha: "b".repeat(40), event: "repository_dispatch" };
  const original = controlRun({
    ...identity,
    run_attempt: 1,
    conclusion: "cancelled",
    updated_at: "2026-10-02T13:20:00Z",
  });
  const latest = controlRun({
    ...identity,
    run_attempt: 3,
    run_started_at: "2026-10-02T14:00:00Z",
    updated_at: "2026-10-02T14:05:00Z",
  });
  const gate = {
    name: "CI Evidence",
    status: "completed",
    conclusion: "success",
    started_at: "2026-10-02T13:10:20Z",
    completed_at: "2026-10-02T13:11:50Z",
  };
  const jobsPath =
    "repos/fongap-labs/action-worker/actions/runs/42/attempts/1/jobs?per_page=100&page=1";
  const readerWith = (jobs: unknown[]) => {
    const requested: string[] = [];
    return {
      requested,
      async get(path: string): Promise<unknown> {
        requested.push(path);
        if (path === jobsPath) return { jobs };
        if (path === "repos/fongap-labs/action-worker/actions/runs/42/attempts/1")
          return original;
        return latest;
      },
    };
  };

  // The signed status (13:11:43) was created while the gate job of attempt 1 was running.
  // Attempt 1 was cancelled by a newer dispatch, and attempt 3 finished successfully.
  const accepted = readerWith([gate]);
  assert.equal(
    await hasVerifiedControlStatus(accepted, evidenceStatus(), "CI Evidence", noDelay),
    true
  );
  assert.deepEqual(accepted.requested, [
    "repos/fongap-labs/action-worker/actions/runs/42",
    "repos/fongap-labs/action-worker/actions/runs/42/attempts/1",
    jobsPath,
  ]);

  for (const jobs of [
    [],
    [{ ...gate, conclusion: "cancelled" }],
    [{ ...gate, completed_at: "2026-10-02T13:11:00Z" }],
    [{ ...gate, status: "in_progress", completed_at: null }],
  ]) {
    assert.equal(
      await hasVerifiedControlStatus(readerWith(jobs), evidenceStatus(), "CI Evidence", noDelay),
      false,
      JSON.stringify(jobs)
    );
  }
});

test("signed no-CI success is a gate verdict, not proof that CI ran", async () => {
  const noCi = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "CI Evidence",
          state: "success",
          description: "CI not run: the governance plan does not require CI",
          target_url: evidenceRunUrl,
          created_at: "2026-10-02T13:11:43Z",
        },
      ],
    },
    targetRepository,
    targetSha
  );
  const reader = runReader([controlRun({ path: ".github/workflows/handle-pr-dispatch.yml" })]);
  assert.equal(await hasVerifiedCiEvidence(reader, noCi, { ...noDelay, ...verified }), false);
  assert.deepEqual(reader.requested, []);
});

test("forged CI evidence pointing at a wrong or unsuccessful run is rejected", async () => {
  const rejected = [
    controlRun({ id: 43 }),
    controlRun({ id: null }),
    controlRun({ path: ".github/workflows/validate-ci.yml" }),
    controlRun({ conclusion: "failure" }),
    controlRun({ conclusion: "cancelled" }),
    controlRun({ head_branch: "attacker-branch" }),
    controlRun({ repository: { full_name: "attacker/fork" } }),
    controlRun({ run_started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:01:00Z" }),
    controlRun({ run_started_at: "not a date" }),
    "not-a-run",
  ];
  for (const run of rejected) {
    assert.equal(
      await hasVerifiedCiEvidence(runReader([run]), evidenceStatus(), { ...noDelay, ...verified }),
      false,
      JSON.stringify(run)
    );
  }
});

test("only a signed failure from a completed central dispatch run counts toward retry limits", () => {
  const failure = evidenceStatus({
    state: "failure",
    description: `R0:${"f".repeat(62)}`,
    created_at: "2026-10-02T13:11:43Z",
  });
  const trustedFailure = controlRun({ conclusion: "failure", event: "repository_dispatch" });
  assert.equal(
    isVerifiedCiFailureRun(trustedFailure, failure.statuses[0], {
      ...noDelay,
      ...verified,
    }),
    true
  );
  for (const run of [
    controlRun({ id: 43, conclusion: "failure", event: "repository_dispatch" }),
    controlRun({ id: null, conclusion: "failure", event: "repository_dispatch" }),
    controlRun({ conclusion: "success", event: "repository_dispatch" }),
    controlRun({ conclusion: "failure", event: "push" }),
    controlRun({ conclusion: "failure", path: ".github/workflows/validate-ci.yml" }),
    controlRun({ conclusion: "failure", head_branch: "attacker" }),
  ]) {
    assert.equal(
      isVerifiedCiFailureRun(run, failure.statuses[0], {
        ...noDelay,
        ...verified,
      }),
      false
    );
  }
});

test("CI evidence with a missing run, wrong prefix, wrong state or no timestamp is rejected", async () => {
  const missing = runReader([new Error("GitHub API returned HTTP 404.")]);
  assert.equal(
    await hasVerifiedCiEvidence(missing, evidenceStatus(), { ...noDelay, ...verified }),
    false
  );

  const untouched = runReader([controlRun()]);
  for (const response of [
    evidenceStatus({ state: "failure" }),
    evidenceStatus({ state: "pending" }),
    evidenceStatus({ target_url: "https://example.invalid/runs/42" }),
    evidenceStatus({ target_url: "https://github.com/fongap-labs/other/actions/runs/42" }),
    evidenceStatus({ created_at: undefined }),
    { statuses: [] },
  ]) {
    assert.equal(await hasVerifiedCiEvidence(untouched, response, noDelay), false);
  }
  assert.deepEqual(untouched.requested, []);

  await assert.rejects(
    hasVerifiedCiEvidence(
      runReader([new Error("GitHub API returned HTTP 500.")]),
      evidenceStatus(),
      { ...noDelay, ...verified }
    ),
    /HTTP 500/
  );
});

test("each verification step reports the step that decided it", async () => {
  const cases: Array<[string, unknown, unknown[]]> = [
    ["status-missing", { statuses: [] }, [controlRun()]],
    ["status-not-success", evidenceStatus({ state: "pending" }), [controlRun()]],
    ["run-not-found", evidenceStatus(), [new Error("GitHub API returned HTTP 404.")]],
    ["run-mismatch", evidenceStatus(), [controlRun({ path: ".github/workflows/validate-ci.yml" })]],
    ["run-not-success", evidenceStatus(), [controlRun({ conclusion: "failure" })]],
    [
      "run-outside-window",
      evidenceStatus(),
      [controlRun({ run_started_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:01:00Z" })],
    ],
    ["verified", evidenceStatus(), [controlRun()]],
  ];
  for (const [expected, response, runs] of cases) {
    const steps: string[] = [];
    const verdict = await hasVerifiedControlStatus(runReader(runs), response, "CI Evidence", {
      ...noDelay,
      ...verified,
      trace: (step) => {
        steps.push(step);
      },
    });
    assert.equal(steps.at(-1), expected, JSON.stringify(response));
    assert.equal(verdict, expected === "verified");
  }
});

test("a verification recorder remembers the last step that failed", () => {
  const recorder = verificationRecorder("PR Governance test");
  assert.equal(recorder.lastFailure(), "no verification step ran");
  recorder.trace("run-mismatch", { run_id: 1 });
  recorder.trace("verified", { run_id: 1 });
  assert.equal(recorder.lastFailure(), "run-mismatch");
});

test("CI evidence waits for a run that is still finishing and fails closed if it never ends", async () => {
  const settling = runReader([
    controlRun({ status: "in_progress", conclusion: null }),
    controlRun(),
  ]);
  assert.equal(
    await hasVerifiedCiEvidence(settling, evidenceStatus(), { ...noDelay, ...verified }),
    true
  );
  assert.equal(settling.requested.length, 2);

  const stuck = runReader([controlRun({ status: "in_progress", conclusion: null })]);
  assert.equal(
    await hasVerifiedCiEvidence(stuck, evidenceStatus(), {
      ...noDelay,
      ...verified,
      runAttempts: 3,
    }),
    false
  );
  assert.equal(stuck.requested.length, 3);
});

test("requiring CI evidence on a commit polls the status and fails closed", async () => {
  const sha = "a".repeat(40);
  const statusPath = `repos/fongap-labs/ai-gateway/commits/${sha}/status`;
  const responses = [{ statuses: [] }, evidenceStatus({ state: "pending" }), evidenceStatus()];
  let statusCalls = 0;
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path === statusPath) {
        statusCalls += 1;
        return responses[Math.min(statusCalls - 1, responses.length - 1)];
      }
      return controlRun();
    },
  };
  await requireVerifiedCiEvidence(reader, "fongap-labs/ai-gateway", sha, { ...noDelay, statusAttempts: 5 });
  assert.equal(statusCalls, 3);

  statusCalls = 0;
  await assert.rejects(
    requireVerifiedCiEvidence(reader, "fongap-labs/ai-gateway", sha, { ...noDelay, statusAttempts: 2 }),
    /no successful Action Worker CI Evidence/
  );

  const failed = { get: async () => evidenceStatus({ state: "failure" }) };
  await assert.rejects(
    requireVerifiedCiEvidence(failed, "fongap-labs/ai-gateway", sha, { ...noDelay, statusAttempts: 5 }),
    /failed CI Evidence/
  );

  const forged = {
    get: async (path: string) =>
      path === statusPath
        ? attestFixtureStatuses(evidenceStatus(), "fongap-labs/target", "a".repeat(40))
        : controlRun({ conclusion: "failure" }),
  };
  await assert.rejects(
    requireVerifiedCiEvidence(forged, "fongap-labs/ai-gateway", sha, noDelay),
    /not produced by a successful Action Worker CI run/
  );
});

test("the CI gate rejects failed or missing evidence", async () => {
  const sha = "a".repeat(40);
  const failed = { get: async () => evidenceStatus({ state: "failure" }) };
  await assert.rejects(
    requireVerifiedCiEvidence(failed, "fongap-labs/ai-gateway", sha, noDelay),
    (error: unknown) => error instanceof Error && error.message.includes(evidenceRunUrl)
  );

  const missing = { get: async () => ({ statuses: [] }) };
  await assert.rejects(
    requireVerifiedCiEvidence(missing, "fongap-labs/ai-gateway", sha, noDelay),
    (error: unknown) => error instanceof Error
  );
});

test("task source, release and deploy gates wait for central CI with one shared window", () => {
  assert.deepEqual(centralCiWait, { statusAttempts: 120, retryDelayMs: 10_000 });
  for (const file of [
    "scripts/validate-deploy-source.ts",
  ]) {
    const source = readFileSync(file, "utf8");
    assert.match(source, /centralCiWait/, `${file} waits with the shared window`);
    assert.match(source, /requireVerifiedCiEvidence\(/, `${file} verifies the evidence run`);
  }
});


test("every control workflow that attests a main write is trusted", () => {
  const workflowDir = ".github/workflows";
  const publishers = readdirSync(workflowDir)
    .filter((name) => name.endsWith(".yml"))
    .filter((name) => {
      const source = readFileSync(`${workflowDir}/${name}`, "utf8");
      return (
        source.includes("scripts/audit-main-writes.ts") ||
        source.includes("scripts/main-write-guard.ts")
      );
    })
    .map((name) => `${workflowDir}/${name}`)
    .sort();
  // Previously completed CI runs continue to attest main writes after follow-ups move away.
  const legacy = ".github/workflows/central-ci-dispatch.yml";
  assert.deepEqual([...publishers, legacy].sort(), [...mainWriteGuardWorkflowPaths].sort());
});

test("a main write attested by a release, intake or guard run is trusted", async () => {
  const status = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "Main Write Guard",
          state: "success",
          target_url: evidenceRunUrl,
          created_at: "2026-10-02T13:11:43Z",
        },
      ],
    },
    targetRepository,
    targetSha
  );
  const options = { ...noDelay, workflowPaths: mainWriteGuardWorkflowPaths };
  for (const path of [
    ".github/workflows/release-app.yml",
    ".github/workflows/intake.yml",
    ".github/workflows/main-write-guard.yml",
  ]) {
    assert.equal(
      await hasVerifiedControlStatus(
        runReader([controlRun({ path })]),
        status,
        "Main Write Guard",
        {
          ...options,
        }
      ),
      true,
      path
    );
  }
  assert.equal(
    await hasVerifiedControlStatus(
      runReader([controlRun({ path: ".github/workflows/validate-ci.yml" })]),
      status,
      "Main Write Guard",
      options
    ),
    false
  );
});

test("release validation supplies the status signing keyring for evidence verification", () => {
  const workflow = readFileSync(".github/workflows/release-app.yml", "utf8");
  const block = workflow.match(
    / {6}- name: Validate release build request\n([\s\S]*?)\n {2}build:/
  );
  assert.ok(block, "release validation job exists");
  assert.match(block[1]!, /AW_STATUS_KEYRING: \$\{\{ secrets\.AW_STATUS_KEYRING \}\}/);
  assert.match(block[1]!, /aw-engine" validate-release-build-request/);
});

test("one main-write verification pass reads a completed PR dispatcher run only once", async () => {
  const status = attestFixtureStatuses(
    {
      statuses: ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
        context,
        state: "success",
        target_url: evidenceRunUrl,
        created_at: "2026-10-02T13:11:43Z",
      })),
    },
    targetRepository,
    targetSha
  );
  const source = runReader([controlRun({ path: ".github/workflows/handle-pr-dispatch.yml" })]);
  const scoped = completedPrRunReader(source, controlRepository);
  for (const context of ["PR Governance", "CI Evidence", "validate-merge"]) {
    assert.equal(
      await hasVerifiedControlStatus(scoped, status, context, {
        ...noDelay,
        controlRepository,
        workflowPaths:
          context === "CI Evidence"
            ? [
                ".github/workflows/central-ci-dispatch.yml",
                ".github/workflows/handle-pr-dispatch.yml",
              ]
            : [".github/workflows/handle-pr-dispatch.yml"],
      }),
      true,
      context
    );
  }
  assert.equal(
    source.requested.length,
    1,
    "one authenticated completed run validates three statuses"
  );
  const independent = completedPrRunReader(source, controlRepository);
  await independent.get(`repos/${controlRepository}/actions/runs/42`);
  assert.equal(source.requested.length, 2, "the next verification pass must fetch again");
});

test("running, failed, untrusted, or unrelated runs cannot enter completed PR run reuse", async () => {
  const runPath = `repos/${controlRepository}/actions/runs/42`;
  for (const unsafe of [
    controlRun({ status: "in_progress", conclusion: null }),
    controlRun({ conclusion: "failure" }),
    controlRun({ repository: { full_name: "fongap-labs/other" } }),
    controlRun({ path: ".github/workflows/validate-ci.yml" }),
    controlRun({ head_branch: "feature" }),
  ]) {
    const source = runReader([
      unsafe,
      controlRun({ path: ".github/workflows/handle-pr-dispatch.yml" }),
    ]);
    const scoped = completedPrRunReader(source, controlRepository);
    assert.deepEqual(await scoped.get(runPath), unsafe);
    assert.equal(
      (await scoped.get(runPath)) !== undefined,
      true,
      "the second response can independently establish a completed success"
    );
    assert.equal(source.requested.length, 2);
    await scoped.get(runPath);
    assert.equal(
      source.requested.length,
      2,
      "only the newly verified successful run may be reused"
    );
  }
  const source = runReader([controlRun()]);
  const scoped = completedPrRunReader(source, controlRepository);
  for (const path of [
    `repos/${controlRepository}/actions/runs/42?per_page=1`,
    `repos/${controlRepository}/actions/runs/42/attempts/1`,
    `repos/fongap-labs/other/actions/runs/42`,
  ])
    await scoped.get(path);
  assert.equal(source.requested.length, 3, "non-exact paths never reuse a run");
});

test("completed PR run reuse cannot bypass per-context workflow or signed timestamp checks", async () => {
  const source = runReader([controlRun({ path: ".github/workflows/handle-pr-dispatch.yml" })]);
  const scoped = completedPrRunReader(source, controlRepository);
  assert.equal(
    await hasVerifiedControlStatus(scoped, evidenceStatus(), "CI Evidence", {
      ...noDelay,
      controlRepository,
    }),
    true
  );
  assert.equal(
    await hasVerifiedControlStatus(scoped, evidenceStatus(), "CI Evidence", {
      ...noDelay,
      controlRepository,
      workflowPaths: [".github/workflows/central-ci-dispatch.yml"],
    }),
    false,
    "cached run must still be validated against the required publisher workflow"
  );
  assert.equal(
    await hasVerifiedControlStatus(
      scoped,
      evidenceStatus({ created_at: "2026-12-01T00:00:00Z" }),
      "CI Evidence",
      { ...noDelay, controlRepository }
    ),
    false,
    "cached run cannot satisfy a status outside its real execution window"
  );
  assert.equal(source.requested.length, 1);
});

test("completed PR run cache rejects mismatched response ID and retries independently", async () => {
  const runPath = `repos/${controlRepository}/actions/runs/42`;
  const source = runReader([
    controlRun({ id: 99, path: ".github/workflows/handle-pr-dispatch.yml" }),
    controlRun({ id: 42, path: ".github/workflows/handle-pr-dispatch.yml" }),
  ]);
  const scoped = completedPrRunReader(source, controlRepository);
  const wrong = await scoped.get(runPath);
  assert.equal((wrong as { id: number }).id, 99);
  assert.equal(((await scoped.get(runPath)) as { id: number }).id, 42);
  assert.equal(((await scoped.get(runPath)) as { id: number }).id, 42);
  assert.equal(source.requested.length, 2, "only the matching verified run may be reused");
});

test("verified successful control run identity must match the signed status URL", async () => {
  const reader = runReader([controlRun({ id: 43 })]);
  const failures: string[] = [];
  const result = await hasVerifiedCiEvidence(reader, evidenceStatus(), {
    ...noDelay,
    ...verified,
    trace: (step) => failures.push(step),
  });
  assert.equal(result, false);
  assert.equal(failures.at(-1), "run-mismatch");
  assert.equal(reader.requested.length, 1);
});

test("signed PR CI scope binds the target branch and every immutable snapshot field", async () => {
  const scope = {
    repository: targetRepository,
    prNumber: 7,
    targetBranch: stableBranch,
    baseSha: "b".repeat(40),
    headSha: targetSha,
    mergeSha: "c".repeat(40),
  };
  const description = prCiScopeDescription(scope);
  const receipt = evidenceStatus({ description });
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), receipt, {
      ...noDelay,
      expectedPrScope: scope,
    }),
    true
  );
  for (const expectedPrScope of [
    { ...scope, repository: "other/repo" },
    { ...scope, prNumber: 8 },
    { ...scope, targetBranch: betaBranch },
    { ...scope, baseSha: "d".repeat(40) },
    { ...scope, headSha: "e".repeat(40) },
    { ...scope, mergeSha: "f".repeat(40) },
  ]) {
    const reader = runReader([controlRun()]);
    assert.equal(
      await hasVerifiedCiEvidence(reader, receipt, { ...noDelay, expectedPrScope }),
      false
    );
    assert.deepEqual(reader.requested, []);
  }
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), evidenceStatus(), {
      ...noDelay,
      expectedPrScope: scope,
    }),
    false
  );
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), evidenceStatus(), noDelay),
    true
  );
  assert.throws(() => prCiScopeDescription({ ...scope, mergeSha: "" }), /Invalid PR CI snapshot/);
  assert.throws(
    () => prCiScopeDescription({ ...scope, targetBranch: "other" }),
    /Invalid PR CI snapshot/
  );
});

test("explicit expectedBranch selects branch-specific CI evidence after a default switch", async () => {
  const delta = "fongap-labs/delta";
  const mainEvidence = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "main CI Evidence",
          state: "success",
          target_url: evidenceRunUrl,
          created_at: "2026-10-02T13:11:43Z",
        },
      ],
    },
    delta,
    targetSha
  );
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), mainEvidence, {
      ...noDelay,
      targetRepository: delta,
      expectedBranch: "main",
    }),
    true
  );
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), mainEvidence, {
      ...noDelay,
      targetRepository: delta,
    }),
    false,
    "without an explicit branch, post-switch evidence defaults to custom"
  );
  const customEvidence = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "custom CI Evidence",
          state: "success",
          target_url: evidenceRunUrl,
          created_at: "2026-10-02T13:11:43Z",
        },
      ],
    },
    delta,
    targetSha
  );
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), customEvidence, {
      ...noDelay,
      targetRepository: delta,
      expectedBranch: "custom",
    }),
    true
  );
  assert.equal(
    await hasVerifiedCiEvidence(runReader([controlRun()]), customEvidence, {
      ...noDelay,
      targetRepository: delta,
      expectedBranch: "main",
    }),
    false
  );
});

test("live CI scope rejects stale merge parents and unadmitted PR direction", async () => {
  const scope = {
    repository: targetRepository,
    prNumber: 7,
    targetBranch: stableBranch,
    baseSha: "b".repeat(40),
    headSha: targetSha,
    mergeSha: "c".repeat(40),
  };
  const prefix = `repos/${targetRepository}`;
  const pull = {
    state: "open",
    head: { ref: "fix/example", sha: scope.headSha },
    base: { ref: stableBranch, repo: { full_name: targetRepository } },
  };
  const responses = new Map<string, unknown>([
    [`${prefix}/pulls/7`, pull],
    [`${prefix}/branches/${stableBranch}`, { commit: { sha: scope.baseSha } }],
    [`${prefix}/git/ref/pull/7/merge`, { object: { sha: scope.mergeSha } }],
    [
      `${prefix}/git/commits/${scope.mergeSha}`,
      { sha: scope.mergeSha, parents: [{ sha: scope.baseSha }, { sha: scope.headSha }] },
    ],
  ]);
  const reader = {
    async get(path: string): Promise<unknown> {
      assert.ok(responses.has(path), path);
      return responses.get(path);
    },
  };
  assert.deepEqual(await readCurrentPrCiScope(reader, targetRepository, 7, targetSha), scope);
  responses.set(`${prefix}/branches/${stableBranch}`, { commit: { sha: "d".repeat(40) } });
  assert.equal(await readCurrentPrCiScope(reader, targetRepository, 7, targetSha), undefined);
  responses.set(`${prefix}/pulls/7`, { ...pull, base: { ...pull.base, ref: betaBranch } });
  await assert.rejects(
    readCurrentPrCiScope(reader, targetRepository, 7, targetSha),
    /no longer matches/
  );
});

test("merge group validation binds the branch, PR, base, ref and tree", async () => {
  for (const targetBranch of [stableBranch, betaBranch]) {
    const approved = {
      repository: targetRepository,
      prNumber: 7,
      targetBranch,
      baseSha: "b".repeat(40),
      headSha: targetSha,
      mergeSha: "c".repeat(40),
    };
    const prefix = `repos/${targetRepository}`;
    const group = {
      baseRef: `refs/heads/${targetBranch}`,
      baseSha: approved.baseSha,
      headRef: `refs/heads/gh-readonly-queue/${targetBranch}/pr-7-${approved.headSha}`,
      headSha: "d".repeat(40),
    };
    const queuePath = `${prefix}/git/ref/${group.headRef.slice("refs/".length)}`;
    const queueCommitPath = `${prefix}/git/commits/${group.headSha}`;
    const tree = { sha: "e".repeat(40) };
    const pull = {
      state: "open",
      head: { ref: "fix/example", sha: approved.headSha, repo: { full_name: targetRepository } },
      base: { ref: targetBranch, repo: { full_name: targetRepository } },
    };
    const snapshot = {
      sha: approved.mergeSha,
      parents: [{ sha: approved.baseSha }, { sha: approved.headSha }],
      tree,
    };
    const queueCommit = {
      sha: group.headSha,
      parents: [{ sha: approved.baseSha }],
      tree,
    };
    const queueRef = { ref: group.headRef, object: { sha: group.headSha } };
    const responses = new Map<string, unknown>([
      [`${prefix}/pulls/7`, pull],
      [`${prefix}/branches/${targetBranch}`, { commit: { sha: approved.baseSha } }],
      [`${prefix}/git/ref/pull/7/merge`, { object: { sha: approved.mergeSha } }],
      [`${prefix}/git/commits/${approved.mergeSha}`, snapshot],
      [queuePath, queueRef],
      [queueCommitPath, queueCommit],
    ]);
    const reader = {
      async get(path: string): Promise<unknown> {
        assert.ok(responses.has(path), path);
        return responses.get(path);
      },
    };
    assert.equal(await verifyMergeGroupSnapshot(reader, approved, group), true);
    assert.equal(
      await verifyMergeGroupSnapshot(reader, approved, group, async () => approved),
      true
    );
    assert.equal(
      await verifyMergeGroupSnapshot(reader, approved, group, async () => ({
        ...approved,
        baseSha: "f".repeat(40),
      })),
      false
    );
    const run = {
      id: 42,
      event: "merge_group",
      status: "completed",
      conclusion: "success",
      path: mergeGroupWorkflowPath,
      head_branch: group.headRef.slice("refs/heads/".length),
      head_sha: group.headSha,
      repository: { full_name: targetRepository },
      head_repository: { full_name: targetRepository },
    };
    assert.deepEqual(mergeGroupRunIdentity(targetRepository, run), {
      targetBranch,
      prNumber: approved.prNumber,
      headRef: group.headRef,
      headSha: group.headSha,
    });
    for (const changed of [
      { ...run, event: "push" },
      { ...run, path: ".github/workflows/other.yml" },
      { ...run, head_repository: { full_name: "other/repo" } },
      { ...run, head_branch: "gh-readonly-queue/release/pr-7-aaaaaaa" },
      { ...run, conclusion: "failure" },
      { ...run, head_sha: "invalid" },
    ]) {
      assert.equal(mergeGroupRunIdentity(targetRepository, changed), undefined);
    }
    for (const changed of [
      {
        ...group,
        baseRef:
          targetBranch === betaBranch
            ? `refs/heads/${stableBranch}`
            : `refs/heads/${betaBranch}`,
      },
      { ...group, baseSha: "f".repeat(40) },
      { ...group, headRef: group.headRef.replace("/pr-7-", "/pr-8-") },
      { ...group, headSha: approved.headSha },
    ]) {
      assert.equal(await verifyMergeGroupSnapshot(reader, approved, changed), false);
    }
    for (const changed of [
      { ...queueCommit, tree: { sha: "f".repeat(40) } },
      { ...queueCommit, parents: [{ sha: "f".repeat(40) }] },
      { ...queueCommit, parents: [{ sha: approved.baseSha }, { sha: "f".repeat(40) }] },
    ]) {
      responses.set(queueCommitPath, changed);
      assert.equal(await verifyMergeGroupSnapshot(reader, approved, group), false);
    }
    responses.set(queueCommitPath, queueCommit);
    responses.set(queuePath, { ...queueRef, object: { sha: "f".repeat(40) } });
    assert.equal(await verifyMergeGroupSnapshot(reader, approved, group), false);
  }
});

test("signed write guard identities are scoped to governed branches", () => {
  assert.equal(managedBranchWriteContext(controlRepository, stableBranch), "Main Write Guard");
  assert.equal(managedBranchWriteContext(controlRepository, betaBranch), "Main Write Guard");
  assert.throws(
    () => managedBranchWriteContext(controlRepository, "unmanaged-feature"),
    /Invalid managed branch/
  );
  const context = managedBranchWriteContext(controlRepository, stableBranch);
  const status = attestFixtureStatuses(
    { context, state: "success", target_url: evidenceRunUrl },
    targetRepository,
    targetSha
  );
  const subject = { repository: targetRepository, sha: targetSha, context };
  assert.equal(hasValidStatusAttestation(status, subject), true);
  assert.equal(
    hasValidStatusAttestation(status, { ...subject, context: "Beta Write Guard" }),
    false
  );
  assert.equal(
    hasValidStatusAttestation(
      { ...status, context: "Beta Write Guard" },
      { ...subject, context: "Beta Write Guard" }
    ),
    false
  );
});

test("beta CI requires its own signed status and exact PR scope", async () => {
  const main = {
    repository: targetRepository,
    prNumber: 7,
    targetBranch: stableBranch,
    baseSha: "b".repeat(40),
    headSha: targetSha,
    mergeSha: "c".repeat(40),
  };
  const beta = { ...main, targetBranch: betaBranch };
  const mainEvidence = evidenceStatus({ description: prCiScopeDescription(main) });
  const betaEvidence = evidenceStatus({
    context: "Next CI Evidence",
    description: prCiScopeDescription(beta),
  });
  for (const [scope, receipt, expected] of [
    [main, mainEvidence, true],
    [beta, betaEvidence, true],
    [main, betaEvidence, false],
    [beta, mainEvidence, false],
    [beta, evidenceStatus({ description: prCiScopeDescription(beta) }), false],
    [beta, evidenceStatus({ context: "Next CI Evidence" }), false],
  ] as const) {
    assert.equal(
      await hasVerifiedCiEvidence(runReader([controlRun()]), receipt, {
        ...noDelay,
        expectedPrScope: scope,
      }),
      expected
    );
  }
  assert.equal(
    await hasVerifiedControlStatus(
      runReader([controlRun()]),
      betaEvidence,
      "Next CI Evidence",
      noDelay
    ),
    true
  );
  assert.equal(
    await hasVerifiedControlStatus(
      runReader([controlRun()]),
      betaEvidence,
      "CI Evidence",
      noDelay
    ),
    false
  );
});

test("CI status producer refuses a mismatched branch and an unscoped dev success", () => {
  const env = {
    AW_CI_SCOPE_PR_NUMBER: "7",
    AW_CI_SCOPE_BRANCH: betaBranch,
    AW_CI_SCOPE_BASE_SHA: "b".repeat(40),
    AW_CI_SCOPE_MERGE_SHA: "c".repeat(40),
  };
  assert.match(
    resolveCiSuccessDescription(targetRepository, targetSha, "Next CI Evidence", "ok", env),
    /^scope-v1=/
  );
  assert.throws(
    () => resolveCiSuccessDescription(targetRepository, targetSha, "CI Evidence", "ok", env),
    /context does not match/
  );
  assert.throws(
    () => resolveCiSuccessDescription(targetRepository, targetSha, "Next CI Evidence", "ok", {}),
    /context does not match/
  );
  assert.equal(
    resolveCiSuccessDescription(targetRepository, targetSha, "CI Evidence", "ok", {}),
    "ok"
  );
  // Beta head evidence is the release source proof and stays unscoped without a PR snapshot.
  assert.equal(
    resolveCiSuccessDescription(targetRepository, targetSha, "Next CI Evidence", "ok", {
      AW_CI_SCOPE_BRANCH: betaBranch,
    }),
    "ok"
  );
  assert.throws(
    () =>
      resolveCiSuccessDescription(targetRepository, targetSha, "Next CI Evidence", "ok", {
        AW_CI_SCOPE_BRANCH: "dev",
      }),
    /context does not match/
  );
});

test("merge group CI evidence binds the queue ref, base and combined commit", () => {
  const headRef = `refs/heads/gh-readonly-queue/${betaBranch}/pr-7-${"b".repeat(40)}`;
  const env = {
    AW_CI_SCOPE_BRANCH: betaBranch,
    AW_CI_SCOPE_BASE_SHA: "b".repeat(40),
    AW_CI_SCOPE_MERGE_GROUP_REF: headRef,
  };
  const scope = {
    repository: targetRepository,
    targetBranch: betaBranch,
    headRef,
    baseSha: "b".repeat(40),
    headSha: targetSha,
  };
  const description = resolveCiSuccessDescription(
    targetRepository,
    targetSha,
    "Next CI Evidence",
    "ok",
    env
  );
  assert.equal(description, mergeGroupCiScopeDescription(scope));
  assert.match(description, /^queue-v1=/);
  assert.notEqual(
    description,
    prCiScopeDescription({
      repository: targetRepository,
      prNumber: 7,
      targetBranch: betaBranch,
      baseSha: "b".repeat(40),
      headSha: targetSha,
      mergeSha: targetSha,
    })
  );
  assert.notEqual(
    mergeGroupCiScopeDescription({ ...scope, headSha: "c".repeat(40) }),
    description,
    "a rebuilt queue entry must not reuse earlier evidence"
  );
  assert.throws(
    () =>
      resolveCiSuccessDescription(targetRepository, targetSha, "Next CI Evidence", "ok", {
        ...env,
        AW_CI_SCOPE_PR_NUMBER: "7",
      }),
    /cannot carry a PR snapshot/
  );
  assert.throws(
    () => resolveCiSuccessDescription(targetRepository, targetSha, "CI Evidence", "ok", env),
    /context does not match/
  );
  for (const invalid of [
    { ...scope, targetBranch: stableBranch },
    { ...scope, headRef: "refs/heads/feature/topic" },
    { ...scope, headRef: `refs/heads/gh-readonly-queue/legacy/pr-7-${"b".repeat(40)}` },
    { ...scope, baseSha: targetSha },
    { ...scope, baseSha: "" },
  ]) {
    assert.throws(() => mergeGroupCiScopeDescription(invalid), /Invalid merge group CI scope/);
  }
});


test("publication reuses exact merged main queue evidence, not unmerged or mismatched evidence", async () => {
  const baseSha = "b".repeat(40);
  const scope = {
    repository: targetRepository,
    targetBranch: stableBranch,
    headRef: `refs/heads/gh-readonly-queue/${stableBranch}/pr-7-${baseSha}`,
    baseSha,
    headSha: targetSha,
  };
  const response = evidenceStatus({ description: mergeGroupCiScopeDescription(scope) });
  const pull = {
    number: 7,
    merge_commit_sha: targetSha,
    merged_at: "2026-10-02T13:12:00Z",
    base: { ref: stableBranch, repo: { full_name: targetRepository } },
  };
  let pulls = [pull];
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path.endsWith("/status")) return response;
      if (path.endsWith("/pulls")) return pulls;
      if (path.includes("/git/commits/")) {
        return { sha: targetSha, parents: [{ sha: baseSha }] };
      }
      return controlRun();
    },
  };
  await requireVerifiedCiEvidence(reader, targetRepository, targetSha, noDelay);
  for (const invalid of [
    [],
    [{ ...pull, merged_at: "" }],
    [{ ...pull, merge_commit_sha: baseSha }],
    [{ ...pull, number: 8 }],
    [{ ...pull, base: { ...pull.base, ref: betaBranch } }],
  ]) {
    pulls = invalid;
    await assert.rejects(
      requireVerifiedCiEvidence(reader, targetRepository, targetSha, noDelay),
      /not produced by a successful Action Worker CI run/
    );
  }
});
