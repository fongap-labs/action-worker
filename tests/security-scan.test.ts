import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applicableSecurityLanguages,
  provenPythonAbsent,
  parseSecurityScanManifest,
  parseSecurityScanRequest,
  resolveSecurityScanFacts,
  scanEnabled,
} from "../scripts/security-scan.ts";

const sourceSha = "a".repeat(40);
const baseSha = "b".repeat(40);

test("security scan manifest is exact and source-owned", () => {
  const manifest = parseSecurityScanManifest({
    schema_version: "1",
    engine: "codeql",
    runner_profile: "linux-standard",
    build_mode: "none",
    languages: ["javascript-typescript", "python"],
    pull_requests: true,
    default_branch: true,
  });
  assert.equal(manifest.runner_profile, "linux-standard");
  assert.equal(scanEnabled(manifest, 7), true);
  assert.equal(scanEnabled(manifest, 0), true);
  assert.throws(() =>
    parseSecurityScanManifest({
      ...manifest,
      runner: "ubuntu-latest",
    })
  );
  assert.throws(() =>
    parseSecurityScanManifest({
      ...manifest,
      languages: ["unknown"],
    })
  );
});

test("security scan manifest accepts the CodeQL actions language for workflow files", () => {
  const manifest = parseSecurityScanManifest({
    schema_version: "1",
    engine: "codeql",
    runner_profile: "linux-standard",
    build_mode: "none",
    languages: ["javascript-typescript", "actions"],
    pull_requests: true,
    default_branch: true,
  });
  assert.deepEqual(manifest.languages, ["javascript-typescript", "actions"]);
});

test("PR security scans trust base SHA config, never PR head config", async () => {
  const request = parseSecurityScanRequest({
    schema_version: "1",
    request_id: "scan-pr-7",
    repository: "fongap/example",
    source_sha: sourceSha,
    pr_number: 7,
  });
  const facts = await resolveSecurityScanFacts(
    {
      async get(path: string): Promise<unknown> {
        if (path === "repos/fongap/example") return { default_branch: "main", private: false };
        if (path === "repos/fongap/example/pulls/7") {
          return {
            head: { sha: sourceSha },
            base: { sha: baseSha },
          };
        }
        throw new Error(`unexpected path: ${path}`);
      },
    },
    request
  );
  assert.equal(facts.config_ref, baseSha);
  assert.equal(facts.ref, "refs/pull/7/head");
});

test("default branch security scans require the current default head", async () => {
  const request = parseSecurityScanRequest({
    schema_version: "1",
    request_id: "scan-main",
    repository: "fongap/example",
    source_sha: sourceSha,
    pr_number: 0,
  });
  const facts = await resolveSecurityScanFacts(
    {
      async get(path: string): Promise<unknown> {
        if (path === "repos/fongap/example") return { default_branch: "trunk", private: false };
        if (path === "repos/fongap/example/commits/trunk") return { sha: sourceSha };
        throw new Error(`unexpected path: ${path}`);
      },
    },
    request
  );
  assert.equal(facts.config_ref, sourceSha);
  assert.equal(facts.ref, "refs/heads/trunk");

  await assert.rejects(
    resolveSecurityScanFacts(
      {
        async get(path: string): Promise<unknown> {
          if (path === "repos/fongap/example") return { default_branch: "trunk", private: false };
          return { sha: baseSha };
        },
      },
      request
    ),
    /default branch has moved/
  );
});

test("governed non-default branch security scans bind the explicit target head", async () => {
  const repository = "fongap-labs/delta";
  const request = parseSecurityScanRequest({
    schema_version: "1",
    request_id: "scan-branch",
    repository,
    source_sha: sourceSha,
    pr_number: 0,
    target_branch: "main",
  });
  const facts = await resolveSecurityScanFacts(
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${repository}`) return { default_branch: "custom", private: false };
        if (path === `repos/${repository}/commits/main`) return { sha: sourceSha };
        throw new Error(`unexpected path: ${path}`);
      },
    },
    request
  );
  assert.equal(facts.config_ref, sourceSha);
  assert.equal(facts.ref, "refs/heads/main");
  assert.equal(facts.default_branch, "custom");
  await assert.rejects(
    resolveSecurityScanFacts(
      {
        async get(path: string): Promise<unknown> {
          if (path === `repos/${repository}`) return { default_branch: "custom", private: false };
          throw new Error(`unexpected path: ${path}`);
        },
      },
      parseSecurityScanRequest({
        schema_version: "1",
        request_id: "scan-unmanaged",
        repository,
        source_sha: sourceSha,
        pr_number: 0,
        target_branch: "feature",
      })
    ),
    /not governed/
  );
});

test("security scan facts carry repository visibility", async () => {
  const request = parseSecurityScanRequest({
    schema_version: "1",
    request_id: "scan-private",
    repository: "fongap/private",
    source_sha: sourceSha,
    pr_number: 0,
  });
  const facts = await resolveSecurityScanFacts(
    {
      async get(path: string): Promise<unknown> {
        if (path === "repos/fongap/private") return { default_branch: "main", private: true };
        if (path === "repos/fongap/private/commits/main") return { sha: sourceSha };
        throw new Error(`unexpected path: ${path}`);
      },
    },
    request
  );
  assert.equal(facts.is_private, true);
});

test("Python scan is omitted only with a complete immutable other-language tree; ambiguity retains coverage", async () => {
  const treeSha = "d".repeat(40);
  const blob = (path: string, mode = "100644") => ({ path, mode, type: "blob", sha: "c".repeat(40) });
  const tree = { sha: treeSha, truncated: false, tree: [
    blob("README.md"), blob("engine/tool.mjs"), blob(".github/CODEOWNERS"),
    blob(".gitattributes"), blob(".gitignore"), blob(".node-version"),
    blob("packages/core/src/contract.mts"), blob("apps/desktop/preload.cts"),
    blob("apps/desktop/host/Launcher.cs"), blob("apps/desktop/workspace.css"),
    blob("apps/desktop/scripts/build.ps1"),
  ] };
  assert.equal(provenPythonAbsent(tree, treeSha), true);
  for (const entry of [blob("tool.py"), blob("tool.PYW"), blob("tool.pyi"), blob("script"), blob("nested/.gitignore"), blob("unknown.dat"), blob("script.js", "100755"), { ...blob("link", "120000") }]) {
    assert.equal(provenPythonAbsent({ ...tree, tree: [...tree.tree, entry] }, treeSha), false);
  }
  assert.equal(provenPythonAbsent({ ...tree, truncated: true }, treeSha), false);
  assert.equal(provenPythonAbsent(tree, "a".repeat(40)), false);
  assert.equal(provenPythonAbsent({ ...tree, tree: [blob("a.js"), blob("a.js")] }, treeSha), false);
  const manifest = parseSecurityScanManifest({schema_version: "1", engine: "codeql", runner_profile: "linux-standard", build_mode: "none", languages: ["javascript-typescript", "python"], pull_requests: true, default_branch: true});
  const facts = { repository: "fongap/example", source_sha: sourceSha, config_ref: baseSha, pr_number: 1, ref: "refs/pull/1/head", default_branch: "main", is_private: false };
  const reader = { async get(path: string) {
    if (path.endsWith(`/git/commits/${sourceSha}`)) return { sha: sourceSha, tree: { sha: treeSha } };
    if (path.endsWith(`/git/trees/${treeSha}?recursive=1`)) return tree;
    throw new Error(`unexpected ${path}`);
  } };
  assert.deepEqual(await applicableSecurityLanguages(reader, facts, manifest), { languages: ["javascript-typescript"], skipped: ["python"], treeSha });
  assert.deepEqual((await applicableSecurityLanguages(reader, facts, { ...manifest, languages: ["python"] })).languages, ["python"]);
});
