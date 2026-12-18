import assert from "node:assert/strict";
import test from "node:test";
import {
  assertBuildCommitTree,
  assertManifestAssets,
  assertPolicyCompatibility,
  assertReleaseIdentity,
  branchPolicy,
  expectedBranchPolicyOutput,
  parseEngineOutput,
} from "../scripts/verify-engine-contract.ts";
import { engineTarget } from "../scripts/fetch-engine-artifact.ts";
import { parseEngineManifest, type EngineManifest } from "../scripts/engine-manifest.ts";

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

const fingerprint = "a".repeat(64);
const buildCommit = "b".repeat(40);
const sourceTree = "c".repeat(40);

function manifest(target = "x86_64-unknown-linux-gnu"): EngineManifest {
  return parseEngineManifest({
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    fingerprint,
    source_repository: "fongap-labs/action-worker",
    source_tree: sourceTree,
    build_workflow: "engine-distribution.yml",
    build_commit: buildCommit,
    toolchain: "1.100.1",
    target,
    binary: target === "x86_64-pc-windows-msvc" ? "aw-engine.exe" : "aw-engine",
    sha256: "d".repeat(64),
    bytes: 1234,
    contract_schema_version: 2,
  });
}

test("the engine release is identified by its fingerprint and is never latest", () => {
  const release = { tag_name: `engine-${fingerprint}`, prerelease: true, draft: false };
  const tag = { object: { sha: buildCommit, type: "commit" } };
  assert.equal(assertReleaseIdentity(release, tag, fingerprint), buildCommit);
  assert.throws(
    () => assertReleaseIdentity({ ...release, tag_name: "latest" }, tag, fingerprint),
    /prerelease/
  );
  assert.throws(
    () => assertReleaseIdentity({ ...release, prerelease: false }, tag, fingerprint),
    /prerelease/
  );
  assert.throws(
    () => assertReleaseIdentity({ ...release, draft: true }, tag, fingerprint),
    /prerelease/
  );
  assert.throws(
    () => assertReleaseIdentity(release, { object: { sha: "main" } }, fingerprint),
    /commit/
  );
});

test("published assets must match their manifests exactly", () => {
  const linux = manifest();
  const windows = manifest("x86_64-pc-windows-msvc");
  const assets = [linux, windows].flatMap((item) => [
    { name: item.binary, digest: `sha256:${item.sha256}`, size: item.bytes },
    { name: `manifest-${item.target}.json`, digest: `sha256:${"e".repeat(64)}`, size: 300 },
  ]);
  const release = { tag_name: `engine-${fingerprint}`, assets };
  assert.doesNotThrow(() => assertManifestAssets(release, [linux, windows]));
  assert.throws(
    () => assertManifestAssets({ ...release, assets: assets.slice(1) }, [linux, windows]),
    /does not match/
  );
  assert.throws(
    () =>
      assertManifestAssets(
        {
          ...release,
          assets: assets.map((asset) =>
            asset.name === linux.binary ? { ...asset, digest: `sha256:${"f".repeat(64)}` } : asset
          ),
        },
        [linux, windows]
      ),
    /does not match/
  );
  assert.throws(
    () =>
      assertManifestAssets(
        { ...release, assets: [...assets, assets[0]] },
        [linux, windows]
      ),
    /does not match/
  );
  assert.throws(() => assertManifestAssets(release, []), /missing/);
});

test("the tag commit must contain the fingerprinted source tree", () => {
  assert.doesNotThrow(() => assertBuildCommitTree(buildCommit, sourceTree, sourceTree));
  assert.throws(
    () => assertBuildCommitTree(buildCommit, "e".repeat(40), sourceTree),
    /fingerprinted source tree/
  );
  assert.throws(() => assertBuildCommitTree("main", sourceTree, sourceTree), /invalid/);
});
