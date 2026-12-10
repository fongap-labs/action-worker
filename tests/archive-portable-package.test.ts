import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { archivePortable } from "../scripts/archive-portable-package.ts";
import { runCommand } from "../scripts/runtime-command.ts";

test("portable archive contains the standard layout and refuses existing output", async () => {
  const root = await mkdtemp(join(tmpdir(), "archive-test-"));
  try {
    const app = join(root, "source");
    const other = join(root, "docs");
    const launcher = join(root, "Example");
    const output = join(root, "example.tar.gz");
    await mkdir(app);
    await mkdir(other);
    await writeFile(join(app, "program"), "program");
    await writeFile(launcher, "fixture");
    const target = {
      type: "portable",
      platform: "linux",
      arch: "x64",
      format: "tar.gz",
      product: "Example",
    };
    const inputs = { app, other, launcher, output };
    await archivePortable(target, inputs);
    const listing = (await runCommand("tar", ["-tzf", output])).toString("utf8");
    for (const name of [
      "Example/",
      "Example/App/",
      "Example/Data/",
      "Example/Other/",
      "Example/Example",
    ]) {
      assert.ok(listing.split(/\r?\n/).includes(name));
    }
    const original = await readFile(output);
    await assert.rejects(() => archivePortable(target, inputs));
    assert.deepEqual(await readFile(output), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
