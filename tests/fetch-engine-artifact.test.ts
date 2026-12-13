import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { selectArtifact, verifyDigest } from "../scripts/fetch-engine-artifact.ts";

const artifacts = [
  { id: 1, name: "rust-engine-x86_64-unknown-linux-gnu", archive_download_url: "a" },
  { id: 2, name: "rust-engine-x86_64-pc-windows-msvc", archive_download_url: "b" },
];

test("artifact selection requires exactly one trusted name", () => {
  assert.equal(selectArtifact(artifacts, "x86_64-unknown-linux-gnu").id, 1);
  assert.throws(() => selectArtifact(artifacts, "aarch64-apple-darwin"), /missing or ambiguous/);
  assert.throws(
    () => selectArtifact([...artifacts, artifacts[0]!], "x86_64-unknown-linux-gnu"),
    /missing or ambiguous/
  );
});

test("digest verification rejects tampered binaries and malformed manifests", () => {
  const bytes = new TextEncoder().encode("binary");
  const manifest = {
    name: "aw-engine",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
  assert.doesNotThrow(() => verifyDigest(bytes, manifest));
  assert.throws(() => verifyDigest(new TextEncoder().encode("binarY"), manifest), /does not match/);
  assert.throws(() => verifyDigest(bytes, { ...manifest, name: "other" }), /invalid/);
  assert.throws(() => verifyDigest(bytes, { ...manifest, bytes: 999 }), /invalid/);
});
