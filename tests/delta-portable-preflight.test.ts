import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { validatePortableSource } from "../scripts/delta-portable-preflight.mjs";

const harnessSource = "4b399c39a6d1479cd84ca591b4d7c88e24d38a96";

function fixture({ includeHarnessSource = true, upstreamCommit = harnessSource } = {}) {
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
  assert.deepEqual(validatePortableSource(root, harnessSource, "0.0.0-beta.1"), {
    releaseVersion: "0.0.0-beta.1",
    harnessSource,
  });
});

test("Delta portable source preflight catches a missing harness source before build", (t) => {
  const root = fixture({ includeHarnessSource: false });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => validatePortableSource(root, harnessSource, "0.0.0-beta.1"), {
    message: "DELTA_PORTABLE_PREFLIGHT_VERSION_FIELDS_MISMATCH",
  });
});

test("Delta portable source preflight rejects an upstream pin mismatch", (t) => {
  const root = fixture({ upstreamCommit: "0000000000000000000000000000000000000000" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => validatePortableSource(root, harnessSource, "0.0.0-beta.1"), {
    message: "DELTA_PORTABLE_PREFLIGHT_UPSTREAM_PIN_MISMATCH",
  });
});
