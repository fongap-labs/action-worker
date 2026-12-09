import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyPackagingAsset } from "../scripts/verify-packaging-asset.ts";

test("declared packaging rejects mismatched headers and empty assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-check-"));
  try {
    const path = join(root, "program.zip");
    const target = { type: "portable", platform: "windows", arch: "x64", format: "zip" };
    await writeFile(path, "fixture");
    await assert.rejects(() => verifyPackagingAsset(target, path));
    await writeFile(path, Buffer.from("504b0304", "hex"));
    await verifyPackagingAsset(target, path);
    await writeFile(path, "");
    await assert.rejects(() => verifyPackagingAsset(target, path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
