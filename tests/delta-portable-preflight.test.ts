import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readPortablePolicy,
  validatePortableSource,
} from "../scripts/delta-portable-preflight.mjs";

const policy = {
  releaseVersion: "0.0.0-beta.1",
  harnessSource: "4b399c39a6d1479cd84ca591b4d7c88e24d38a96",
};
const harnessSource = policy.harnessSource;

function fixture({ includeHarnessSource = false, upstreamCommit = harnessSource } = {}) {
  const root = mkdtempSync(join(tmpdir(), "delta-portable-preflight-"));
  mkdirSync(join(root, "apps/desktop/scripts"), { recursive: true });
  writeFileSync(
    join(root, "apps/desktop/package.json"),
    JSON.stringify({
      deltaReleaseVersion: "0.0.0-beta.1",
    })
  );
  writeFileSync(
    join(root, "upstream.lock.json"),
    JSON.stringify({
      upstream: { commit: upstreamCommit },
    })
  );
  const harnessField = includeHarnessSource ? "  harnessSource: harnessSourceCommit,\n" : "";
  const harnessBinding = [
    "const harnessSourceCommit = JSON.parse(readFileSync(join(repositoryRoot,",
    " 'upstream.lock.json'), 'utf8')).upstream.commit",
  ].join("");
  writeFileSync(
    join(root, "apps/desktop/scripts/package-delta-portable.mjs"),
    [
      harnessBinding,
      "writeFileSync(join(otherOutput, 'VERSION.json'), `${JSON.stringify({",
      "  product: 'Delta',",
      "  version: releaseVersion,",
      harnessField.trimEnd(),
      "  sourceCommit,",
      "  sourceDirty: Boolean(sourceStatus.stdout?.trim()),",
      "  platform: 'win32-x64',",
      "}, null, 2)}\\n`)",
      "writeFileSync(join(otherOutput, 'README.md'), 'Delta')",
    ]
      .filter(Boolean)
      .join("\n")
  );
  writeFileSync(
    join(root, "apps/desktop/scripts/verify-delta-release.mjs"),
    [
      "const directory = process.env.RELEASE_EXTRACTED_DIR",
      "if (metadata.product !== 'Delta' || metadata.version !== values.version",
      "  || metadata.platform !== 'win32-x64'",
      "  || !/^[a-f0-9]{40}$/.test(metadata.sourceCommit)",
      "  || typeof metadata.sourceDirty !== 'boolean') {",
    ].join("\n")
  );
  return root;
}

test("Delta portable source preflight accepts the current metadata contract", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(validatePortableSource(root, policy), policy);
});

test("Delta portable source preflight rejects a legacy harness source field before build", (t) => {
  const root = fixture({ includeHarnessSource: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => validatePortableSource(root, policy), {
    message: "DELTA_PORTABLE_PREFLIGHT_LEGACY_VERSION_FIELD",
  });
});

test("Delta portable source preflight rejects duplicate archive extraction in the verifier", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const verifier = join(root, "apps/desktop/scripts/verify-delta-release.mjs");
  writeFileSync(verifier, `${readFileSync(verifier, "utf8")}\nrun('tar.exe', ['-tf', archive])\n`);
  assert.throws(() => validatePortableSource(root, policy), {
    message: "DELTA_PORTABLE_PREFLIGHT_DUPLICATE_EXTRACTION",
  });
});

test("Delta portable source preflight rejects an upstream pin mismatch", (t) => {
  const root = fixture({ upstreamCommit: "0000000000000000000000000000000000000000" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => validatePortableSource(root, policy), {
    message: "DELTA_PORTABLE_PREFLIGHT_UPSTREAM_PIN_MISMATCH",
  });
});

test("Delta portable source preflight loads a strictly validated central policy", (t) => {
  const root = mkdtempSync(join(tmpdir(), "delta-portable-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "policy.json");
  writeFileSync(
    path,
    JSON.stringify({
      schema_version: 1,
      release_version: policy.releaseVersion,
      harness_source: policy.harnessSource,
    })
  );
  assert.deepEqual(readPortablePolicy(path), policy);
  writeFileSync(
    path,
    JSON.stringify({
      schema_version: 1,
      release_version: policy.releaseVersion,
      harness_source: policy.harnessSource,
      ignored_override: true,
    })
  );
  assert.throws(() => readPortablePolicy(path), {
    message: "DELTA_PORTABLE_PREFLIGHT_POLICY_INVALID",
  });
});
