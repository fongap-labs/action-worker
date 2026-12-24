import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgePath } from "../scripts/verify-bridge-bootstrap.ts";
import {
  assertPublicDocsBootstrap,
  assertPublicExecutionManifestBootstrap,
  executionManifestPath,
} from "../scripts/verify-public-docs-bootstrap.ts";

const basePaths = [bridgePath, "LICENSE", "README.md"];

test("public empty-repository bootstrap accepts documentation-only changes", () => {
  assert.doesNotThrow(() =>
    assertPublicDocsBootstrap(
      basePaths,
      [...basePaths, "AGENTS.md", "projects/README.md"],
      ["AGENTS.md", "projects/README.md"]
    )
  );
});

test("public empty-repository bootstrap rejects source, manifests and workflow changes", () => {
  for (const path of [
    "src/index.ts",
    "projects/example/release.manifest.json",
    "projects/example/README.md",
    "docs/extra.md",
    ".github/workflows/ci.yml",
    bridgePath,
    "docs/../src/index.ts",
  ]) {
    assert.throws(() => assertPublicDocsBootstrap(basePaths, [...basePaths, path], [path]));
  }
});

test("public empty-repository bootstrap rejects repositories that already contain source", () => {
  assert.throws(() =>
    assertPublicDocsBootstrap(
      [...basePaths, "src/index.ts"],
      [...basePaths, "src/index.ts", "README.md"],
      ["README.md"]
    )
  );
});

test("public empty-repository execution bootstrap accepts one unprivileged Linux CI job", () => {
  const value = {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "linux",
            runner_profile: "linux-standard",
            command: ["node", "{target_root}/projects/baton/scripts/ci.mjs"],
            timeout_minutes: 30,
            capability_requests: ["source.read"],
          },
        ],
      },
    },
  };
  assert.doesNotThrow(() =>
    assertPublicExecutionManifestBootstrap(
      basePaths,
      [...basePaths, executionManifestPath],
      [executionManifestPath],
      value
    )
  );
});

test("public empty-repository execution bootstrap rejects additional jobs, operations and privileges", () => {
  const value = {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "linux",
            runner_profile: "linux-standard",
            command: ["node", "{target_root}/projects/baton/scripts/ci.mjs"],
            timeout_minutes: 30,
            capability_requests: ["source.read"],
          },
        ],
      },
    },
  };
  const rejected = [
    { ...value, operations: { ...value.operations, build: value.operations.ci } },
    {
      schema_version: "1",
      operations: {
        ci: {
          jobs: [
            {
              ...value.operations.ci.jobs[0],
              capability_requests: ["source.read", "deployment.production"],
            },
          ],
        },
      },
    },
    {
      schema_version: "1",
      operations: {
        ci: {
          jobs: [
            value.operations.ci.jobs[0],
            { ...value.operations.ci.jobs[0], id: "other" },
          ],
        },
      },
    },
  ];
  for (const candidate of rejected) {
    assert.throws(() =>
      assertPublicExecutionManifestBootstrap(
        basePaths,
        [...basePaths, executionManifestPath],
        [executionManifestPath],
        candidate
      )
    );
  }
  assert.throws(() =>
    assertPublicExecutionManifestBootstrap(
      basePaths,
      [...basePaths, executionManifestPath, "projects/baton/scripts/ci.mjs"],
      [executionManifestPath],
      value
    )
  );
});
