import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  gateContextsForBranch,
  gateRoles,
  loadGateContract,
  parseGateContract,
  requiredGateContexts,
  workflowTrustRoles,
} from "../scripts/governance-gate-contract.ts";
import { governedBranches, readBranchPolicy } from "../scripts/branch-publication-policy.ts";

function fixture(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL("../policies/gate-contract.json", import.meta.url), "utf8")
  ) as Record<string, unknown>;
}

const control = "fongap-labs/action-worker";

test("gate identities and trusted publishers are declared in one versioned policy", () => {
  const contract = loadGateContract();
  assert.equal(contract.schema_version, 2);
  assert.deepEqual(requiredGateContexts(contract, control, "main"), [
    "PR Governance",
    "CI Evidence",
    "validate-merge",
  ]);
  assert.equal(new Set(requiredGateContexts(contract, control, "main")).size, gateRoles.length);
  for (const role of workflowTrustRoles) {
    assert.ok(contract.trusted_workflows[role].length > 0);
    assert.ok(
      contract.trusted_workflows[role].every((path) => path.startsWith(".github/workflows/"))
    );
  }
});

test("gate policy fails closed on missing branches and duplicate contexts", () => {
  const absent = fixture();
  delete (
    (absent.branch_status_contexts as Record<string, Record<string, Record<string, unknown>>>)[
      control
    ]!.main ?? {}
  ).ci_evidence;
  assert.throws(() => parseGateContract(absent), /missing or unsupported keys/);

  const duplicate = fixture();
  const contexts = (
    duplicate.branch_status_contexts as Record<string, Record<string, Record<string, string>>>
  )[control]!.main!;
  contexts.merge_validation = contexts.pr_governance!;
  assert.throws(() => parseGateContract(duplicate), /must be unique/);

  const unknown = fixture();
  ((unknown.branch_status_contexts as Record<string, Record<string, unknown>>)[control]!)
    .unknown = {};
  assert.throws(() => parseGateContract(unknown), /missing or unsupported keys/);
});

test("untrusted publisher paths and empty workflow trust sets are rejected", () => {
  const injected = fixture();
  (injected.trusted_workflows as Record<string, string[]>).ci_evidence = ["../attacker.yml"];
  assert.throws(() => parseGateContract(injected), /untrusted or duplicate/);

  const empty = fixture();
  (empty.trusted_workflows as Record<string, string[]>).pr_governance = [];
  assert.throws(() => parseGateContract(empty), /must be nonempty/);

  const duplicate = fixture();
  const paths = (duplicate.trusted_workflows as Record<string, string[]>).ci_evidence;
  assert.ok(paths);
  paths.push(paths[0]!);
  assert.throws(() => parseGateContract(duplicate), /untrusted or duplicate/);
});

test("gate contract accepts declared repository branches and rejects undeclared ones", () => {
  const policy = {
    schema_version: 2,
    repositories: {
      "fongap-labs/example": {
        release_key: "example",
        default_branch: "trunk",
        governed_branches: {
          trunk: {
            line_id: "trunk",
            release_id: "example",
            channels: ["stable"],
            ruleset: { name: "Protect trunk", template: "protected" },
          },
          canary: {
            line_id: "canary",
            release_id: "example-canary",
            channels: ["beta"],
            ruleset: { name: "Protect canary", template: "protected" },
          },
        },
      },
    },
  };
  const contract = {
    schema_version: 2,
    branch_status_contexts: {
      "fongap-labs/example": {
        trunk: {
          pr_governance: "PR Governance",
          ci_evidence: "CI Evidence",
          merge_validation: "validate-merge",
        },
        canary: {
          pr_governance: "Canary PR Governance",
          ci_evidence: "Canary CI Evidence",
          merge_validation: "validate-merge-canary",
        },
      },
    },
    trusted_workflows: {
      ci_evidence: [".github/workflows/central-ci-dispatch.yml"],
      ci_failure: [".github/workflows/central-ci-dispatch.yml"],
      pr_governance: [".github/workflows/handle-pr-dispatch.yml"],
      main_write_guard: [".github/workflows/main-write-guard.yml"],
    },
    advisory: { merge_blocked_label: "merge-blocked" },
  };
  const parsed = parseGateContract(contract, policy);
  assert.deepEqual(Object.keys(parsed.branch_status_contexts), ["fongap-labs/example"]);
  assert.deepEqual(requiredGateContexts(parsed, "fongap-labs/example", "canary"), [
    "Canary PR Governance",
    "Canary CI Evidence",
    "validate-merge-canary",
  ]);
  const undeclared = structuredClone(contract) as {
    branch_status_contexts: Record<string, Record<string, unknown>>;
  };
  undeclared.branch_status_contexts["fongap-labs/example"]!.retired =
    undeclared.branch_status_contexts["fongap-labs/example"]!.trunk;
  assert.throws(() => parseGateContract(undeclared, policy), /missing or unsupported keys/);
});

test("every governed branch resolves exactly one gate identity", () => {
  const contract = loadGateContract();
  const records = governedBranches();
  for (const record of records) {
    assert.deepEqual(
      requiredGateContexts(contract, record.repository, record.branch),
      Object.values(gateContextsForBranch(contract, record.repository, record.branch))
    );
  }
  assert.throws(
    () => gateContextsForBranch(contract, control, "other"),
    /Invalid gate target branch/
  );
  const collision = fixture();
  const collisionContexts = (
    collision.branch_status_contexts as Record<string, Record<string, Record<string, string>>>
  )["fongap-labs/delta"]!;
  collisionContexts.main!.pr_governance = collisionContexts.main!.merge_validation!;
  assert.throws(() => parseGateContract(collision), /must be unique/);
  const missing = fixture();
  delete (
    missing.branch_status_contexts as Record<string, Record<string, Record<string, unknown>>>
  )["fongap-labs/delta"]!.main!.ci_evidence;
  assert.throws(() => parseGateContract(missing), /missing or unsupported keys/);
});

test("CI-only branch contexts remain separate from default and other branches", () => {
  const sample = readBranchPolicy() as { repositories: Record<string, { governed_branches: Record<string, unknown> }> };
  sample.repositories[control]!.governed_branches["engine/research"] = {
    line_id: "research", release_id: "", ci_only: true, channels: [],
    ruleset: { name: "Protect research", template: "protected" },
  };
  const gates = fixture();
  const branches = (gates.branch_status_contexts as Record<string, Record<string, unknown>>)[control]!;
  branches["engine/research"] = {
    pr_governance: "research PR Governance", ci_evidence: "research CI Evidence", merge_validation: "research validate-merge",
  };
  const parsed = parseGateContract(gates, sample);
  assert.notDeepEqual(requiredGateContexts(parsed, control, "engine/research"), requiredGateContexts(parsed, control, "main"));
  branches["engine/research"] = branches.main!;
  assert.throws(() => parseGateContract(gates, sample), /must be unique/);
});
