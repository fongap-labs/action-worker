import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bridgeBlobSha,
  hasProtectedStableGate,
  observeBridgeContract,
  readProtectedPolling,
  requiredStableCheck,
  summarizeContractConsistency,
  summarizeCoverage,
} from "../scripts/security-coverage-audit.ts";
import { defaultBranch } from "../scripts/branch-publication-policy.ts";

const policy = {
  organization: "test-org",
  excluded_repositories: ["test-org/legacy"],
  grants: { "test-org/public": ["pr"], "test-org/private": ["pr"] },
};
const repos = [
  { full_name: "test-org/public", private: false, archived: false },
  { full_name: "test-org/private", private: true, archived: false },
  { full_name: "test-org/legacy", private: true, archived: false },
  { full_name: "test-org/old", private: true, archived: true },
];

test("security coverage counts private, excluded and archived without revealing names", () => {
  const output = summarizeCoverage(
    repos,
    policy,
    new Map([
      ["test-org/public", "present"],
      ["test-org/private", "present"],
    ]),
    "test-org/control"
  );
  assert.equal(output.public_count, 1);
  assert.equal(output.private_count, 3);
  assert.equal(output.archived_count, 1);
  assert.equal(output.excluded_count, 1);
  assert.equal(output.complete, false);
  assert.equal(JSON.stringify(output).includes("test-org/private"), false);
});

test("security coverage refuses missing protected CI bridge and unknown reads", () => {
  const policyAll = {
    ...policy,
    excluded_repositories: [],
    grants: { ...policy.grants, "test-org/legacy": ["pr"] },
  };
  const result = summarizeCoverage(
    repos,
    policyAll,
    new Map([
      ["test-org/public", "absent"],
      ["test-org/private", "unknown"],
      ["test-org/legacy", "present"],
    ]),
    "test-org/control"
  );
  assert.equal(result.missing_bridge_count, 1);
  assert.equal(result.unverified_count, 1);
  assert.equal(result.complete, false);
});

test("security coverage rejects duplicate inventory identities", () => {
  assert.throws(() =>
    summarizeCoverage([repos[0]!, repos[0]!], policy, new Map(), "test-org/control")
  );
});

test("controller is self-checked and protected polling is not overstated as full coverage", () => {
  const policyAll = {
    ...policy,
    excluded_repositories: [],
    grants: {
      ...policy.grants,
      "test-org/control": ["pr"],
    },
  };
  const result = summarizeCoverage(
    [{ full_name: "test-org/control", private: false, archived: false }, repos[0]!, repos[1]!],
    policyAll,
    new Map([
      ["test-org/public", "protected-polling"],
      ["test-org/private", "present"],
    ]),
    "test-org/control"
  );
  assert.equal(result.controller_count, 1);
  assert.equal(result.protected_polling_count, 1);
  assert.equal(result.missing_bridge_count, 0);
  assert.equal(result.complete, false);
  assert.equal(result.privacy_enforcement_verified, false);
});

test("required stable check comes from the central ruleset policy", async () => {
  const value = JSON.parse(
    await import("node:fs/promises").then((fs) => fs.readFile("policies/rulesets.json", "utf8"))
  ) as unknown;
  assert.deepEqual(requiredStableCheck(value, "fongap-labs/ai-gateway"), { context: "validate-merge", integrationId: 5609149 });
  assert.deepEqual(requiredStableCheck(value, "fongap-labs/delta"), { context: "main validate-merge", integrationId: 5609149 });
});

test("a polling fallback accepts only an active strict stable ruleset with no bypass", async () => {
  const repository = "fongap-labs/action-worker";
  const rule = {
    id: 123,
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: {
      ref_name: { include: [`refs/heads/${defaultBranch(repository)}`], exclude: [] },
    },
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: true,
          required_status_checks: [{ context: "validate-merge", integration_id: 123 }],
        },
      },
    ],
  };
  assert.equal(hasProtectedStableGate(rule, "validate-merge", repository, 123), true);
  assert.equal(
    hasProtectedStableGate({ ...rule, bypass_actors: [{}] }, "validate-merge", repository, 123),
    false
  );
  assert.equal(
    hasProtectedStableGate({ ...rule, enforcement: "disabled" }, "validate-merge", repository, 123),
    false
  );
  assert.equal(hasProtectedStableGate(rule, "validate-merge", repository, 456), false);
  assert.equal(hasProtectedStableGate({ ...rule, conditions: { ref_name: { include: [`refs/heads/${defaultBranch(repository)}`], exclude: [`refs/heads/${defaultBranch(repository)}`] } } }, "validate-merge", repository, 123), false);
  const reader = {
    get: async (path: string): Promise<unknown> =>
      path.includes("/rulesets/123") ? rule : [{ id: 123 }],
  };
  assert.equal(
    await readProtectedPolling(reader, repository, { context: "validate-merge", integrationId: 123 }),
    "protected-polling"
  );
  assert.equal(
    await readProtectedPolling(
      {
        get: async () => {
          throw new Error("unavailable");
        },
      },
      repository,
      { context: "validate-merge", integrationId: 123 }
    ),
    "unknown"
  );
});

test("security coverage reuses the existing organization config workflow", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(".github/workflows/audit-config-scope.yml", "utf8")
  );
  assert.match(source, /node scripts\/security-coverage-audit\.ts/);
});

test("bridge identity uses the actual Git blob identity and never assumes malformed data is current", async () => {
  const template = await import("node:fs/promises").then((fs) =>
    fs.readFile("templates/bridge/notify-action-worker.yml")
  );
  const sha = bridgeBlobSha(template);
  assert.equal(bridgeBlobSha(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(observeBridgeContract({ type: "file", sha }, sha), "exact");
  assert.equal(
    observeBridgeContract({ type: "file", sha: bridgeBlobSha(Buffer.from("old")) }, sha),
    "different"
  );
  assert.equal(observeBridgeContract({ type: "dir", sha }, sha), "unknown");
  assert.equal(observeBridgeContract({ type: "file" }, sha), "unknown");
  assert.equal(observeBridgeContract({ type: "file", sha }, "invalid"), "unknown");
});

const branchPolicy = {
  schema_version: 2,
  repositories: Object.fromEntries(
    ["public", "private", "control"].map((name) => [
      `test-org/${name}`,
      {
        release_key: name,
        default_branch: "trunk",
        governed_branches: {
          trunk: {
            line_id: "trunk",
            release_id: "",
            channels: ["stable"],
            ruleset: { name: "Protect stable", template: "protected" },
          },
        },
      },
    ])
  ),
};

test("coverage and exact contract consistency are distinct and private drift is aggregate only", () => {
  const all = {
    ...policy,
    grants: { ...policy.grants, "test-org/control": ["pr"] },
  };
  const inventory = [
    { ...repos[0]!, default_branch: "trunk" },
    { ...repos[1]!, default_branch: "changed" },
    { ...repos[3]!, default_branch: "ignored" },
    { ...repos[2]!, default_branch: "excluded" },
    { full_name: "test-org/control", private: false, archived: false, default_branch: "trunk" },
  ];
  const result = summarizeContractConsistency(
    inventory,
    all,
    new Map([
      ["test-org/public", "exact"],
      ["test-org/private", "different"],
    ]),
    "test-org/control",
    branchPolicy
  );
  assert.deepEqual(result, {
    status: "REVIEW_REQUIRED",
    managed_missing_from_inventory: 0,
    default_branch_matched: 2,
    default_branch_drift: 1,
    default_branch_unverified: 0,
    bridge_exact: 1,
    bridge_public_drift: 0,
    bridge_private_drift: 1,
    bridge_absent: 0,
    bridge_unverified: 0,
    runtime_delivery_verified: false,
  });
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /test-org|changed|trunk/);
});

test("unknown evidence cannot produce MATCHED; absent bridge requires review", () => {
  const inventory = [{ ...repos[0]!, default_branch: "trunk" }];
  const publicOnly = { ...policy, grants: { "test-org/public": ["pr"] } };
  const observe = (value: "exact" | "different" | "absent" | "unknown") =>
    summarizeContractConsistency(
      inventory,
      publicOnly,
      new Map([["test-org/public", value]]),
      "test-org/control",
      branchPolicy
    );
  assert.equal(observe("exact").status, "MATCHED");
  assert.equal(observe("different").status, "REVIEW_REQUIRED");
  assert.equal(observe("different").bridge_public_drift, 1);
  assert.equal(observe("absent").status, "REVIEW_REQUIRED");
  assert.equal(observe("unknown").status, "UNVERIFIED");
  assert.equal(
    summarizeContractConsistency(
      repos.slice(0, 1),
      policy,
      new Map([["test-org/public", "exact"]]),
      "test-org/control",
      branchPolicy
    ).status,
    "UNVERIFIED"
  );
});

test("a hidden or omitted managed repository makes contract consistency unverified", () => {
  const result = summarizeContractConsistency([], policy, new Map(), "test-org/control", branchPolicy);
  assert.equal(result.managed_missing_from_inventory, 2);
  assert.equal(result.status, "UNVERIFIED");
});

test("a full ruleset page without a match is incomplete evidence, not absence", async () => {
  const repository = "fongap-labs/ai-gateway";
  const reader = {
    get: async (path: string): Promise<unknown> =>
      path.includes("rulesets?") ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) : {},
  };
  assert.equal(
    await readProtectedPolling(reader, repository, { context: "validate-merge", integrationId: 5609149 }),
    "unknown"
  );
});
