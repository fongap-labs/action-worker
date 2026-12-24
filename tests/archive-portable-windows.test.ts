import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { archivePortable } from "../scripts/archive-portable-package.ts";
import { extractPackagingAsset } from "../scripts/extract-packaging-asset.ts";

function minimalPe(): Buffer {
  const data = Buffer.alloc(0x400);
  data.write("MZ", 0, "ascii");
  data.writeUInt32LE(0x80, 0x3c);
  data.write("PE\0\0", 0x80, "ascii");
  data.writeUInt16LE(0x8664, 0x84);
  data.writeUInt16LE(1, 0x86);
  data.writeUInt16LE(240, 0x94);
  data.writeUInt16LE(0x0022, 0x96);
  const optional = 0x98;
  data.writeUInt16LE(0x020b, optional);
  data.writeUInt32LE(0x1000, optional + 16);
  data.writeUInt32LE(0x2000, optional + 56);
  data.writeUInt32LE(0x200, optional + 60);
  const section = optional + 240;
  data.writeUInt32LE(0x200, section + 16);
  data.writeUInt32LE(0x200, section + 20);
  return data;
}

test("Windows ZIP archives work with drive-letter paths and named launcher", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows-specific archive regression");
  const root = await mkdtemp(join(tmpdir(), "portable-win-archive-"));
  try {
    const app = join(root, "app");
    const other = join(root, "other");
    await mkdir(app);
    await mkdir(other);
    const pe = minimalPe();
    await writeFile(join(app, "Delta.exe"), pe);
    await writeFile(join(app, "Delta.cmd"), "fixture");
    await writeFile(join(other, "README.md"), "fixture");
    await writeFile(join(other, "说明 文件.txt"), "unicode fixture");
    const launcher = join(root, "Delta.exe");
    await writeFile(launcher, pe);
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
    const target = {
      type: "portable",
      platform: "windows",
      arch: "x64",
      format: "zip",
      product: "Delta",
    };
    const extracted = await extractPackagingAsset(target, archive, join(root, "验收 目录"));
    assert.equal(extracted.format, "zip");
    assert.equal(extracted.directory, resolve(root, "验收 目录", "Delta"));
    assert.deepEqual((await readdir(extracted.directory)).sort(), [
      "App",
      "Data",
      "Delta.exe",
      "Other",
    ]);
    assert.deepEqual(await readdir(join(extracted.directory, "Data")), []);
    assert.deepEqual((await readdir(join(extracted.directory, "App"))).sort(), [
      "delta.cmd",
      "delta.exe",
    ]);
    assert.deepEqual((await readdir(join(extracted.directory, "Other"))).sort(), [
      "README.md",
      "说明 文件.txt",
    ]);
    assert.equal(
      await readFile(join(extracted.directory, "Other", "说明 文件.txt"), "utf8"),
      "unicode fixture"
    );
    assert.deepEqual(
      await readFile(join(extracted.directory, "Delta.exe")),
      await readFile(join(extracted.directory, "App", "delta.exe"))
    );
    await assert.rejects(
      extractPackagingAsset(target, archive, extracted.directory),
      /must be empty/
    );
    const bytes = await readFile(archive);
    const corrupt = join(root, "corrupt.zip");
    await writeFile(corrupt, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const corruptDestination = join(root, "corrupt-output");
    await assert.rejects(extractPackagingAsset(target, corrupt, corruptDestination));
    assert.equal(existsSync(corruptDestination), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
