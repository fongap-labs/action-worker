import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  assertContractBinding,
  assertDistributionAssets,
  assertDistributionSource,
  assertPolicyCompatibility,
  branchPolicy,
  contractDigest,
  engineTarget,
  expectedBranchPolicyOutput,
  loadDistributionPolicy,
  parseEngineOutput,
  REQUIRED_ENGINE_TARGETS,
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

const repository = "fongap-labs/example";
const rulesets = {
  schema_version: 2,
  repositories: {
    [repository]: {
      release_key: "example",
      default_branch: "trunk",
      governed_branches: {
        trunk: {
          line_id: "trunk",
          release_id: "example",
          channels: ["stable"],
          ruleset: { name: "Protect trunk", template: "protected" },
        },
        preview: {
          line_id: "preview",
          release_id: "example-preview",
          channels: ["beta"],
          ruleset: { name: "Protect preview", template: "protected" },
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
const gateContract = {
  schema_version: 2,
  branch_status_contexts: {
    [repository]: {
      trunk: {
        pr_governance: "PR Governance",
        ci_evidence: "CI Evidence",
        merge_validation: "validate-merge",
      },
      preview: {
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

test("declared branch records come only from policy", () => {
  const policy = branchPolicy(rulesets, gateContract);
  assert.deepEqual(policy.repositories, [repository]);
  assert.equal(policy.defaultBranches[repository], "trunk");
  assert.deepEqual(
    policy.records[repository]?.map((record) => record.branch),
    ["trunk", "preview", "canary"]
  );
  assert.deepEqual(policy.contexts[repository]?.preview, {
    pr_governance: "Beta PR Governance",
    ci_evidence: "Beta CI Evidence",
    merge_validation: "validate-merge-beta",
  });
  const expected = expectedBranchPolicyOutput(policy, repository);
  assert.equal(expected.get("DEFAULT_BRANCH"), "trunk");
  assert.equal(expected.get("MANAGED_BRANCHES"), JSON.stringify(["trunk", "preview", "canary"]));
  const records = JSON.parse(expected.get("BRANCHES_JSON") ?? "") as Array<{
    branch: string;
    contexts: Record<string, string>;
  }>;
  assert.deepEqual(records.map((record) => record.branch), ["trunk", "preview", "canary"]);
  assert.equal(records[0]?.contexts.ci_evidence, "CI Evidence");
  assert.throws(
    () => expectedBranchPolicyOutput(policy, "fongap-labs/missing"),
    /not declared/
  );
});

test("invalid or mismatched branch declarations are refused", () => {
  const invalidRulesets = (mutate: (value: typeof rulesets) => void) => {
    const copy = structuredClone(rulesets);
    mutate(copy);
    assert.throws(
      () => branchPolicy(copy, gateContract),
      /invalid|does not match|branches do not match/
    );
  };
  invalidRulesets((value) => {
    value.repositories[repository]!.default_branch = "missing";
  });
  invalidRulesets((value) => {
    value.repositories[repository]!.governed_branches.preview!.line_id = "";
  });
  invalidRulesets((value) => {
    value.repositories[repository]!.governed_branches.preview!.release_id =
      5 as unknown as string;
  });
  invalidRulesets((value) => {
    value.repositories[repository]!.governed_branches.preview!.channels =
      "stable" as unknown as ["beta"];
  });
  invalidRulesets((value) => {
    (
      value.repositories[repository]!.governed_branches.preview as { ruleset?: unknown }
    ).ruleset = undefined;
  });
  invalidRulesets((value) => {
    (
      value.repositories[repository]!.governed_branches as Record<string, unknown>
    )["bad/branch"] = value.repositories[repository]!.governed_branches.preview!;
  });
  invalidRulesets((value) => {
    (value as { schema_version: number }).schema_version = 1;
  });
  assert.throws(() => branchPolicy(rulesets, {}), /invalid/);

  const invalidContract = (mutate: (value: typeof gateContract) => void) => {
    const copy = structuredClone(gateContract);
    mutate(copy);
    assert.throws(() => branchPolicy(rulesets, copy));
  };
  invalidContract((value) => {
    delete (value.branch_status_contexts[repository] as Record<string, unknown>).canary;
  });
  invalidContract((value) => {
    const branches = value.branch_status_contexts[repository] as unknown as Record<
      string,
      unknown
    >;
    branches.retired = branches.preview;
  });
  invalidContract((value) => {
    delete (
      value.branch_status_contexts[repository]!.preview as unknown as Record<string, unknown>
    ).ci_evidence;
  });
  invalidContract((value) => {
    value.branch_status_contexts[repository]!.preview!.ci_evidence = "CI Evidence";
  });
  invalidContract((value) => {
    const preview = value.branch_status_contexts[repository]!.preview as unknown as Record<
      string,
      unknown
    >;
    preview.governance = preview.pr_governance;
    delete preview.pr_governance;
  });
  assert.throws(
    () => branchPolicy(rulesets, { schema_version: 2, branch_status_contexts: {} }),
    /do not match/
  );
});

test("engine output is parsed strictly", () => {
  const parsed = parseEngineOutput("STABLE_BRANCH=main\nBETA_BRANCH=next\n");
  assert.equal(parsed.get("STABLE_BRANCH"), "main");
  assert.throws(() => parseEngineOutput("not-an-assignment"), /malformed/);
  assert.throws(() => parseEngineOutput("stable=main"), /malformed/);
  assert.throws(() => parseEngineOutput("STABLE_BRANCH=main\nSTABLE_BRANCH=other"), /malformed/);
});

test("compatibility requires every declared branch record and context", () => {
  const expected = expectedBranchPolicyOutput(
    branchPolicy(rulesets, gateContract),
    repository
  );
  const actual = new Map(expected);
  assert.doesNotThrow(() => assertPolicyCompatibility(actual, expected));
  actual.set("MANAGED_BRANCHES", JSON.stringify(["canary", "trunk", "preview"]));
  assert.doesNotThrow(() => assertPolicyCompatibility(actual, expected));

  const missing = new Map(expected);
  missing.delete("DEFAULT_BRANCH");
  assert.throws(() => assertPolicyCompatibility(missing, expected), /does not support/);

  const wrong = new Map(expected);
  wrong.set("DEFAULT_BRANCH", "next");
  assert.throws(() => assertPolicyCompatibility(wrong, expected), /does not match/);

  const wrongRecords = new Map(expected);
  wrongRecords.set("BRANCHES_JSON", JSON.stringify([]));
  assert.throws(() => assertPolicyCompatibility(wrongRecords, expected), /branch records do not match/);

  const extra = new Map(expected);
  extra.set("DEVELOPMENT_BRANCH", "dev");
  assert.throws(() => assertPolicyCompatibility(extra, expected), /undeclared branch record/);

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
    binary_sha256: Object.fromEntries(REQUIRED_ENGINE_TARGETS.map((target) => [target, "b".repeat(64)])),
  });
  const run = {
    head_sha: policy.source_sha,
    path: ".github/workflows/packaging-native-integration.yml",
    repository: { full_name: policy.source_repository },
    status: "completed",
    conclusion: "success",
  };
  assert.doesNotThrow(() => assertDistributionSource(run, policy));
  assert.throws(() => assertDistributionSource({ ...run, head_sha: "b".repeat(40) }, policy), /source SHA/);
  assert.throws(() => assertDistributionSource({ ...run, path: ".github/workflows/other.yml" }, policy), /source workflow/);
  assert.throws(() => assertDistributionSource({ ...run, repository: { full_name: "other/repo" } }, policy), /source repository/);
  assert.throws(() => assertDistributionSource({ ...run, status: "in_progress" }, policy), /successfully/);
  assert.throws(() => assertDistributionSource({ ...run, conclusion: "failure" }, policy), /successfully/);
});

test("checked-in engine distribution binds only its declared gate contract", () => {
  const policy = loadDistributionPolicy();
  const contract: unknown = JSON.parse(
    readFileSync(new URL("../policies/gate-contract.json", import.meta.url), "utf8")
  );
  // The pin is immutable: it records the contract version and digest of the engine release.
  assert.ok(Number.isSafeInteger(policy.contract_schema_version));
  assert.match(policy.contract_sha256, /^[0-9a-f]{64}$/);
  if (
    (contract as { schema_version?: unknown }).schema_version === policy.contract_schema_version &&
    contractDigest(contract) === policy.contract_sha256
  ) {
    assert.doesNotThrow(() => assertContractBinding(policy, contract));
  } else {
    // A newer checked-in contract is never silently accepted by an older distribution pin.
    assert.throws(() => assertContractBinding(policy, contract), /does not bind/);
  }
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
    binary_sha256: Object.fromEntries(REQUIRED_ENGINE_TARGETS.map((target) => [target, "b".repeat(64)])),
  });
  assert.doesNotThrow(() => assertContractBinding(policy, contract));
  assert.throws(() => assertContractBinding(policy, { ...contract, schema_version: 2 }), /does not bind/);
  assert.throws(
    () => assertContractBinding(policy, { ...contract, branch_status_contexts: {} }),
    /does not bind/
  );
});

test("distribution release must contain every pinned binary digest", () => {
  const policy = loadDistributionPolicy();
  const assets = REQUIRED_ENGINE_TARGETS.map((target) => ({
    name: policy.name + "-" + target + (target.includes("windows") ? ".exe" : ""),
    digest: "sha256:" + policy.binary_sha256[target],
  }));
  const release = { tag_name: "engine-" + policy.source_sha, assets };
  assert.doesNotThrow(() => assertDistributionAssets(release, policy));
  assert.throws(() => assertDistributionAssets({ ...release, assets: assets.slice(1) }, policy), /pinned digest/);
  assert.throws(() => assertDistributionAssets({ ...release, tag_name: "other" }, policy), /malformed/);
  assert.throws(() => assertDistributionAssets({
    ...release, assets: [...assets, assets[0]],
  }, policy), /pinned digest/);
});
