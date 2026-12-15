import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReleaseTitle } from "../scripts/publish-release.ts";
import { parseReleaseBuildManifest } from "../scripts/validate-release-build-request.ts";

const build = parseReleaseBuildManifest({
  schema_version: 1,
  artifact_name: "delta-release",
  target_repository: "fongap-labs/delta",
  release_key: "delta",
  release_name: "Delta",
  release_notes: "Delta Windows portable release.",
  license_expression: "Apache-2.0",
  node_version_file: ".nvmrc",
  python_version_file: ".python-version",
  sbom_asset: "delta-windows-x64-portable.sbom.cdx.json",
  builds: [
    {
      id: "windows-portable",
      runner_profile: "windows-build",
      target: "x86_64-pc-windows-msvc",
      script: ".github/scripts/release-build.ps1",
      assets: ["delta-windows-x64-portable.zip"],
      attest_asset: "delta-windows-x64-portable.zip",
    },
  ],
});

test("release packaging blocks sensitive assets before generating the governed artifact", async () => {
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(".github/workflows/release-app.yml", "utf8")
  );
  const start = source.indexOf("\n  package:\n");
  assert.notEqual(start, -1);
  const packageSteps = source.slice(start);
  const scan = packageSteps.indexOf("- name: Enforce release artifact privacy gate");
  const manifest = packageSteps.indexOf("- name: Build manifest and provenance");
  const upload = packageSteps.indexOf("- name: Upload governed release artifact");
  assert.ok(scan > 0 && scan < manifest && manifest < upload);
  assert.match(packageSteps.slice(scan, manifest), /aw-engine" artifact-privacy-scan/);
  assert.match(packageSteps.slice(scan, manifest), /policies\/security\.json/);
  assert.doesNotMatch(
    packageSteps.slice(scan, manifest),
    /continue-on-error|AW_RELEASE_WRITE|AW_ADMIN_TOKEN/
  );
});
