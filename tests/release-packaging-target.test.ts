import assert from "node:assert/strict";
import { test } from "node:test";
import releaseBuild from "../contracts/release-build.json" with { type: "json" };
import {
  nativeArchitectureValues,
  nativeToolArchitectureValues,
  parsePackagingTarget,
  resolvePackagingNames,
} from "../scripts/release-packaging-target.ts";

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

test("the central archive name preserves the portable package layout", () => {
  const target = {
    type: "portable", platform: "windows", arch: "x64", format: "zip", product: "Delta",
  };
  const archive_name = "Delta-desktop-0.1.0-beta.1-win64.zip";
  const bound = { ...target, versioned_archive: true, archive_name };
  assert.deepEqual(resolvePackagingNames(bound), {
    ...resolvePackagingNames(target),
    archive: archive_name,
  });
  assert.throws(() => parsePackagingTarget({ ...target, archive_name }));
  assert.throws(() => parsePackagingTarget({ ...bound, archive_name: `../${archive_name}` }));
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
          ...(properties.type.const === "portable" ? { product: "Sample" } : {}),
        };
        const { product, ...unpackaged } = target;
        assert.deepEqual(
          parsePackagingTarget(target),
          product === undefined ? unpackaged : { ...unpackaged, product }
        );
      }
    }
  }
});

test("native package architecture mappings cover every declared platform and architecture", () => {
  for (const { properties } of releaseBuild.properties.builds.items.properties.packaging.oneOf) {
    const platform = properties.platform.const;
    if (platform === "any") continue;
    const formats = properties.format.enum;
    const nativePlatform =
      platform === "linux" && formats.includes("oci")
        ? "oci"
        : platform === "linux" && formats.includes("deb")
          ? "deb"
          : platform;
    const toolPlatform = platform === "linux" && formats.includes("oci") ? "oci" : platform;
    for (const arch of properties.arch.enum) {
      if (platform === "android" || formats.includes("oci")) {
        assert.equal(
          nativeArchitectureValues(nativePlatform, arch).length,
          arch === "universal" || arch === "multi" ? 2 : 1
        );
        assert.equal(
          nativeToolArchitectureValues(toolPlatform, arch).length,
          arch === "universal" || arch === "multi" ? 2 : 1
        );
      } else {
        assert.ok(
          nativeArchitectureValues(nativePlatform, arch).length > 0,
          `${nativePlatform}/${arch}`
        );
        assert.ok(
          nativeToolArchitectureValues(toolPlatform, arch).length > 0,
          `${toolPlatform}/${arch}`
        );
      }
    }
  }
  assert.deepEqual(nativeArchitectureValues("macos", "universal"), [16777223, 16777228]);
  assert.deepEqual(nativeToolArchitectureValues("oci", "multi"), ["linux/amd64", "linux/arm64"]);
});

test("all declared release formats preserve brand names and lowercase internal entries", () => {
  for (const { properties } of releaseBuild.properties.builds.items.properties.packaging.oneOf) {
    for (const arch of properties.arch.enum) {
      for (const format of properties.format.enum) {
        const type = properties.type.const;
        const platform = properties.platform.const;
        const names = resolvePackagingNames({
          type,
          platform,
          arch,
          format,
          product: "Sample-App",
        });
        const suffix = type === "installer" ? "-setup" : type === "cli" ? "-cli" : "";
        const platformName = platform === "windows" ? "win" : platform;
        assert.equal(names.productRoot, "Sample-App");
        assert.equal(names.command, "sample-app");
        assert.equal(names.executable, platform === "windows" ? "sample-app.exe" : "sample-app");
        assert.equal(names.cli, platform === "windows" ? "sample-app.cmd" : "sample-app");
        assert.equal(
          names.launcher,
          platform === "windows"
            ? "Sample-App.exe"
            : platform === "macos"
              ? "Sample-App.app"
              : "Sample-App"
        );
        assert.equal(names.archive, `Sample-App${suffix}-${platformName}-${arch}.${format}`);
      }
    }
  }
});
