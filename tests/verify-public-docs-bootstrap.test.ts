import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgePath } from "../scripts/verify-bridge-bootstrap.ts";
import { assertPublicDocsBootstrap } from "../scripts/verify-public-docs-bootstrap.ts";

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
