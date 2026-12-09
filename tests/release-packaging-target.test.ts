import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePackagingTarget } from "../scripts/release-packaging-target.ts";

test("mainstream packaging accepts mobile and multi-architecture targets", () => {
  for (const target of [
    { type: "installer", platform: "android", arch: "universal", format: "apk" },
    { type: "installer", platform: "ios", arch: "arm64", format: "ipa" },
    { type: "container", platform: "linux", arch: "multi", format: "oci" },
    { type: "plugin", platform: "any", arch: "any", format: "tgz" },
  ]) {
    assert.deepEqual(parsePackagingTarget(target), target);
  }
});

test("retired packaging combinations fail closed", () => {
  for (const target of [
    { type: "installer", platform: "windows", arch: "x64", format: "msi" },
    { type: "installer", platform: "linux", arch: "x64", format: "rpm" },
    { type: "installer", platform: "ios", arch: "x64", format: "ipa" },
    { type: "plugin", platform: "any", arch: "any", format: "zip" },
    { type: "plugin", platform: "any", arch: "any", format: "tar.gz" },
    { type: "worker", platform: "any", arch: "any", format: "zip" },
    { type: "cli", platform: "linux", arch: "x64", format: "binary" },
    { type: "cli", platform: "windows", arch: "x64", format: "exe" },
  ]) {
    assert.throws(() => parsePackagingTarget(target));
  }
});
