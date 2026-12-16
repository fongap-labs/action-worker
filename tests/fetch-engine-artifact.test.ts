import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  parseDistributionPolicy,
  runWithRetries,
  selectArtifact,
  selectEngineBinary,
  verifyArtifactSource,
  verifyDigest,
} from "../scripts/fetch-engine-artifact.ts";

const policyText = JSON.stringify({
  schema_version: 1,
  name: "aw-engine",
  version: "0.1.0",
  distribution_run_id: 49105426258,
  source_repository: "fongap-labs/action-worker",
  source_workflow: "packaging-native-integration.yml",
  source_sha: "a".repeat(40),
  contract_schema_version: 1,
  contract_sha256: "b".repeat(64),
  artifact_prefix: "rust-engine-",
});

const artifacts = [
  { id: 1, name: "rust-engine-x86_64-unknown-linux-gnu", archive_download_url: "a" },
  { id: 2, name: "rust-engine-x86_64-pc-windows-msvc", archive_download_url: "b" },
];

test("distribution policy pins version and trusted source", () => {
  const policy = parseDistributionPolicy(JSON.parse(policyText));
  assert.equal(policy.version, "0.1.0");
  assert.equal(policy.distribution_run_id, 49105426258);
  assert.equal(policy.source_repository, "fongap-labs/action-worker");
  assert.throws(
    () => parseDistributionPolicy({ ...JSON.parse(policyText), version: "latest" }),
    /invalid/
  );
  assert.throws(
    () => parseDistributionPolicy({ ...JSON.parse(policyText), source_repository: "other/repo" }),
    /invalid/
  );
  assert.throws(
    () => parseDistributionPolicy({ ...JSON.parse(policyText), source_sha: "main" }),
    /invalid/
  );
  const { source_sha: _sourceSha, ...withoutSource } = JSON.parse(policyText);
  assert.throws(() => parseDistributionPolicy(withoutSource), /invalid/);
  assert.throws(
    () => parseDistributionPolicy({ ...JSON.parse(policyText), contract_sha256: "main" }),
    /invalid/
  );
  assert.throws(
    () => parseDistributionPolicy({ ...JSON.parse(policyText), contract_schema_version: 0 }),
    /invalid/
  );
});

test("pinned version matches the Rust package manifest", () => {
  const policy = parseDistributionPolicy(JSON.parse(policyText));
  const cargo = readFileSync(new URL("../rust-engine/Cargo.toml", import.meta.url), "utf8");
  assert.equal(policy.version, /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1]);
});

test("artifact selection requires exactly one trusted name", () => {
  const policy = parseDistributionPolicy(JSON.parse(policyText));
  assert.equal(selectArtifact(artifacts, "x86_64-unknown-linux-gnu", policy.artifact_prefix).id, 1);
  assert.throws(
    () => selectArtifact(artifacts, "aarch64-apple-darwin", policy.artifact_prefix),
    /missing or ambiguous/
  );
  assert.throws(
    () =>
      selectArtifact(
        [...artifacts, artifacts[0]!],
        "x86_64-unknown-linux-gnu",
        policy.artifact_prefix
      ),
    /missing or ambiguous/
  );
});

test("artifact source must match the pinned run and source SHA", () => {
  const policy = parseDistributionPolicy(JSON.parse(policyText));
  const artifact = {
    ...artifacts[0]!,
    workflow_run: { id: policy.distribution_run_id, head_sha: policy.source_sha },
  };
  assert.doesNotThrow(() => verifyArtifactSource(artifact, policy.distribution_run_id, policy));
  assert.throws(
    () =>
      verifyArtifactSource(
        { ...artifact, workflow_run: { ...artifact.workflow_run, id: 1 } },
        policy.distribution_run_id,
        policy
      ),
    /pinned source run/
  );
  assert.throws(
    () =>
      verifyArtifactSource(
        { ...artifact, workflow_run: { ...artifact.workflow_run, head_sha: "b".repeat(40) } },
        policy.distribution_run_id,
        policy
      ),
    /pinned source run/
  );
  const { workflow_run: _run, ...withoutRun } = artifact;
  assert.throws(
    () => verifyArtifactSource(withoutRun, policy.distribution_run_id, policy),
    /pinned source run/
  );
});

test("engine binary selection accepts the Windows executable suffix", () => {
  assert.equal(selectEngineBinary(["manifest.json", "aw-engine"], "aw-engine"), "aw-engine");
  assert.equal(
    selectEngineBinary(["manifest.json", "aw-engine.exe"], "aw-engine"),
    "aw-engine.exe"
  );
  assert.equal(selectEngineBinary(["manifest.json"], "aw-engine"), undefined);
});

test("digest verification rejects tampered binaries, wrong versions and malformed manifests", () => {
  const policy = parseDistributionPolicy(JSON.parse(policyText));
  const bytes = new TextEncoder().encode("binary");
  const manifest = {
    name: "aw-engine",
    version: "0.1.0",
    target: "x86_64-unknown-linux-gnu",
    binary: "aw-engine",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
  const expected = { target: manifest.target, binary: manifest.binary };
  assert.doesNotThrow(() => verifyDigest(bytes, manifest, policy, expected));
  assert.throws(
    () => verifyDigest(new TextEncoder().encode("binarY"), manifest, policy, expected),
    /does not match/
  );
  assert.throws(() => verifyDigest(bytes, { ...manifest, version: "0.2.0" }, policy), /invalid/);
  assert.throws(() => verifyDigest(bytes, { ...manifest, name: "other" }, policy), /invalid/);
  assert.throws(() => verifyDigest(bytes, { ...manifest, bytes: 999 }, policy), /invalid/);
  assert.throws(
    () => verifyDigest(bytes, manifest, policy, { target: "aarch64-apple-darwin", binary: "aw-engine" }),
    /invalid/
  );
  assert.throws(
    () => verifyDigest(bytes, manifest, policy, { target: manifest.target, binary: "aw-engine.exe" }),
    /invalid/
  );
});

test("transient engine distribution operations retry with bounded backoff", () => {
  let calls = 0;
  const sleeps: number[] = [];
  const retries: number[] = [];
  const result = runWithRetries(
    () => {
      calls += 1;
      if (calls < 3) throw new Error("transient");
      return "downloaded";
    },
    {
      sleep: (milliseconds) => sleeps.push(milliseconds),
      onRetry: (attempt) => retries.push(attempt),
    }
  );
  assert.equal(result, "downloaded");
  assert.equal(calls, 3);
  assert.deepEqual(retries, [1, 2]);
  assert.deepEqual(sleeps, [1000, 3000]);
});

test("engine distribution retries stop after the bounded attempt count", () => {
  let calls = 0;
  const sleeps: number[] = [];
  assert.throws(
    () =>
      runWithRetries(
        () => {
          calls += 1;
          throw new Error("still unavailable");
        },
        { sleep: (milliseconds) => sleeps.push(milliseconds) }
      ),
    /still unavailable/
  );
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 3000]);
});
