import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assembleReleaseOutput } from "../scripts/assemble-release-output.ts";

test("release assembly stages native output and preserves legacy builds", async () => {
  const root = await mkdtemp(join(tmpdir(), "release-assembly-"));
  try {
    const target = { type: "installer", platform: "windows", arch: "x64", format: "exe" };
    await assembleReleaseOutput(root, target);
    const staging = join(root, ".packaging");
    await mkdir(staging);
    await writeFile(join(staging, "source.exe"), "fixture");
    const recipe = join(staging, "recipe.json");
    await writeFile(recipe, JSON.stringify({ input: "source.exe", output: "../bad.exe" }));
    await assert.rejects(() => assembleReleaseOutput(root, target));
    await writeFile(recipe, JSON.stringify({ input: "source.exe", output: "release.exe" }));
    await assembleReleaseOutput(root, target);
    assert.equal(await readFile(join(root, "release.exe"), "utf8"), "fixture");
    await assert.rejects(() => readFile(recipe));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
