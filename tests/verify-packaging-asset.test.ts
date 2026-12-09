import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../scripts/runtime-command.ts";
import { verifyPackagingAsset } from "../scripts/verify-packaging-asset.ts";

test("declared packaging rejects mismatched headers and empty assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-check-"));
  try {
    const path = join(root, "program.zip");
    const target = { type: "portable", platform: "windows", arch: "x64", format: "zip" };
    await writeFile(path, "fixture");
    await assert.rejects(() => verifyPackagingAsset(target, path));
    await writeFile(path, Buffer.from("504b0304", "hex"));
    await assert.rejects(() => verifyPackagingAsset(target, path));
    await writeFile(path, "");
    await assert.rejects(() => verifyPackagingAsset(target, path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("portable archive requires standard roots and empty data", async () => {
  const root = await mkdtemp(join(tmpdir(), "portable-check-"));
  try {
    const payload = join(root, "payload");
    await mkdir(payload);
    for (const name of ["App", "Data", "Other"]) {
      await mkdir(join(payload, name));
    }
    await writeFile(join(payload, "launch"), "fixture");
    const path = join(root, "portable.tar.gz");
    const target = { type: "portable", platform: "linux", arch: "x64", format: "tar.gz" };
    const args = ["-czf", path, "-C", payload, "App", "Data", "Other", "launch"];
    await runCommand("tar", args);
    await verifyPackagingAsset(target, path);
    await writeFile(join(payload, "Data", "private"), "fixture");
    await runCommand("tar", args);
    await assert.rejects(() => verifyPackagingAsset(target, path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native disk images and container archives reject arbitrary files", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-check-"));
  try {
    const path = join(root, "invalid");
    await writeFile(path, "fixture");
    for (const target of [
      { type: "installer", platform: "macos", arch: "arm64", format: "dmg" },
      { type: "container", platform: "linux", arch: "multi", format: "oci" },
    ]) {
      await assert.rejects(() => verifyPackagingAsset(target, path));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
