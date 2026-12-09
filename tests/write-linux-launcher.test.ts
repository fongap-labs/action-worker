import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../scripts/runtime-command.ts";
import { writeLinuxLauncher } from "../scripts/write-linux-launcher.ts";

test("Linux launcher forwards arguments and data path after relocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-launcher-"));
  try {
    const original = join(root, "original");
    const moved = join(root, "moved package");
    await mkdir(original);
    for (const name of ["App", "Data", "Other"]) {
      await mkdir(join(original, name));
    }
    await writeFile(
      join(original, "App", "program"),
      '#!/bin/sh\nprintf "%s\\n" "$PRODUCT_DATA" "$1"\n',
      { mode: 0o755 }
    );
    const launcher = join(original, "launch");
    await writeLinuxLauncher(launcher, "program", "PRODUCT_DATA");
    await assert.rejects(() => writeLinuxLauncher(launcher, "program", "PRODUCT_DATA"));
    await assert.rejects(() => writeLinuxLauncher(launcher, "../program", "PRODUCT_DATA"));
    await rename(original, moved);
    if (process.platform === "linux") {
      const result = await runCommand(join(moved, "launch"), ["argument with spaces"], {
        cwd: root,
      });
      assert.equal(result.toString(), `${join(moved, "Data")}\nargument with spaces\n`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
