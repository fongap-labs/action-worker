import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  artifactName,
  candidatePullIsConsumable,
  expectedDigests,
  expectedRunName,
  trustedRunMatches,
  validationStages,
} from "../scripts/dsh-upstream-report-consumer.ts";
import type { DshCandidateRecord } from "../scripts/state-ledger.ts";

const candidate: DshCandidateRecord = {
  candidate_key: `dsh-${"a".repeat(64)}`,
  target_repository: "fongap-labs/delta",
  target_branch: "custom",
  upstream_repository: "deepseek-ai/deepseek-harness",
  version: "0.3.0-rc.4",
  tag: "dsh-v0.3.0-rc.4",
  commit_sha: "b".repeat(40),
  status: "PR_OPEN",
  first_seen_at: "2026-12-23T12:00:00.000Z",
  updated_at: "2026-12-23T12:00:00.000Z",
  pr_number: 27,
  reason: null,
  rejected_at: null,
};

const baseSha = "c".repeat(40);
const headSha = "d".repeat(40);
const verifierSha = "e".repeat(40);
const runName = expectedRunName(candidate, "L1", 27, baseSha, headSha);

test("run and artifact identities include candidate, tier, PR base, and PR head", () => {
  assert.equal(
    runName,
    `DSH 0.3.0-rc.4 L1 PR #27 base-${baseSha} head-${headSha}`,
  );
  assert.equal(artifactName(27, headSha, "L1"), `dsh-validation-27-${headSha}-L1`);
});

test("validation stages require ordered L1, L2, and L3 reports bound to the candidate PR", () => {
  const stages = validationStages(candidate, 27, baseSha, headSha);
  assert.deepEqual(stages.map((stage) => stage.tier), ["L1", "L2", "L3"]);
  for (const stage of stages) {
    assert.equal(
      stage.expectedName,
      `DSH 0.3.0-rc.4 ${stage.tier} PR #27 base-${baseSha} head-${headSha}`,
    );
    assert.equal(
      stage.expectedArtifact,
      `dsh-validation-27-${headSha}-${stage.tier}`,
    );
  }
});

test("only the exact trusted custom workflow run matches the candidate identity", () => {
  const run = {
    repository: { full_name: "fongap-labs/delta" },
    workflow_id: 11,
    event: "workflow_dispatch",
    head_branch: "custom",
    head_sha: verifierSha,
    path: ".github/workflows/dsh-upstream-validation.yml@refs/heads/custom",
    name: runName,
    display_title: runName,
    id: 991,
    run_attempt: 1,
  };
  assert.equal(trustedRunMatches(run, runName, "fongap-labs/delta", "custom"), true);
  assert.equal(
    trustedRunMatches({ ...run, display_title: `${runName} stale` }, runName, "fongap-labs/delta", "custom"),
    false,
  );
  assert.equal(
    trustedRunMatches({ ...run, head_branch: "main" }, runName, "fongap-labs/delta", "custom"),
    false,
  );
});

test("candidate PR consumption accepts open drafts and merged snapshots with the exact target identity", () => {
  const pull = (overrides: Record<string, unknown> = {}) => ({
    number: 27,
    state: "open",
    merged: false,
    draft: true,
    base: { ref: "custom", sha: baseSha, repo: { full_name: "fongap-labs/delta" } },
    head: { sha: headSha, repo: { full_name: "fongap-labs/delta" } },
    ...overrides,
  });
  assert.equal(candidatePullIsConsumable(pull(), 27, "fongap-labs/delta", "custom"), true);
  assert.equal(
    candidatePullIsConsumable(pull({ state: "closed", merged: true }), 27, "fongap-labs/delta", "custom"),
    true,
  );
  assert.equal(
    candidatePullIsConsumable(pull({ state: "closed", merged: false }), 27, "fongap-labs/delta", "custom"),
    false,
  );
  assert.equal(candidatePullIsConsumable(pull({ number: 28 }), 27, "fongap-labs/delta", "custom"), false);
  assert.equal(
    candidatePullIsConsumable(
      pull({ base: { ref: "main", sha: baseSha, repo: { full_name: "fongap-labs/delta" } } }),
      27,
      "fongap-labs/delta",
      "custom",
    ),
    false,
  );
});

test("policy, verifier, and environment digests match the trusted report formulas", () => {
  const inputs = {
    baselineLock: "base lock\n",
    candidateLock: "candidate lock\n",
    reviewedSurface: "surface\n",
    capabilityDecisions: "decisions\n",
    verifier: "verifier\n",
    upstreamSurfaceAudit: "surface audit\n",
    capabilityDecisionAudit: "decision audit\n",
    nodeVersion: "26.13.1\n",
  };
  const digest = (value: string) => `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
  const result = expectedDigests(inputs);
  assert.equal(
    result.policy,
    digest(JSON.stringify({
      baselineLock: inputs.baselineLock,
      candidateLock: inputs.candidateLock,
      reviewedSurface: inputs.reviewedSurface,
      capabilityDecisions: inputs.capabilityDecisions,
    })),
  );
  assert.equal(
    result.tests,
    digest(JSON.stringify({
      verifier: inputs.verifier,
      upstreamSurfaceAudit: inputs.upstreamSurfaceAudit,
      capabilityDecisionAudit: inputs.capabilityDecisionAudit,
    })),
  );
  assert.equal(
    result.environment,
    digest(JSON.stringify({ platform: "linux", arch: "x64", node: "v26.13.1" })),
  );
  assert.throws(() => expectedDigests({ ...inputs, nodeVersion: "unknown" }), /Node version/u);
});
