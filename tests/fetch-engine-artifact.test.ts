import assert from "node:assert/strict";
import test from "node:test";
import {
  attestationVerifyArgs,
  classifyHttpStatus,
  engineTarget,
  localBuildPlan,
  parseFetchArgs,
  releaseDownloadBase,
  runWithRetries,
} from "../scripts/fetch-engine-artifact.ts";

const repository = "fongap-labs/action-worker";
const sha = "a".repeat(40);

test("fetch arguments require an exact source identity", () => {
  const parsed = parseFetchArgs([
    "x86_64-unknown-linux-gnu",
    "/tmp/out",
    "--source-repository",
    repository,
    "--source-sha",
    sha,
    "--root",
    "/repo",
    "--cached-dir",
    "/cache",
  ]);
  assert.equal(parsed.target, "x86_64-unknown-linux-gnu");
  assert.equal(parsed.sourceRepository, repository);
  assert.equal(parsed.sourceSha, sha);
  assert.equal(parsed.root, "/repo");
  assert.equal(parsed.cachedDir, "/cache");
  assert.throws(() => parseFetchArgs(["linux", "/tmp/out"]), /Usage/);
  assert.throws(
    () =>
      parseFetchArgs([
        "linux",
        "/tmp/out",
        "--source-repository",
        repository,
        "--source-sha",
        "main",
      ]),
    /Usage/
  );
  assert.throws(
    () =>
      parseFetchArgs([
        "linux",
        "/tmp/out",
        "--source-repository",
        "not-a-repository",
        "--source-sha",
        sha,
      ]),
    /Usage/
  );
});

test("runner targets are explicit and unsupported platforms fail closed", () => {
  assert.equal(engineTarget("win32", "x64"), "x86_64-pc-windows-msvc");
  assert.equal(engineTarget("linux", "x64"), "x86_64-unknown-linux-gnu");
  assert.equal(engineTarget("darwin", "arm64"), "aarch64-apple-darwin");
  assert.throws(() => engineTarget("freebsd", "x64"), /Unsupported runner platform/);
});

test("only a confirmed 404 counts as a missing release asset", () => {
  assert.equal(classifyHttpStatus(200), "ok");
  assert.equal(classifyHttpStatus(404), "missing");
  assert.equal(classifyHttpStatus(0), "transient");
  assert.equal(classifyHttpStatus(429), "transient");
  assert.equal(classifyHttpStatus(503), "transient");
  assert.equal(classifyHttpStatus(401), "fatal");
  assert.equal(classifyHttpStatus(403), "fatal");
  assert.equal(classifyHttpStatus(302), "fatal");
});

test("release assets are addressed by fingerprint, never by a mutable latest", () => {
  const fingerprint = "b".repeat(64);
  assert.equal(
    releaseDownloadBase(repository, fingerprint),
    `https://github.com/${repository}/releases/download/engine-${fingerprint}`
  );
  assert.throws(() => releaseDownloadBase(repository, "latest"), /fingerprint/);
});

test("attestation verification binds the signer workflow", () => {
  assert.deepEqual(attestationVerifyArgs("/tmp/aw-engine", repository), [
    "attestation",
    "verify",
    "/tmp/aw-engine",
    "--repo",
    repository,
    "--signer-workflow",
    `${repository}/.github/workflows/engine-distribution.yml`,
  ]);
});

test("the controlled build is the same locked release build everywhere", () => {
  const plan = localBuildPlan("/repo", "x86_64-unknown-linux-gnu", "x86_64-unknown-linux-gnu");
  assert.deepEqual(plan.args, ["build", "--locked", "--release"]);
  assert.match(plan.cwd, /rust-engine$/);
  assert.match(plan.binary, /release[/\\]aw-engine$/);
  assert.doesNotMatch(plan.binary, /target[/\\]x86_64/);
  const cross = localBuildPlan("/repo", "aarch64-apple-darwin", "x86_64-apple-darwin");
  assert.deepEqual(cross.args, ["build", "--locked", "--release", "--target", "aarch64-apple-darwin"]);
  assert.match(cross.binary, /aarch64-apple-darwin[/\\]release[/\\]aw-engine$/);
  const windows = localBuildPlan("/repo", "x86_64-pc-windows-msvc", "x86_64-pc-windows-msvc");
  assert.match(windows.binary, /aw-engine\.exe$/);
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
