import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertContractBinding,
  assertDistributionArtifacts,
  assertDistributionSource,
  assertPolicyCompatibility,
  contractDigest,
  engineTarget,
  expectedBranchPolicyOutput,
  loadDistributionPolicy,
  parseEngineOutput,
  REQUIRED_ENGINE_TARGETS,
  rolePolicy,
} from "../scripts/verify-engine-contract.ts";
import { parseDistributionPolicy } from "../scripts/fetch-engine-artifact.ts";

test("engine distribution publishes only verified source-addressed public binaries", () => {
  const workflow = readFileSync(".github/workflows/engine-distribution.yml", "utf8");
  assert.match(workflow, /branches: \[main\]/);
  assert.match(workflow, /needs: rust-engine-binaries/);
  assert.match(workflow, /sha256sum --check --status/);
  assert.match(workflow, /actual.*==.*GITHUB_SHA/);
  assert.match(workflow, /tag="engine-\$GITHUB_SHA"/);
  assert.doesNotMatch(workflow, /release (?:upload|delete)|--clobber/);
});

const rulesets = {
  branch_roles: { stable: "trunk", beta: "preview", canary: "canary" },
};
const gateContract = {
  branch_status_contexts: {
    stable: {
      pr_governance: "PR Governance",
      ci_evidence: "CI Evidence",
      merge_validation: "validate-merge",
    },
    beta: {
      pr_governance: "Beta PR Governance",
      ci_evidence: "Beta CI Evidence",
      merge_validation: "validate-merge-beta",
    },
    canary: {
      pr_governance: "Canary PR Governance",
      ci_evidence: "Canary CI Evidence",
      merge_validation: "validate-merge-canary",
    },
  },
};

test("runner targets are explicit and unsupported platforms fail closed", () => {
  assert.equal(engineTarget("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(engineTarget("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(engineTarget("linux", "arm64"), "aarch64-unknown-linux-gnu");
  assert.equal(engineTarget("darwin", "arm64"), "aarch64-apple-darwin");
  assert.equal(engineTarget("darwin", "x64"), "x86_64-apple-darwin");
  assert.throws(() => engineTarget("freebsd", "x64"), /Unsupported runner platform/);
});

test("declared roles and branch names come only from policy", () => {
  const policy = rolePolicy(rulesets, gateContract);
  assert.deepEqual(policy.branches, { stable: "trunk", beta: "preview", canary: "canary" });
  const expected = expectedBranchPolicyOutput(policy);
  assert.equal(expected.get("STABLE_BRANCH"), "trunk");
  assert.equal(expected.get("BETA_BRANCH"), "preview");
  assert.equal(expected.get("CANARY_MERGE_GATE"), "validate-merge-canary");
  assert.equal(expected.get("MANAGED_BRANCHES"), JSON.stringify(["trunk", "preview", "canary"]));
});

test("invalid or duplicate branch declarations are refused", () => {
  assert.throws(() => rolePolicy({ branch_roles: { stable: "main", beta: "main" } }, gateContract), /invalid/);
  assert.throws(() => rolePolicy({ branch_roles: { "Stable Role": "main" } }, gateContract), /invalid/);
  assert.throws(() => rolePolicy({ branch_roles: { stable: "main" } }, {}), /status contexts/);
  assert.throws(
    () =>
      rolePolicy(
        { branch_roles: { stable: "main" } },
        { branch_status_contexts: { stable: { pr_governance: "PR Governance" } } }
      ),
    /missing or unsupported/
  );
  assert.throws(
    () => rolePolicy({ branch_roles: { beta: "next" } }, gateContract),
    /invalid/
  );
  assert.throws(
    () =>
      rolePolicy(
        { branch_roles: { stable: "main" } },
        {
          branch_status_contexts: {
            stable: gateContract.branch_status_contexts.stable,
            retired: gateContract.branch_status_contexts.beta,
          },
        }
      ),
    /undeclared/
  );
});

test("engine output is parsed strictly", () => {
  const parsed = parseEngineOutput("STABLE_BRANCH=main\nBETA_BRANCH=next\n");
  assert.equal(parsed.get("STABLE_BRANCH"), "main");
  assert.throws(() => parseEngineOutput("not-an-assignment"), /malformed/);
  assert.throws(() => parseEngineOutput("stable=main"), /malformed/);
  assert.throws(() => parseEngineOutput("STABLE_BRANCH=main\nSTABLE_BRANCH=other"), /malformed/);
});

test("compatibility requires every declared role and context", () => {
  const expected = expectedBranchPolicyOutput(rolePolicy(rulesets, gateContract));
  const actual = new Map(expected);
  assert.doesNotThrow(() => assertPolicyCompatibility(actual, expected));
  actual.set("MANAGED_BRANCHES", JSON.stringify(["canary", "trunk", "preview"]));
  assert.doesNotThrow(() => assertPolicyCompatibility(actual, expected));

  const missing = new Map(expected);
  missing.delete("CANARY_BRANCH");
  assert.throws(() => assertPolicyCompatibility(missing, expected), /does not support/);

  const wrong = new Map(expected);
  wrong.set("STABLE_MERGE_GATE", "validate-merge-next");
  assert.throws(() => assertPolicyCompatibility(wrong, expected), /does not match/);

  const extra = new Map(expected);
  extra.set("DEVELOPMENT_BRANCH", "dev");
  assert.throws(() => assertPolicyCompatibility(extra, expected), /undeclared branch role/);

  const unmanaged = new Map(expected);
  unmanaged.set("MANAGED_BRANCHES", JSON.stringify(["trunk", "preview"]));
  assert.throws(() => assertPolicyCompatibility(unmanaged, expected), /does not manage/);
  unmanaged.set("MANAGED_BRANCHES", JSON.stringify(["trunk", "preview", "other"]));
  assert.throws(() => assertPolicyCompatibility(unmanaged, expected), /does not manage/);
  unmanaged.set("MANAGED_BRANCHES", "invalid");
  assert.throws(() => assertPolicyCompatibility(unmanaged, expected), /does not manage/);
});

test("distribution source binds the run to the pinned SHA and workflow", () => {
  const policy = parseDistributionPolicy({
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    distribution_run_id: 1,
    source_repository: "fongap-labs/action-worker",
    source_workflow: "packaging-native-integration.yml",
    source_sha: "a".repeat(40),
    contract_schema_version: 1,
    contract_sha256: "b".repeat(64),
    artifact_prefix: "rust-engine-",
  });
  const run = {
    head_sha: policy.source_sha,
    path: ".github/workflows/packaging-native-integration.yml",
    repository: { full_name: policy.source_repository },
    status: "completed",
  };
  assert.doesNotThrow(() => assertDistributionSource(run, policy));
  assert.throws(() => assertDistributionSource({ ...run, head_sha: "b".repeat(40) }, policy), /source SHA/);
  assert.throws(() => assertDistributionSource({ ...run, path: ".github/workflows/other.yml" }, policy), /source workflow/);
  assert.throws(() => assertDistributionSource({ ...run, repository: { full_name: "other/repo" } }, policy), /source repository/);
  assert.throws(() => assertDistributionSource({ ...run, status: "in_progress" }, policy), /not complete/);
});

test("checked-in engine distribution binds the current gate contract", () => {
  const policy = loadDistributionPolicy();
  const contract: unknown = JSON.parse(
    readFileSync(new URL("../policies/gate-contract.json", import.meta.url), "utf8")
  );
  assert.doesNotThrow(() => assertContractBinding(policy, contract));
});

test("distribution binds the gate contract version and canonical digest", () => {
  const contract = {
    schema_version: 1,
    branch_status_contexts: { stable: { ci_evidence: "CI Evidence" } },
  };
  const policy = parseDistributionPolicy({
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    distribution_run_id: 1,
    source_repository: "fongap-labs/action-worker",
    source_workflow: "packaging-native-integration.yml",
    source_sha: "a".repeat(40),
    contract_schema_version: 1,
    contract_sha256: contractDigest(contract),
    artifact_prefix: "rust-engine-",
  });
  assert.doesNotThrow(() => assertContractBinding(policy, contract));
  assert.throws(() => assertContractBinding(policy, { ...contract, schema_version: 2 }), /does not bind/);
  assert.throws(
    () => assertContractBinding(policy, { ...contract, branch_status_contexts: {} }),
    /does not bind/
  );
});

test("distribution inventory must contain every required platform artifact from the pinned run", () => {
  const policy = parseDistributionPolicy({
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    distribution_run_id: 77,
    source_repository: "fongap-labs/action-worker",
    source_workflow: "packaging-native-integration.yml",
    source_sha: "a".repeat(40),
    contract_schema_version: 1,
    contract_sha256: "b".repeat(64),
    artifact_prefix: "rust-engine-",
  });
  const artifacts = REQUIRED_ENGINE_TARGETS.map((target, index) => ({
    id: index + 1,
    name: `rust-engine-${target}`,
    archive_download_url: "url",
    workflow_run: { id: 77, head_sha: policy.source_sha },
  }));
  assert.doesNotThrow(() => assertDistributionArtifacts(artifacts, policy));
  assert.throws(
    () => assertDistributionArtifacts(artifacts.slice(1), policy),
    /missing or ambiguous/
  );
  const wrongSource = artifacts.map((artifact, index) =>
    index === 0 ? { ...artifact, workflow_run: { id: 77, head_sha: "c".repeat(40) } } : artifact
  );
  assert.throws(() => assertDistributionArtifacts(wrongSource, policy), /pinned source run/);
  assert.throws(() => assertDistributionArtifacts({}, policy), /malformed/);
});
