import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assembleReleaseOutput } from "../scripts/assemble-release-output.ts";

test("release assembly stages native output and preserves legacy builds", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-assembly-"));
  try {
    const target = { type: "installer", platform: "windows", arch: "x64", format: "msi" };
    await assembleReleaseOutput(root, target);
    const staging = join(root, ".packaging");
    await mkdir(staging);
    await writeFile(join(staging, "source.msi"), "fixture");
    const recipe = join(staging, "recipe.json");
    await writeFile(recipe, JSON.stringify({ input: "source.msi", output: "../bad.msi" }));
    await assert.rejects(() => assembleReleaseOutput(root, target));
    await writeFile(recipe, JSON.stringify({ input: "source.msi", output: "release.msi" }));
    await assembleReleaseOutput(root, target);
    assert.equal(await readFile(join(root, "release.msi"), "utf8"), "fixture");
    await assert.rejects(() => readFile(recipe));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
