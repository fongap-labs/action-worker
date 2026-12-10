import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { parseReleaseBuildManifest } from "../scripts/validate-release-build-request.ts";
import {
  hasVerifiedAsset,
  requiredAttestations,
  requiredPackagingVerifications,
  verifyArguments,
} from "../scripts/verify-release-attestations.ts";

const sample = parseReleaseBuildManifest({
  schema_version: 1,
  artifact_name: "example-release",
  target_repository: "fongap-labs/example",
  release_key: "example",
  release_name: "Example",
  release_notes: "",
  license_expression: "Apache-2.0",
  node_version_file: "",
  python_version_file: "",
  sbom_asset: "",
  builds: [
    {
      id: "portable",
      runner_profile: "linux-standard",
      target: "portable",
      script: "scripts/build.mjs",
      assets: ["app.zip", "app.tgz"],
      attest_asset: "app.zip",
    },
  ],
});

test("formal releases require attestation for every asset; legacy betas may opt out", () => {
  assert.deepEqual(
    requiredAttestations(sample, "1.2.3").map((x) => x.asset),
    ["app.zip", "app.tgz"]
  );
  const unprotected = {
    ...sample,
    builds: sample.builds.map((build) => ({ ...build, attest_asset: "" })),
  };
  assert.throws(() => requiredAttestations(unprotected, "1.2.3"), /does not declare attestation/);
  assert.deepEqual(requiredAttestations(unprotected, "1.2.3-beta.1"), []);
});

test("each typed packaging build requires a separately attested native verification record", () => {
  const packaged = parseReleaseBuildManifest({
    ...sample,
    builds: [
      {
        ...sample.builds[0],
        assets: ["Example-win-x64.zip"],
        attest_asset: "Example-win-x64.zip",
        packaging: {
          type: "portable",
          platform: "windows",
          arch: "x64",
          format: "zip",
          product: "Example",
        },
      },
    ],
  });
  assert.deepEqual(requiredPackagingVerifications(packaged), [
    { record: "portable.json", build: "portable" },
  ]);
  assert.deepEqual(requiredPackagingVerifications(sample), []);
});

test("verification binds identity to central workflow and source digest", () => {
  const sha = "a".repeat(40);
  assert.deepEqual(verifyArguments("/tmp/app.zip", "fongap-labs/action-worker", sha), [
    "attestation",
    "verify",
    "/tmp/app.zip",
    "--repo",
    "fongap-labs/action-worker",
    "--signer-workflow",
    "fongap-labs/action-worker/.github/workflows/release-app.yml",
    "--source-digest",
    sha,
    "--format",
    "json",
  ]);
  assert.throws(() => verifyArguments("app", "bad/../repo", sha));
});

test("verified evidence must name the exact file and expected SHA256", () => {
  const digest = "b".repeat(64);
  const bundle = [
    {
      verificationResult: {
        statement: { subject: [{ name: "app.zip", digest: { sha256: digest } }] },
      },
    },
  ];
  assert.equal(hasVerifiedAsset(bundle, "app.zip", digest), true);
  assert.equal(hasVerifiedAsset(bundle, "app.tgz", digest), false);
  assert.equal(hasVerifiedAsset(bundle, "app.zip", "c".repeat(64)), false);
  assert.equal(hasVerifiedAsset({ verificationResult: bundle }, "app.zip", digest), false);
});

test("trusted package job must verify provenance after build/attest but before upload", async () => {
  const workflow = parse(await readFile(".github/workflows/release-app.yml", "utf8")) as {
    jobs: Record<
      string,
      {
        needs?: string[];
        if?: string;
        permissions?: Record<string, string>;
        steps?: { name?: string; run?: string }[];
      }
    >;
  };
  const pkg = workflow.jobs.package;
  assert.ok(pkg);
  assert.deepEqual(pkg.needs, ["prepare", "build", "verify", "attest"]);
  assert.equal(pkg.permissions?.attestations, "read");
  assert.notEqual(pkg.permissions?.["id-token"], "write");
  const steps = pkg.steps ?? [];
  const verifyIndex = steps.findIndex(
    (x) => x.name === "Verify build provenance and signer before packaging"
  );
  const packageIndex = steps.findIndex((x) => x.name === "Build manifest and provenance");
  assert.ok(verifyIndex >= 0 && packageIndex > verifyIndex);
  assert.match(steps[verifyIndex]?.run ?? "", /verify-release-attestations.ts/);
  assert.match(steps[verifyIndex]?.run ?? "", /release-verification/);
  const verify = workflow.jobs.verify;
  assert.ok(verify);
  assert.equal(verify.if, undefined);
  assert.ok(
    verify.steps?.some((step) => step.name === "Verify native package and bind its digest")
  );
});
