import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../scripts/runtime-command.ts";
import { packageDistribution } from "../scripts/stage-package-distribution.ts";

test("distribution staging preserves native assets and rejects mismatched formats", async () => {
  const root = await mkdtemp(join(tmpdir(), "distribution-test-"));
  try {
    const input = join(root, "source.exe");
    const output = join(root, "release.exe");
    const target = { type: "installer", platform: "windows", arch: "x64", format: "exe" };
    await writeFile(input, "fixture");
    await packageDistribution(target, input, output);
    assert.equal(await readFile(output, "utf8"), "fixture");
    await assert.rejects(() => packageDistribution(target, input, output));
    await assert.rejects(() => packageDistribution(target, input, join(root, "wrong.zip")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("CLI distribution archives the supplied executable", async () => {
  const root = await mkdtemp(join(tmpdir(), "cli-test-"));
  try {
    const input = join(root, "program");
    const output = join(root, "program.tar.gz");
    const target = { type: "cli", platform: "linux", arch: "x64", format: "tar.gz" };
    await writeFile(input, "fixture", { mode: 0o755 });
    await packageDistribution(target, input, output);
    assert.equal((await runCommand("tar", ["-tzf", output])).toString().trim(), "program");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Worker distributions archive the declared payload directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "bundle-test-"));
  try {
    const input = join(root, "payload");
    await mkdir(input);
    await writeFile(join(input, "entry.js"), "fixture");
    for (const type of ["worker"]) {
      const target = { type, platform: "any", arch: "any", format: "tar.gz" };
      const output = join(root, `${type}.tar.gz`);
      await packageDistribution(target, input, output);
      const listing = await runCommand("tar", ["-tzf", output]);
      assert.match(listing.toString(), /entry\.js/);
      await assert.rejects(() => packageDistribution(target, input, join(input, "bad.tar.gz")));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plugin, npm and OCI distributions preserve native tool output", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-package-test-"));
  try {
    for (const target of [
      { type: "plugin", platform: "any", arch: "any", format: "tgz" },
      { type: "npm", platform: "any", arch: "any", format: "tgz" },
      { type: "container", platform: "linux", arch: "x64", format: "oci" },
    ]) {
      const input = join(root, `${target.type}-source.${target.format}`);
      const output = join(root, `${target.type}-release.${target.format}`);
      await writeFile(input, "fixture");
      await packageDistribution(target, input, output);
      assert.equal(await readFile(output, "utf8"), "fixture");
      await assert.rejects(() => packageDistribution(target, input, output));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
