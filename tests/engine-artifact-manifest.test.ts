import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { artifactManifest } from "../scripts/engine-artifact-manifest.ts";

const cargo = '[package]\nname = "aw-engine"\nversion = "0.1.0"\n';

test("engine artifact manifest pins package identity and full digest", () => {
  const bytes = new TextEncoder().encode("binary fixture");
  const manifest = artifactManifest(cargo, "aw-engine", "x86_64-unknown-linux-gnu", bytes);
  assert.deepEqual(manifest, {
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    target: "x86_64-unknown-linux-gnu",
    binary: "aw-engine",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
});
