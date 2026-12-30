import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

test("assembly CLI accepts a trusted JSON file handoff with spaces", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "release assembly-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const staging = join(root, ".packaging");
  await mkdir(staging);
  await writeFile(join(staging, "source.exe"), "fixture");
  await writeFile(join(staging, "recipe.json"), JSON.stringify({ input: "source.exe", output: "release.exe" }));
  const targetFile = join(root, "target file.json");
  await writeFile(targetFile, JSON.stringify({ type: "installer", platform: "windows", arch: "x64", format: "exe" }));
  const script = resolve("scripts/assemble-release-output.ts");
  const result = spawnSync(process.execPath, [script, root, "@" + targetFile], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(root, "release.exe"), "utf8"), "fixture");
});
