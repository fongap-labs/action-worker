import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    await writeFile(join(app, "Example.EXE"), "program");
    await writeFile(join(other, "LICENSE"), "license");
    await writeFile(launcher, "fixture");
    await writeFile(join(other, "SHA256SUMS.txt"), "stale  App/Example.EXE\n");
    const target = {
      type: "portable",
      platform: "windows",
      arch: "x64",
      format: "zip",
      product: "Example",
    };
    const inputs = { app, other, launcher, output };
    await assemblePortable(target, inputs);
    assert.deepEqual(await readdir(output), ["Example"]);
    assert.deepEqual((await readdir(join(output, "Example"))).sort(), [
      "App",
      "Data",
      "Example.exe",
      "Other",
    ]);
    assert.deepEqual(await readdir(join(output, "Example", "Data")), []);
    assert.deepEqual(await readdir(join(output, "Example", "App")), ["example.exe"]);
    assert.equal(await readFile(join(output, "Example", "App", "example.exe"), "utf8"), "program");
    const manifest = await readFile(join(output, "Example", "Other", "SHA256SUMS.txt"), "utf8");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    assert.deepEqual(
      manifest.trimEnd().split("\n").sort(),
      [
        `${hash("program")}  App/example.exe`,
        `${hash("fixture")}  Example.exe`,
        `${hash("license")}  Other/LICENSE`,
      ].sort()
    );
    await writeFile(join(output, "Example", "Data", "settings"), "user");
    await assert.rejects(() => assemblePortable(target, inputs));
    assert.equal(await readFile(join(output, "Example", "Data", "settings"), "utf8"), "user");
    await assert.rejects(() =>
      assemblePortable(target, { ...inputs, output: join(app, "nested") })
    );
    await assert.rejects(() => assemblePortable({ ...target, type: "cli" }, inputs));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
