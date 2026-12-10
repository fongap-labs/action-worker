import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { assertPackagingRunner } from "../scripts/release-packaging-target.ts";
import { parseRunnerPolicy, resolveRunnerProfile } from "../scripts/runner-policy.ts";
import {
  parseReleaseBuildManifest,
  resolveReleaseBuildMatrix,
} from "../scripts/validate-release-build-request.ts";

const manifest = {
  schema_version: 1,
  artifact_name: "example-release",
  target_repository: "fongap-labs/external-vault",
  release_key: "example",
  release_name: "Example",
  release_notes: "Example release.",
  license_expression: "Apache-2.0",
  node_version_file: ".nvmrc",
  python_version_file: "",
  sbom_asset: "example.sbom.cdx.json",
  builds: [
    {
      id: "windows",
      runner_profile: "windows-build",
      target: "x86_64-pc-windows-msvc",
      script: ".github/scripts/release-build.ps1",
      assets: ["example.zip"],
      attest_asset: "example.zip",
    },
  ],
};

test("release build manifest keeps project metadata in the source repository", () => {
  const parsed = parseReleaseBuildManifest(manifest);
  assert.equal("runner_profile" in parsed, false);
  assert.equal(parsed.builds[0]?.runner_profile, "windows-build");
  assert.equal("runner" in (parsed.builds[0] ?? {}), false);
});

test("release build manifest rejects concrete runner labels and duplicate assets", () => {
  assert.throws(() =>
    parseReleaseBuildManifest({
      ...manifest,
      builds: [
        {
          ...manifest.builds[0],
          runner_profile: undefined,
          runner: "windows-latest",
        },
      ],
    })
  );

  assert.throws(() =>
    parseReleaseBuildManifest({
      ...manifest,
      builds: [
        manifest.builds[0],
        {
          ...manifest.builds[0],
          id: "windows-two",
        },
      ],
    })
  );
});

test("release build manifest cannot carry a version", () => {
  for (const field of ["version", "version_source"]) {
    assert.throws(
      () => parseReleaseBuildManifest({ ...manifest, [field]: "1.2.3" }),
      /manifest is invalid/
    );
  }
});

test("release build manifest rejects target ambiguity", () => {
  assert.throws(() =>
    parseReleaseBuildManifest({
      ...manifest,
      sbom_asset: "example.zip",
    })
  );
});

test("release build manifest may declare a repository-relative root", () => {
  for (const root of ["", "app", "projects/web"]) {
    assert.equal(parseReleaseBuildManifest({ ...manifest, root }).root, root);
  }
  assert.equal("root" in parseReleaseBuildManifest(manifest), false);
});

test("release build manifest rejects a root that leaves the repository", () => {
  for (const root of ["/projects/web", "projects/../secrets", "projects//web", 1]) {
    assert.throws(() => parseReleaseBuildManifest({ ...manifest, root }), /manifest is invalid/);
  }
});

test("release build script is a relative path from the product root", () => {
  for (const script of [
    ".github/scripts/release-build.ps1",
    "scripts/release-build.ps1",
    "build/win/release.ps1",
    "scripts/build-release.mjs",
  ]) {
    const parsed = parseReleaseBuildManifest({
      ...manifest,
      builds: [{ ...manifest.builds[0], script }],
    });
    assert.equal(parsed.builds[0]?.script, script);
  }
});

test("release build script must be a PowerShell or Node script inside the repository", () => {
  for (const script of [
    "",
    "release-build.sh",
    "release-build",
    "../outside/release-build.ps1",
    "/absolute/release-build.ps1",
    "scripts/../../release-build.ps1",
  ]) {
    assert.throws(
      () =>
        parseReleaseBuildManifest({
          ...manifest,
          builds: [{ ...manifest.builds[0], script }],
        }),
      /matrix entry is invalid/,
      `script accepted: ${script}`
    );
  }
});

test("portable Node builds may opt out of the Rust toolchain without affecting legacy builds", () => {
  const linux = {
    ...manifest.builds[0],
    id: "portable",
    runner_profile: "linux-standard",
    target: "portable",
    script: "scripts/build-release.mjs",
    setup_rust: false,
  };
  assert.equal(
    parseReleaseBuildManifest({ ...manifest, builds: [linux] }).builds[0]?.setup_rust,
    false
  );
  assert.equal(parseReleaseBuildManifest(manifest).builds[0]?.setup_rust, undefined);
  for (const setup_rust of ["false", 0, null]) {
    assert.throws(
      () =>
        parseReleaseBuildManifest({
          ...manifest,
          builds: [{ ...linux, setup_rust }],
        }),
      /matrix entry is invalid/
    );
  }
});

test("business-owned release matrix resolves across enabled central platform profiles", async () => {
  const policy = parseRunnerPolicy(JSON.parse(await readFile("policies/runner.json", "utf8")));
  const windows = manifest.builds[0];
  assert.ok(windows);
  const builds = [
    windows,
    {
      ...windows,
      id: "linux",
      runner_profile: "linux-standard",
      target: "x86_64-unknown-linux-gnu",
      script: "scripts/release-build.mjs",
      assets: ["example-linux.tar.gz"],
      attest_asset: "example-linux.tar.gz",
    },
    {
      ...windows,
      id: "macos",
      runner_profile: "macos-build",
      target: "universal-apple-darwin",
      script: "scripts/release-build.mjs",
      assets: ["example-macos.dmg"],
      attest_asset: "example-macos.dmg",
    },
  ];
  const parsed = parseReleaseBuildManifest({ ...manifest, builds });
  assert.deepEqual(
    parsed.builds.map((build) => build.id),
    ["windows", "linux", "macos"]
  );
  for (const build of parsed.builds) {
    const resolved = resolveRunnerProfile(policy, build.runner_profile);
    assert.equal(resolved.profile.trust_domain, "sandbox");
    assert.equal(resolved.profile.enabled, true);
  }
});

test("product acceptance script is optional and must stay within the product root", () => {
  assert.equal(parseReleaseBuildManifest(manifest).builds[0]?.acceptance_script, undefined);
  for (const script of ["scripts/verify.mjs", "scripts/verify.ps1"]) {
    const parsed = parseReleaseBuildManifest({
      ...manifest,
      builds: [{ ...manifest.builds[0], acceptance_script: script }],
    });
    assert.equal(parsed.builds[0]?.acceptance_script, script);
  }
  for (const script of ["", "../verify.mjs", "/tmp/verify.ps1", "scripts/verify.sh", 42]) {
    assert.throws(
      () =>
        parseReleaseBuildManifest({
          ...manifest,
          builds: [{ ...manifest.builds[0], acceptance_script: script }],
        }),
      /matrix entry is invalid/
    );
  }
});

test("Chromium release builds fail closed until a GitHub-hosted larger builder is enabled", async () => {
  const policy = parseRunnerPolicy(JSON.parse(await readFile("policies/runner.json", "utf8")));
  const chromium = policy.profiles["windows-chromium-build"];
  assert.ok(chromium);
  assert.equal(chromium.enabled, false);
  assert.equal(chromium.backend, "github-hosted");
  assert.equal(chromium.trust_domain, "sandbox");
  assert.deepEqual(chromium.fallback_profiles, []);
  assert.deepEqual(chromium.labels, ["aw-chromium-build"]);
  assert.throws(() => resolveRunnerProfile(policy, "windows-chromium-build"), /no enabled backend/);

  const ready = parseRunnerPolicy({
    ...policy,
    profiles: {
      ...policy.profiles,
      "windows-chromium-build": { ...chromium, enabled: true },
    },
  });
  const resolved = resolveRunnerProfile(ready, "windows-chromium-build");
  assert.equal(resolved.profile.backend, "github-hosted");
  assert.equal(resolved.profile.trust_domain, "sandbox");
  assert.deepEqual(resolved.profile.labels, chromium.labels);

  const workflow = await readFile(".github/workflows/release-app.yml", "utf8");
  assert.match(workflow, /timeout-minutes: 360/);
  assert.match(workflow, /BROWSER_BUILD_SOURCE_BUILD_ENABLED:/);
  assert.match(workflow, /brave-source-build/);
  assert.match(workflow, /node-version: \$\{\{ needs\.prepare\.outputs\.node_version \}\}/);
  assert.match(workflow, /pnpm@11\.28\.11/);
});

test("release runner readiness is checked before long-running CI evidence wait", async () => {
  const policy = parseRunnerPolicy(JSON.parse(await readFile("policies/runner.json", "utf8")));
  const disabledManifest = parseReleaseBuildManifest({
    ...manifest,
    builds: [{ ...manifest.builds[0], runner_profile: "windows-chromium-build" }],
  });
  assert.throws(
    () => resolveReleaseBuildMatrix(disabledManifest, policy),
    /no enabled backend: windows-chromium-build/
  );

  const readyMatrix = resolveReleaseBuildMatrix(parseReleaseBuildManifest(manifest), policy);
  assert.equal(readyMatrix.length, 1);
  assert.equal(readyMatrix[0]?.runner_profile, "windows-build");
  assert.deepEqual(JSON.parse(readyMatrix[0]?.runner_labels_json ?? "[]"), ["windows-latest"]);

  const implementation = await readFile("scripts/validate-release-build-request.ts", "utf8");
  const matrixPreflight = implementation.indexOf("  const matrix = resolveReleaseBuildMatrix(");
  const evidenceWait = implementation.indexOf("  await requireVerifiedCiEvidence(");
  assert.ok(matrixPreflight >= 0 && evidenceWait > matrixPreflight);
});

test("release preflight rejects a privileged runner without weakening trust boundaries", async () => {
  const policy = parseRunnerPolicy(JSON.parse(await readFile("policies/runner.json", "utf8")));
  const unsafeManifest = parseReleaseBuildManifest({
    ...manifest,
    builds: [{ ...manifest.builds[0], runner_profile: "production-deploy" }],
  });
  assert.throws(() => resolveReleaseBuildMatrix(unsafeManifest, policy), /sandbox trust domain/);
});

test("typed packaging is optional and rejects unsupported combinations", async () => {
  const policy = parseRunnerPolicy(JSON.parse(await readFile("policies/runner.json", "utf8")));
  const packaging = {
    type: "portable",
    platform: "windows",
    arch: "x64",
    format: "zip",
    product: "Example",
  };
  const build = {
    ...manifest.builds[0],
    assets: ["Example-win-x64.zip"],
    attest_asset: "Example-win-x64.zip",
    packaging,
  };
  const parsed = parseReleaseBuildManifest({
    ...manifest,
    builds: [build],
  });
  assert.deepEqual(resolveReleaseBuildMatrix(parsed, policy)[0]?.packaging, packaging);
  assert.throws(
    () =>
      parseReleaseBuildManifest({
        ...manifest,
        builds: [{ ...manifest.builds[0], packaging: { ...packaging, product: undefined } }],
      }),
    /product name/
  );
  assert.throws(
    () =>
      parseReleaseBuildManifest({
        ...manifest,
        builds: [
          {
            ...manifest.builds[0],
            assets: ["example.deb"],
            attest_asset: "example.deb",
            packaging: {
              type: "installer",
              platform: "linux",
              arch: "x64",
              format: "deb",
              signature_required: true,
            },
          },
        ],
      }),
    /does not support required signing/
  );
  for (const invalid of [
    { ...packaging, type: "unknown" },
    { ...packaging, format: "dmg" },
    { ...packaging, arch: "any" },
    { ...packaging, platform: "linux" },
    { ...packaging, extra: true },
    null,
  ]) {
    assert.throws(() =>
      parseReleaseBuildManifest({
        ...manifest,
        builds: [{ ...manifest.builds[0], packaging: invalid }],
      })
    );
  }
});

test("packaging runner preflight rejects incompatible and ambiguous operating systems", () => {
  const target = { type: "installer", platform: "ios", arch: "arm64", format: "ipa" };
  assert.doesNotThrow(() => assertPackagingRunner(target, ["macos-15"]));
  for (const labels of [["windows-latest"], ["ubuntu-24.04"], ["custom"], ["macos-15", "linux"]]) {
    assert.throws(() => assertPackagingRunner(target, labels), /operating system/);
  }
  const android = { type: "installer", platform: "android", arch: "arm64", format: "apk" };
  for (const label of ["windows-latest", "ubuntu-24.04", "macos-15"]) {
    assert.doesNotThrow(() => assertPackagingRunner(android, [label]));
  }
});

test("release matrix rejects a mismatched resolved packaging runner", async () => {
  const policy = parseRunnerPolicy(JSON.parse(await readFile("policies/runner.json", "utf8")));
  const packaging = { type: "installer", platform: "macos", arch: "arm64", format: "dmg" };
  const parsed = parseReleaseBuildManifest({
    ...manifest,
    builds: [
      {
        ...manifest.builds[0],
        assets: ["example.dmg"],
        attest_asset: "example.dmg",
        packaging,
      },
    ],
  });
  assert.throws(() => resolveReleaseBuildMatrix(parsed, policy), /operating system/);
});
