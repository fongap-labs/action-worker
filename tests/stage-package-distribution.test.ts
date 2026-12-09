import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../scripts/runtime-command.ts";
import { packageDistribution } from "../scripts/stage-package-distribution.ts";

test("distribution staging preserves native assets and rejects mismatched formats", async () => {
  const root = await mkdtemp(join(tmpdir(), "distribution-test-"));
  try {
    const input = join(root, "source.msi");
    const output = join(root, "release.msi");
    const target = { type: "installer", platform: "windows", arch: "x64", format: "msi" };
    await writeFile(input, "fixture");
    await packageDistribution(target, input, output);
    assert.equal(await readFile(output, "utf8"), "fixture");
    await assert.rejects(() => packageDistribution(target, input, output));
    await assert.rejects(() => packageDistribution(target, input, join(root, "wrong.exe")));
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
