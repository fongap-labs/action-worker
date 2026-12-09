import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assemblePortable } from "../scripts/assemble-portable-package.ts";

test("portable assembly creates an isolated layout and refuses to overwrite user data", async () => {
  const root = await mkdtemp(join(tmpdir(), "portable-"));
  try {
    const app = join(root, "source");
    const other = join(root, "docs");
    const launcher = join(root, "Example.exe");
    const output = join(root, "output");
    await mkdir(app);
    await mkdir(other);
    await writeFile(join(app, "program"), "program");
    await writeFile(join(other, "LICENSE"), "license");
    await writeFile(launcher, "fixture");
    const target = { type: "portable", platform: "windows", arch: "x64", format: "zip" };
    const inputs = { app, other, launcher, output };
    await assemblePortable(target, inputs);
    assert.deepEqual((await readdir(output)).sort(), ["App", "Data", "Example.exe", "Other"]);
    assert.deepEqual(await readdir(join(output, "Data")), []);
    assert.equal(await readFile(join(output, "App", "program"), "utf8"), "program");
    await writeFile(join(output, "Data", "settings"), "user");
    await assert.rejects(() => assemblePortable(target, inputs));
    assert.equal(await readFile(join(output, "Data", "settings"), "utf8"), "user");
    await assert.rejects(() =>
      assemblePortable(target, { ...inputs, output: join(app, "nested") })
    );
    await assert.rejects(() => assemblePortable({ ...target, type: "cli" }, inputs));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
