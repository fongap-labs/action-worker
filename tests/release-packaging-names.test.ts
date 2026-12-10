import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePackagingNames } from "../scripts/release-packaging-target.ts";

test("portable names preserve product casing and lowercase the command", () => {
  assert.deepEqual(
    resolvePackagingNames({
      type: "portable",
      platform: "windows",
      arch: "x64",
      format: "zip",
      product: "Sample",
    }),
    {
      productRoot: "Sample",
      executable: "Sample.exe",
      launcher: "Sample.exe",
      command: "sample",
      cli: "Sample.cmd",
      archive: "Sample-win-x64.zip",
    }
  );
});
