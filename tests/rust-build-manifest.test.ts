import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderBuildManifest } from "../scripts/build-rust-engine.ts";

const manifestPath = "rust-engine/dist/manifest.json";
const buildScript = readFileSync(
  new URL("../scripts/build-rust-engine.ts", import.meta.url),
  "utf8"
);

test("rust build manifest is generated into ignored build output", () => {
  const ignored = spawnSync("git", ["check-ignore", "--quiet", "--no-index", "--", manifestPath], {
    encoding: "utf8",
  });
  assert.equal(ignored.status, 0, ignored.stderr);
  assert.match(buildScript, /MANIFEST_PATH = "rust-engine\/dist\/manifest\.json"/);
});

test("rust build manifest binds binary metadata to a full source SHA", () => {
  const sourceSha = "0123456789abcdef0123456789abcdef01234567";
  const value = JSON.parse(
    renderBuildManifest({
      name: "aw-engine",
      version: "0.1.0",
      sourceSha,
      isSourceDirty: true,
      target: "x86_64-pc-windows-msvc",
      toolchain: "rustc 1.100.1",
      binary: "aw-engine.exe",
      sha256: "a".repeat(64),
      bytes: 1,
    })
  ) as Record<string, unknown>;
  assert.equal(value.source_sha, sourceSha);
  assert.equal(value.source_dirty, true);
  assert.match(String(value.sha256), /^[0-9a-f]{64}$/);
});
