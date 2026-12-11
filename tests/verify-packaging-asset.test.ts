import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCommand } from "../scripts/runtime-command.ts";
import { verifyPackagingAsset } from "../scripts/verify-packaging-asset.ts";

async function hasPythonVerifier(): Promise<boolean> {
  try {
    const version = await runCommand(process.platform === "win32" ? "py" : "python3", [
      ...(process.platform === "win32" ? ["-3"] : []),
      "--version",
    ]);
    return /Python 3\.\d+/.test(version.toString("utf8"));
  } catch {
    return false;
  }
}

test("declared packaging rejects extension mismatches and empty assets before invoking the verifier", async () => {
  const root = await mkdtemp(join(tmpdir(), "asset-check-"));
  try {
    const path = join(root, "program.txt");
    const target = {
      type: "portable",
      platform: "windows",
      arch: "x64",
      format: "zip",
      product: "Sample",
    };
    await writeFile(path, "fixture");
    await assert.rejects(() => verifyPackagingAsset(target, path));
    await writeFile(join(root, "program.zip"), "");
    await assert.rejects(() => verifyPackagingAsset(target, join(root, "program.zip")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("portable archive requires standard roots and empty data", async (t) => {
  if (process.platform !== "linux")
    return t.skip("Linux portable verification requires a native ELF launcher");
  if (!(await hasPythonVerifier()))
    return t.skip("Python verifier is unavailable in this environment");
  const root = await mkdtemp(join(tmpdir(), "portable-check-"));
  try {
    const payload = join(root, "payload");
    await mkdir(payload);
    await mkdir(join(payload, "Sample"));
    for (const name of ["App", "Data", "Other"]) {
      await mkdir(join(payload, "Sample", name));
    }
    await copyFile(process.execPath, join(payload, "Sample", "App", "sample"));
    await chmod(join(payload, "Sample", "App", "sample"), 0o755);
    const launcher = join(payload, "Sample", "Sample");
    await writeFile(
      launcher,
      '#!/bin/sh\nHERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HERE/App/sample" "$@"\n'
    );
    await chmod(launcher, 0o755);
    const path = join(root, "portable.tar.gz");
    const target = {
      type: "portable",
      platform: "linux",
      arch: process.arch,
      format: "tar.gz",
      product: "Sample",
    };
    const args = ["-czf", path, "-C", payload, "Sample"];
    await runCommand("tar", args);
    await verifyPackagingAsset(target, path);
    await writeFile(join(payload, "Sample", "Data", "private"), "fixture");
    await runCommand("tar", args);
    await assert.rejects(() => verifyPackagingAsset(target, path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native verifier rejects archive traversal, duplicate paths, and escaping links", async (t) => {
  if (!(await hasPythonVerifier()))
    return t.skip("Python verifier is unavailable in this environment");
  const root = await mkdtemp(join(tmpdir(), "hostile-archive-check-"));
  try {
    const script = [
      "import stat, sys, zipfile",
      "with zipfile.ZipFile(sys.argv[1], 'w') as archive: archive.writestr('../outside.txt', 'escape')",
      "with zipfile.ZipFile(sys.argv[2], 'w') as archive:",
      "    archive.writestr('duplicate.txt', 'one')",
      "    archive.writestr('duplicate.txt', 'two')",
      "with zipfile.ZipFile(sys.argv[3], 'w') as archive:",
      "    entry = zipfile.ZipInfo('safe/link')",
      "    entry.external_attr = (stat.S_IFLNK | 0o777) << 16",
      "    archive.writestr(entry, '../../outside.txt')",
    ].join("\n");
    const assets = ["traversal.zip", "duplicate.zip", "link-escape.zip"].map((name) =>
      join(root, name)
    );
    await runCommand(process.platform === "win32" ? "py" : "python3", [
      ...(process.platform === "win32" ? ["-3"] : []),
      "-c",
      script,
      ...assets,
    ]);
    const target = { type: "cli", platform: "windows", arch: "x64", format: "zip" };
    for (const asset of assets) await assert.rejects(() => verifyPackagingAsset(target, asset));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native disk images and container archives reject arbitrary files", async (t) => {
  if (!(await hasPythonVerifier()))
    return t.skip("Python verifier is unavailable in this environment");
  const root = await mkdtemp(join(tmpdir(), "native-check-"));
  try {
    const dmg = join(root, "invalid.dmg");
    const oci = join(root, "invalid.oci");
    await writeFile(dmg, "fixture");
    await writeFile(oci, "fixture");
    await assert.rejects(() =>
      verifyPackagingAsset(
        { type: "installer", platform: "macos", arch: "arm64", format: "dmg" },
        dmg
      )
    );
    await assert.rejects(() =>
      verifyPackagingAsset(
        { type: "container", platform: "linux", arch: "multi", format: "oci" },
        oci
      )
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
