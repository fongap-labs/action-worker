import assert from "node:assert/strict";
import { test } from "node:test";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";
import { requireVerifiedCiEvidence } from "../scripts/ci-evidence.ts";
import {
  assertBetaDeployIngress,
  assertExpectedRepository,
  parseDeployRequest,
} from "../scripts/validate-deploy-source.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";

test("deploy dispatch is exact and repository binding is executor-owned", () => {
  const request = {
    schema_version: "1",
    request_id: "deploy-123",
    source_repository: "fongap-labs/action-worker",
    source_sha: sha,
  };
  const parsed = parseDeployRequest(request);
  assert.deepEqual(parsed, request);
  assert.doesNotThrow(() => assertExpectedRepository(parsed, ""));
  assert.doesNotThrow(() => assertExpectedRepository(parsed, "fongap-labs/action-worker"));
  assert.throws(() => assertExpectedRepository(parsed, "fongap-labs/other"));
  assert.throws(() => parseDeployRequest({ ...request, extra: true }));
});

test("deploy evidence must be verified against a successful Action Worker CI run", async () => {
  const targetRepository = "fongap-labs/ai-gateway";
  const deploySha = "b".repeat(40);
  const statusPath = `repos/${targetRepository}/commits/${deploySha}/status`;
  const status = {
    statuses: [
      {
        context: "CI Evidence",
        state: "success",
        target_url: "https://github.com/fongap-labs/action-worker/actions/runs/123",
        created_at: "2026-10-02T13:11:43Z",
      },
    ],
  };
  const run = {
    id: 123,
    repository: { full_name: "fongap-labs/action-worker" },
    path: ".github/workflows/central-ci-dispatch.yml",
    head_branch: "main",
    status: "completed",
    conclusion: "success",
    run_started_at: "2026-10-02T13:10:15Z",
    updated_at: "2026-10-02T13:11:57Z",
  };
  const readerFor = (payload: unknown, runValue: unknown) => ({
    get: async (path: string) =>
      path === statusPath
        ? attestFixtureStatuses(payload, targetRepository, deploySha)
        : runValue,
  });

  await requireVerifiedCiEvidence(readerFor(status, run), targetRepository, deploySha);
  for (const [payload, runValue] of [
    [{ statuses: [{ ...status.statuses[0], state: "failure" }] }, run],
    [{ statuses: [{ ...status.statuses[0], target_url: "https://example.invalid/run/123" }] }, run],
    [{ statuses: [{ ...status.statuses[0], context: "ci-evidence" }] }, run],
    [status, { ...run, path: ".github/workflows/validate-ci.yml" }],
    [status, { ...run, conclusion: "failure" }],
  ] as const) {
    await assert.rejects(
      requireVerifiedCiEvidence(readerFor(payload, runValue), targetRepository, deploySha)
    );
  }
});

test("a deploy request may name a product, an environment and a trigger, and nothing else", () => {
  const request = {
    schema_version: "1",
    request_id: "deploy-456",
    source_repository: "fongap-labs/action-worker",
    source_sha: sha,
  };
  for (const extra of [
    { product: "" },
    { product: "alpha" },
    { environment: "" },
    { environment: "staging" },
    { trigger: "manual" },
    { trigger: "push" },
    { trigger: "schedule" },
  ]) {
    assert.doesNotThrow(() => parseDeployRequest({ ...request, ...extra }), JSON.stringify(extra));
  }
  for (const extra of [
    { product: "../alpha" },
    { product: "a/b" },
    { product: 1 },
    { environment: "Production" },
    { environment: "staging/x" },
    { trigger: "hourly" },
    { trigger: 1 },
    { unknown: "x" },
  ]) {
    assert.throws(() => parseDeployRequest({ ...request, ...extra }), JSON.stringify(extra));
  }
});

test("Beta deploy requests bind the beta branch and authorized ingress", () => {
  const sourceRepository = "fongap-labs/delta";
  const betaBranch = (repositoryBranches(sourceRepository).find((record) => !record.isDefault && record.channels.includes("beta")) ?? repositoryBranches(sourceRepository).find((record) => record.channels.includes("beta")))!.branch;
  const request = {
    schema_version: "1",
    request_id: "deploy-beta-1",
    source_repository: sourceRepository,
    source_sha: sha,
    source_branch: betaBranch,
    environment: "beta",
    trigger: "manual",
  };
  assert.deepEqual(parseDeployRequest(request), request);
  assert.doesNotThrow(() =>
    assertBetaDeployIngress(parseDeployRequest(request), "workflow_dispatch")
  );
  assert.throws(() => assertBetaDeployIngress(parseDeployRequest(request), "repository_dispatch"));
  const scheduled = parseDeployRequest({ ...request, trigger: "schedule" });
  assert.doesNotThrow(() => assertBetaDeployIngress(scheduled, "repository_dispatch"));
  assert.throws(() => assertBetaDeployIngress(scheduled, "workflow_dispatch"));
  const pushed = parseDeployRequest({ ...request, trigger: "push" });
  assert.doesNotThrow(() => assertBetaDeployIngress(pushed, "repository_dispatch"));
  assert.throws(() => assertBetaDeployIngress(pushed, "workflow_dispatch"));
  for (const change of [
    { trigger: undefined },
    { environment: "Production" },
  ]) {
    assert.throws(() => parseDeployRequest({ ...request, ...change }));
  }
  // Every governed line that declares the channel may deploy it, including the default line.
  const defaultLine = repositoryBranches(sourceRepository).find((record) => record.isDefault)!.branch;
  assert.doesNotThrow(() =>
    parseDeployRequest({ ...request, source_branch: defaultLine })
  );
});
