import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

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
