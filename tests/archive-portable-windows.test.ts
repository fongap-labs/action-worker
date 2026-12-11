import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { archivePortable } from "../scripts/archive-portable-package.ts";

test("Windows ZIP archives work with drive-letter paths and named launcher", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows-specific archive regression");
  const root = await mkdtemp(join(tmpdir(), "portable-win-archive-"));
  try {
    const app = join(root, "app");
    const other = join(root, "other");
    await mkdir(app);
    await mkdir(other);
    await writeFile(join(app, "Delta.exe"), "fixture");
    await writeFile(join(app, "Delta.cmd"), "fixture");
    await writeFile(join(other, "README.md"), "fixture");
    const launcher = join(root, "Delta.exe");
    await writeFile(launcher, "fixture");
    const archive = join(root, "Delta-win-x64.zip");
    const originalPath = process.env.PATH;
    process.env.PATH = root;
    try {
      await archivePortable(
        { type: "portable", platform: "windows", arch: "x64", format: "zip", product: "Delta" },
        { app, other, launcher, output: archive }
      );
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
    const file = await open(archive, "r");
    try {
      const signature = Buffer.alloc(4);
      await file.read(signature, 0, 4, 0);
      assert.equal(signature.toString("hex"), "504b0304");
    } finally {
      await file.close();
    }
    const systemTar = join(
      process.env.SystemRoot ?? process.env.WINDIR ?? "",
      "System32",
      "tar.exe"
    );
    const result = spawnSync(systemTar, ["-tf", archive], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    for (const name of [
      "Delta/App/delta.exe",
      "Delta/App/delta.cmd",
      "Delta/Other/README.md",
      "Delta/Delta.exe",
      "Delta/Data/",
    ]) {
      assert.ok(
        result.stdout
          .replaceAll("\\", "/")
          .split(/\r?\n/)
          .some((line) => line.replace(/\/$/, "") === name.replace(/\/$/, "")),
        `Missing ${name} in archive listing:\n${result.stdout}`
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
