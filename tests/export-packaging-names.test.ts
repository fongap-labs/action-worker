import assert from "node:assert/strict";
import { test } from "node:test";
import { packagingNameEnvironment } from "../scripts/export-packaging-names.ts";

test("central names are exported for product builds", () => {
  const result = packagingNameEnvironment({
    type: "portable",
    platform: "windows",
    arch: "x64",
    format: "zip",
    product: "Sample",
  });
  assert.match(result, /^AW_PACKAGE_EXECUTABLE=sample\.exe$/m);
  assert.match(result, /^AW_PACKAGE_LAUNCHER=Sample\.exe$/m);
  assert.match(result, /^AW_PACKAGE_COMMAND=sample$/m);
  assert.match(result, /^AW_PACKAGE_PRODUCTROOT=Sample$/m);
  assert.match(result, /^AW_PACKAGE_CLI=sample\.cmd$/m);
  assert.match(result, /^AW_PACKAGE_ARCHIVE=Sample-win-x64\.zip$/m);
});
