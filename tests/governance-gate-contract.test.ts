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
import { branchNameForRole, branchRoles } from "../scripts/branch-publication-policy.ts";

function fixture(): Record<string, unknown> {
  return JSON.parse(
    readFileSync(new URL("../policies/gate-contract.json", import.meta.url), "utf8")
  ) as Record<string, unknown>;
}

test("gate identities and trusted publishers are declared in one versioned policy", () => {
  const contract = loadGateContract();
  assert.equal(contract.schema_version, 1);
  assert.deepEqual(
    requiredGateContexts(contract),
    gateRoles.map((role) => contract.branch_status_contexts.stable![role])
  );
  assert.equal(new Set(requiredGateContexts(contract)).size, gateRoles.length);
  for (const role of workflowTrustRoles) {
    assert.ok(contract.trusted_workflows[role].length > 0);
    assert.ok(
      contract.trusted_workflows[role].every((path) => path.startsWith(".github/workflows/"))
    );
  }
});

test("gate policy fails closed on missing roles and duplicate contexts", () => {
  const absent = fixture();
  delete (
    (absent.branch_status_contexts as Record<string, Record<string, unknown>>).stable ?? {}
  ).ci_evidence;
  assert.throws(() => parseGateContract(absent), /missing or unsupported keys/);

  const duplicate = fixture();
  const contexts = (duplicate.branch_status_contexts as Record<string, Record<string, string>>)
    .stable!;
  contexts.merge_validation = contexts.pr_governance!;
  assert.throws(() => parseGateContract(duplicate), /must be unique/);

  const unknown = fixture();
  (unknown.branch_status_contexts as Record<string, unknown>).unknown = {};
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

test("gate contract accepts declared roles dynamically and rejects undeclared ones", () => {
  const policy = { branch_roles: { stable: "trunk", canary: "canary" } };
  const contract = {
    schema_version: 1,
    branch_status_contexts: {
      stable: {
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
    trusted_workflows: {
      ci_evidence: [".github/workflows/central-ci-dispatch.yml"],
      ci_failure: [".github/workflows/central-ci-dispatch.yml"],
      pr_governance: [".github/workflows/handle-pr-dispatch.yml"],
      main_write_guard: [".github/workflows/main-write-guard.yml"],
    },
    advisory: { merge_blocked_label: "merge-blocked" },
  };
  const parsed = parseGateContract(contract, policy);
  assert.deepEqual(Object.keys(parsed.branch_status_contexts), ["stable", "canary"]);
  assert.deepEqual(requiredGateContexts(parsed, "canary", policy), [
    "Canary PR Governance",
    "Canary CI Evidence",
    "validate-merge-canary",
  ]);
  const undeclared = structuredClone(contract) as {
    branch_status_contexts: Record<string, unknown>;
  };
  undeclared.branch_status_contexts.retired = undeclared.branch_status_contexts.stable;
  assert.throws(() => parseGateContract(undeclared, policy), /missing or unsupported keys/);
});

test("branch gate identities are resolved from centralized roles", () => {
  const contract = loadGateContract();
  assert.deepEqual(requiredGateContexts(contract), [
    "PR Governance",
    "CI Evidence",
    "validate-merge",
  ]);
  assert.equal(
    new Set(
      branchRoles.flatMap((role) =>
        requiredGateContexts(contract, branchNameForRole(role))
      )
    ).size,
    gateRoles.length * branchRoles.length
  );
  for (const role of branchRoles) {
    assert.deepEqual(
      requiredGateContexts(contract, branchNameForRole(role)),
      Object.values(contract.branch_status_contexts[role]!)
    );
  }
  assert.throws(() => gateContextsForBranch(contract, "other"), /Invalid gate target branch/);
  const collision = fixture();
  const collisionContexts = (
    collision.branch_status_contexts as Record<string, Record<string, string>>
  );
  collisionContexts.beta!.merge_validation = collisionContexts.stable!.merge_validation!;
  assert.throws(() => parseGateContract(collision), /must be unique/);
  const missing = fixture();
  delete (
    missing.branch_status_contexts as Record<string, Record<string, unknown>>
  ).beta!.ci_evidence;
  assert.throws(() => parseGateContract(missing), /missing or unsupported keys/);
});
