import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  inspectManifest,
  inspectRef,
  inventoryDependencies,
} from "../scripts/audit-dependency-inventory.ts";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";
import { parseDependencyPolicy } from "../scripts/dependency-version-policy.ts";
import { GithubHttpError } from "../scripts/github-api.ts";

test("inventory reads npm declarations without leaking remote specifications", () => {
  const result = inspectManifest(
    "packages/example/package.json",
    JSON.stringify({
      engines: { node: ">=24" },
      packageManager: "pnpm@11.28.5",
      dependencies: { react: "^19.0.0", private: "https://example.test/secret/file" },
    })
  );
  assert.deepEqual(result.declarations, [
    { key: "npm:react", version: "^19.0.0" },
    { key: "tool:node", version: ">=24" },
    { key: "tool:pnpm", version: "11.28.5" },
  ]);
  assert.equal(result.unsupported, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test("published child packages declare runtime compatibility separately from toolchain pins", () => {
  const engines = { node: ">=20" };
  for (const metadata of [{ private: false }, { publishConfig: { access: "public" } }]) {
    const content = JSON.stringify({ ...metadata, engines });
    assert.deepEqual(inspectManifest("packages/example/package.json", content).declarations, [
      { key: "runtime:node", version: ">=20" },
    ]);
    assert.deepEqual(inspectManifest("package.json", content).declarations, [
      { key: "tool:node", version: ">=20" },
    ]);
  }
  const privateManifest = JSON.stringify({
    private: true,
    publishConfig: { access: "public" },
    engines,
  });
  assert.deepEqual(inspectManifest("apps/private/package.json", privateManifest).declarations, [
    { key: "tool:node", version: ">=20" },
  ]);
  assert.deepEqual(inspectManifest("packages/.nvmrc", "24").declarations, [
    { key: "tool:node", version: "24" },
  ]);
  for (const [path, content, key] of [
    [".nvmrc", "lts/*", "tool:node"],
    [".node-version", "latest", "tool:node"],
    [".python-version", "system", "tool:python"],
    ["package.json", '{"packageManager":"pnpm@latest"}', "tool:pnpm"],
    ["package.json", '{"engines":{"node":"https://example.test/secret"}}', "tool:node"],
  ] as const) {
    const result = inspectManifest(path, content);
    assert.deepEqual(result.declarations, [{ key, version: "unresolved" }]);
    assert.equal(result.unsupported, 1);
  }
});

test("npm aliases retain their real package identity and do not leak URL specifications", () => {
  const result = inspectManifest(
    "package.json",
    JSON.stringify({
      devDependencies: {
        "@typescript/native": "npm:typescript@7.0.2",
        other: "npm:@scope/tool@^1.2.3",
        remote: "npm:typescript@https://example.test/secret",
      },
    })
  );
  assert.deepEqual(result.declarations, [
    { key: "npm:typescript", version: "npm:typescript@7.0.2" },
    { key: "npm:@scope/tool", version: "npm:@scope/tool@^1.2.3" },
  ]);
  assert.equal(result.unsupported, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

test("inventory reads workspace, Python and Rust version declarations", () => {
  assert.deepEqual(
    inspectManifest("pnpm-workspace.yaml", 'catalog:\n  react: "19.0.0"').declarations,
    [{ key: "npm:react", version: "19.0.0" }]
  );
  assert.deepEqual(
    inspectManifest("pyproject.toml", '[project]\ndependencies = ["Requests>=2.0"]').declarations,
    [{ key: "python:requests", version: ">=2.0" }]
  );
  assert.deepEqual(inspectManifest("Cargo.toml", '[dependencies]\nserde = "1.0"').declarations, [
    { key: "cargo:serde", version: "1.0" },
  ]);
});

const sha = "a".repeat(40);
const tree = "b".repeat(40);
const blob = "c".repeat(40);

function fixtureReader(truncated = false, moved = false, count = 1) {
  const calls: string[] = [];
  const branchReads = new Map<string, number>();
  return {
    calls,
    async get(path: string): Promise<unknown> {
      calls.push(path);
      if (path.endsWith("/branches/next")) throw new GithubHttpError(404);
      const content = JSON.stringify({
        dependencies: { react: path.includes("/delta-suite/") ? "19.0.0" : "18.0.0" },
      });
      if (path.endsWith("/branches/main")) {
        const count = (branchReads.get(path) ?? 0) + 1;
        branchReads.set(path, count);
        return {
          name: "main",
          commit: { sha: moved && count > 1 ? blob : sha, commit: { tree: { sha: tree } } },
        };
      }
      if (path.endsWith("/git/trees/" + tree + "?recursive=1")) {
        return {
          truncated,
          tree: [
            ...Array.from({ length: count }, (_, index) => ({
              path: "packages/example-" + index + "/package.json",
              type: "blob",
              mode: "100644",
              size: Buffer.byteLength(content),
              sha: blob,
            })),
            { path: "pnpm-lock.yaml", type: "blob", mode: "100644" },
          ],
        };
      }
      if (path.endsWith("/git/blobs/" + blob)) {
        return { encoding: "base64", content: Buffer.from(content).toString("base64") };
      }
      throw new Error("Unexpected request.");
    },
  };
}

test("branch inventory uses immutable Git objects and marks truncation and movement", async () => {
  const reader = fixtureReader();
  const result = await inspectRef(reader, "example/one", "main");
  assert.equal(result.state, "scanned");
  assert.equal(result.manifests, 1);
  assert.equal(result.locks, 1);
  assert.equal(result.baseSha, sha);
  assert.equal(result.located[0]?.blob_sha, blob);
  const betaBranch = repositoryBranches("fongap-labs/action-worker").find(
    (record) => !record.isDefault && record.channels.includes("beta")
  )!.branch;
  assert.equal((await inspectRef(reader, "example/one", betaBranch)).state, "absent");
  assert.equal((await inspectRef(fixtureReader(true), "example/one", "main")).state, "incomplete");
  assert.equal(
    (await inspectRef(fixtureReader(false, true), "example/one", "main")).state,
    "incomplete"
  );
});

test("large workspaces scan every manifest and exceeding the bound fails closed", async () => {
  const reader = fixtureReader(false, false, 364);
  const result = await inspectRef(reader, "example/one", "main");
  assert.equal(result.state, "scanned");
  assert.equal(result.manifests, 364);
  assert.equal(result.located.length, 364);
  assert.equal(result.located[363]?.path, "packages/example-363/package.json");
  const excessive = fixtureReader(false, false, 1025);
  const blocked = await inspectRef(excessive, "example/one", "main");
  assert.equal(blocked.state, "incomplete");
  assert.equal(blocked.manifests, 1025);
  assert.equal(blocked.baseSha, null);
  assert.ok(!excessive.calls.some((path) => path.includes("/git/blobs/")));
});

test("new repositories are discovered without grants, and private details stay redacted", async () => {
  const reader = fixtureReader();
  const result = await inventoryDependencies(
    reader,
    [
      { full_name: "fongap-labs/plugins", private: false, archived: false },
      { full_name: "fongap-labs/delta-suite", private: false, archived: false },
      { full_name: "fongap-labs/internal-vault", private: true, archived: false },
      { full_name: "fongap-labs/mcp-hub", private: false, archived: true },
    ],
    "fongap-labs",
    [],
    parseDependencyPolicy(
      {
        schema_version: 1,
        mode: "advisory",
        default_class: "project",
        catalog: { "npm:react": { class: "engineering", version: "19.0.0" } },
        exceptions: [],
      },
      "example"
    ),
    "2026-11-27"
  );
  assert.equal(result.inventory_repositories, 4);
  assert.equal(result.private_repositories, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.policy_counts.matching, 1);
  assert.equal(result.policy_counts.different, 2);
  assert.equal(result.public_policy_findings.length, 1);
  assert.equal(result.remediation_plan_count, 2);
  assert.equal(result.private_remediation_plan_count, 1);
  assert.equal(result.public_remediation_plans.length, 1);
  assert.equal(result.public_remediation_plans[0]?.base_sha, sha);
  assert.equal(result.public_remediation_plans[0]?.changes[0]?.strategy, "pnpm-lock");
  assert.equal(result.common_public_dependencies[0]?.differentDeclarations, true);
  assert.equal(result.common_public_dependencies[0]?.key, "main/npm:react");
  assert.doesNotMatch(JSON.stringify(result), /internal-vault/);
  assert.ok(reader.calls.some((path) => path.includes("/internal-vault/")));
  assert.ok(!reader.calls.some((path) => path.includes("/mcp-hub/")));
});

test("scheduled inventory reuses existing read-only App credential", () => {
  const workflow = parse(readFileSync(".github/workflows/audit-config-scope.yml", "utf8")) as {
    jobs: Record<string, { steps: Array<{ name?: string; env?: unknown; run?: string }> }>;
  };
  const step = workflow.jobs.audit?.steps.find(
    (item) => item.run === "node scripts/audit-dependency-inventory.ts"
  );
  assert.deepEqual(step?.env, {
    AW_INVENTORY_TOKEN: "${{ steps.privacy_inventory.outputs.token }}",
  });
});
