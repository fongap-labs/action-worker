import assert from "node:assert/strict";
import { test } from "node:test";
import releaseBuild from "../contracts/release-build.json" with { type: "json" };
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

test("every declared packaging combination is accepted by the runtime", () => {
  for (const { properties } of releaseBuild.properties.builds.items.properties.packaging.oneOf) {
    for (const arch of properties.arch.enum) {
      for (const format of properties.format.enum) {
        const target = {
          type: properties.type.const,
          platform: properties.platform.const,
          arch,
          format,
        };
        assert.deepEqual(parsePackagingTarget(target), target);
      }
    }
  }
});
