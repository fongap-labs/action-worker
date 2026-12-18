import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BUILD_RECIPE,
  canonicalFingerprintText,
  computeFingerprint,
  parseToolchain,
  readCentralInputs,
} from "../scripts/engine-fingerprint.ts";
import {
  binaryDigest,
  engineAssetName,
  parseEngineManifest,
  releaseTag,
  renderEngineManifest,
  verifyEngineManifest,
} from "../scripts/engine-manifest.ts";
import { buildEngineManifest } from "../scripts/write-engine-manifest.ts";

const tree = "a".repeat(40);
const toolchain = { channel: "1.100.1", components: ["clippy", "rustfmt"], profile: "minimal" };

test("the pinned toolchain file is parsed strictly", () => {
  assert.deepEqual(
    parseToolchain('[toolchain]\nchannel = "1.100.1"\ncomponents = ["rustfmt", "clippy"]\nprofile = "minimal"\n'),
    toolchain
  );
  assert.deepEqual(parseToolchain('[toolchain]\nchannel = "1.100.1"\n').components, []);
  assert.throws(() => parseToolchain("[toolchain]\nchannel = \"stable\"\n"), /toolchain pin/);
  assert.throws(() => parseToolchain("[toolchain]\nchannel = \"main\"\n"), /toolchain pin/);
  assert.throws(() => parseToolchain(""), /toolchain pin/);
  assert.throws(
    () => parseToolchain('[toolchain]\nchannel = "1.100.1"\ncomponents = ["rustfmt", "rustfmt"]\n'),
    /toolchain pin/
  );
});

test("the fingerprint is canonical, ordered and input-sensitive", () => {
  const text = canonicalFingerprintText({ rustTree: tree, toolchain });
  assert.ok(text.startsWith("aw-engine-fingerprint/v1\n"));
  assert.ok(text.indexOf("rust_tree=") < text.indexOf("toolchain_channel="));
  assert.ok(text.indexOf("toolchain_channel=") < text.indexOf("build_recipe="));
  assert.ok(text.includes(`build_recipe=${BUILD_RECIPE}`));
  const digest = computeFingerprint({ rustTree: tree, toolchain });
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, computeFingerprint({ rustTree: tree, toolchain }));
  assert.notEqual(
    digest,
    computeFingerprint({ rustTree: "b".repeat(40), toolchain })
  );
  assert.notEqual(
    digest,
    computeFingerprint({ rustTree: tree, toolchain: { ...toolchain, channel: "1.100.2" } })
  );
  assert.notEqual(
    digest,
    computeFingerprint({ rustTree: tree, toolchain, buildRecipe: "cargo build --release" })
  );
  assert.notEqual(
    digest,
    computeFingerprint({ rustTree: tree, toolchain: { ...toolchain, components: ["clippy"] } })
  );
  assert.throws(() => canonicalFingerprintText({ rustTree: "main", toolchain }), /source tree/);
});

test("the fingerprint of the checked-out central commit is repository-derived", () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const inputs = readCentralInputs(process.cwd(), head);
  const expectedTree = execFileSync("git", ["rev-parse", `${head}:rust-engine`], {
    encoding: "utf8",
  }).trim();
  assert.equal(inputs.rustTree, expectedTree);
  assert.match(inputs.toolchain.channel, /^\d+\.\d+\.\d+$/);
  assert.throws(() => readCentralInputs(process.cwd(), "main"), /Central commit SHA/);
});

test("engine manifests are strict and bind every identity field", () => {
  const binary = engineAssetName("aw-engine", "x86_64-unknown-linux-gnu");
  const manifest = {
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    fingerprint: "b".repeat(64),
    source_repository: "fongap-labs/action-worker",
    source_tree: tree,
    build_workflow: "engine-distribution.yml",
    build_commit: "c".repeat(40),
    toolchain: "1.100.1",
    target: "x86_64-unknown-linux-gnu",
    binary,
    sha256: "d".repeat(64),
    bytes: 42,
    contract_schema_version: 2,
  };
  const parsed = parseEngineManifest(manifest);
  assert.equal(parseEngineManifest(JSON.parse(renderEngineManifest(parsed))).sha256, manifest.sha256);
  assert.throws(() => parseEngineManifest({ ...manifest, extra: true }), /manifest is invalid/);
  assert.throws(() => parseEngineManifest({ ...manifest, fingerprint: "latest" }), /manifest is invalid/);
  assert.throws(() => parseEngineManifest({ ...manifest, bytes: 0 }), /manifest is invalid/);
  assert.throws(() => parseEngineManifest({ ...manifest, binary: "aw-engine" }), /manifest is invalid/);
  assert.throws(
    () =>
      parseEngineManifest({
        ...manifest,
        binary: engineAssetName("aw-engine", "x86_64-pc-windows-msvc"),
      }),
    /manifest is invalid/
  );
  assert.throws(() => parseEngineManifest([]), /manifest is invalid/);
  assert.equal(engineAssetName("aw-engine", "x86_64-pc-windows-msvc"), "aw-engine-x86_64-pc-windows-msvc.exe");
  assert.equal(engineAssetName("aw-engine", "x86_64-unknown-linux-gnu"), "aw-engine-x86_64-unknown-linux-gnu");
  assert.equal(releaseTag("b".repeat(64)), `engine-${"b".repeat(64)}`);
  assert.throws(() => releaseTag("latest"), /fingerprint/);
  assert.equal(binaryDigest(Buffer.from("x")), binaryDigest(Buffer.from("x")));
  assert.notEqual(binaryDigest(Buffer.from("x")), binaryDigest(Buffer.from("y")));
});

test("the manifest writer records the release asset name for each target", () => {
  const dir = mkdtempSync(join(tmpdir(), "aw-engine-manifest-"));
  try {
    const binaryPath = join(dir, "aw-engine");
    writeFileSync(binaryPath, "engine-bytes");
    const base = {
      binary: binaryPath,
      fingerprint: "b".repeat(64),
      sourceTree: tree,
      buildCommit: "c".repeat(40),
      sourceRepository: "fongap-labs/action-worker",
      buildWorkflow: "engine-distribution.yml",
      contractSchemaVersion: 2,
      rustRoot: join(process.cwd(), "rust-engine"),
    };
    const linux = buildEngineManifest({ ...base, target: "x86_64-unknown-linux-gnu" });
    assert.equal(linux.name, "aw-engine");
    assert.equal(linux.binary, "aw-engine-x86_64-unknown-linux-gnu");
    assert.equal(linux.target, "x86_64-unknown-linux-gnu");
    assert.equal(linux.bytes, Buffer.byteLength("engine-bytes"));
    assert.equal(linux.sha256, binaryDigest(Buffer.from("engine-bytes")));
    const windows = buildEngineManifest({ ...base, target: "x86_64-pc-windows-msvc" });
    assert.equal(windows.binary, "aw-engine-x86_64-pc-windows-msvc.exe");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a download is accepted only for the exact resolved inputs", () => {
  const binary = engineAssetName("aw-engine", "x86_64-unknown-linux-gnu");
  const manifest = parseEngineManifest({
    schema_version: 1,
    name: "aw-engine",
    version: "0.1.0",
    fingerprint: "b".repeat(64),
    source_repository: "fongap-labs/action-worker",
    source_tree: tree,
    build_workflow: "engine-distribution.yml",
    build_commit: "c".repeat(40),
    toolchain: "1.100.1",
    target: "x86_64-unknown-linux-gnu",
    binary,
    sha256: "d".repeat(64),
    bytes: 42,
    contract_schema_version: 2,
  });
  const expected = {
    fingerprint: "b".repeat(64),
    sourceRepository: "fongap-labs/action-worker",
    sourceTree: tree,
    target: "x86_64-unknown-linux-gnu",
    binary,
    version: "0.1.0",
  };
  assert.doesNotThrow(() => verifyEngineManifest(manifest, expected));
  assert.throws(
    () => verifyEngineManifest(manifest, { ...expected, fingerprint: "e".repeat(64) }),
    /does not match/
  );
  assert.throws(
    () => verifyEngineManifest(manifest, { ...expected, sourceTree: "e".repeat(40) }),
    /does not match/
  );
  assert.throws(
    () => verifyEngineManifest(manifest, { ...expected, version: "0.2.0" }),
    /does not match/
  );
  assert.throws(
    () => verifyEngineManifest(manifest, { ...expected, target: "aarch64-apple-darwin" }),
    /does not match/
  );
});
