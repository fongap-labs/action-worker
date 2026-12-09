import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolvePortableLaunch } from "../scripts/resolve-portable-launch.ts";

test("portable launch resolves relocated package paths and rejects traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "launch-test-"));
  try {
    const original = join(root, "original");
    const moved = join(root, "moved package");
    await mkdir(original);
    for (const name of ["App", "Data", "Other"]) {
      await mkdir(join(original, name));
    }
    await writeFile(join(original, "launcher"), "fixture");
    await writeFile(join(original, "App", "program"), "fixture");
    await rename(original, moved);
    const launcher = join(moved, "launcher");
    const result = await resolvePortableLaunch(launcher, "program");
    assert.deepEqual(result, {
      executable: join(moved, "App", "program"),
      cwd: join(moved, "App"),
      data: join(moved, "Data"),
      other: join(moved, "Other"),
    });
    await assert.rejects(() => resolvePortableLaunch(launcher, "../launcher"));
    await assert.rejects(() => resolvePortableLaunch(launcher, launcher));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
