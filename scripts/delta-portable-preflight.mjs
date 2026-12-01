/** Fast source-level checks for Delta's Windows portable release contract. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const releaseVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/;
const commitPattern = /^[a-f0-9]{40}$/;

/** @param {string} code @returns {never} */
function fail(code) {
  throw new Error(code);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {string} root @param {string} relativePath @param {string} code @returns {string} */
function readText(root, relativePath, code) {
  try {
    return readFileSync(join(root, relativePath), "utf8");
  } catch {
    fail(code);
  }
}

/** @param {string} root @param {string} relativePath @param {string} code @returns {Record<string, unknown>} */
function readJson(root, relativePath, code) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readText(root, relativePath, code));
  } catch {
    fail(code);
  }
  if (!isRecord(parsed)) fail(code);
  return parsed;
}

/**
 * @param {string} targetRoot
 * @param {string} expectedHarnessSource
 * @param {string} expectedReleaseVersion
 * @returns {{ releaseVersion: string, harnessSource: string }}
 */
export function validatePortableSource(targetRoot, expectedHarnessSource, expectedReleaseVersion) {
  const root = resolve(targetRoot);
  if (!commitPattern.test(expectedHarnessSource ?? "")) {
    fail("DELTA_PORTABLE_PREFLIGHT_INVALID_POLICY_PIN");
  }

  const product = readJson(root, "apps/desktop/package.json", "DELTA_PORTABLE_PREFLIGHT_PACKAGE_JSON_INVALID");
  const releaseVersion = product.deltaReleaseVersion;
  if (typeof releaseVersion !== "string" ||
      !releaseVersionPattern.test(releaseVersion) ||
      releaseVersion !== expectedReleaseVersion ||
      !releaseVersionPattern.test(expectedReleaseVersion ?? "")) {
    fail("DELTA_PORTABLE_PREFLIGHT_RELEASE_VERSION_INVALID");
  }

  const lock = readJson(root, "upstream.lock.json", "DELTA_PORTABLE_PREFLIGHT_UPSTREAM_LOCK_INVALID");
  const upstream = lock.upstream;
  if (!isRecord(upstream) || upstream.commit !== expectedHarnessSource) {
    fail("DELTA_PORTABLE_PREFLIGHT_UPSTREAM_PIN_MISMATCH");
  }

  const packer = readText(
    root,
    "apps/desktop/scripts/package-delta-portable.mjs",
    "DELTA_PORTABLE_PREFLIGHT_PACKAGER_MISSING",
  );
  const metadataStart = packer.indexOf("writeFileSync(join(otherOutput, 'VERSION.json')");
  if (metadataStart < 0) fail("DELTA_PORTABLE_PREFLIGHT_VERSION_WRITER_MISSING");
  const metadataEnd = packer.indexOf("writeFileSync(join(otherOutput, 'README.md')", metadataStart);
  if (metadataEnd <= metadataStart) fail("DELTA_PORTABLE_PREFLIGHT_VERSION_WRITER_MISSING");

  const metadata = packer.slice(metadataStart, metadataEnd);
  const requiredMetadata = [
    "product: 'Delta'",
    "version: releaseVersion",
    "harnessSource: harnessSourceCommit",
    "sourceCommit,",
    "sourceDirty:",
    "platform: 'win32-x64'",
  ];
  if (!requiredMetadata.every((field) => metadata.includes(field))) {
    fail("DELTA_PORTABLE_PREFLIGHT_VERSION_FIELDS_MISMATCH");
  }
  if (!packer.includes(
    "const harnessSourceCommit = JSON.parse(readFileSync(join(repositoryRoot, 'upstream.lock.json'), 'utf8')).upstream.commit",
  )) {
    fail("DELTA_PORTABLE_PREFLIGHT_HARNESS_SOURCE_BINDING_MISSING");
  }

  const verifier = readText(
    root,
    "apps/desktop/scripts/verify-delta-release.mjs",
    "DELTA_PORTABLE_PREFLIGHT_VERIFIER_MISSING",
  );
  const requiredVerifierChecks = [
    "metadata.product !== 'Delta'",
    "metadata.version !== values.version",
    "metadata.platform !== 'win32-x64'",
    "metadata.sourceCommit",
    "typeof metadata.sourceDirty !== 'boolean'",
  ];
  if (!requiredVerifierChecks.every((field) => verifier.includes(field))) {
    fail("DELTA_PORTABLE_PREFLIGHT_VERIFIER_CONTRACT_MISMATCH");
  }

  return { releaseVersion, harnessSource: expectedHarnessSource };
}

if (import.meta.main) {
  const [, , targetRoot, expectedHarnessSource, expectedReleaseVersion] = process.argv;
  try {
    if (!targetRoot || !expectedHarnessSource || !expectedReleaseVersion) {
      fail("DELTA_PORTABLE_PREFLIGHT_ARGUMENTS_INVALID");
    }
    validatePortableSource(targetRoot, expectedHarnessSource, expectedReleaseVersion);
    console.log("Delta portable source preflight passed.");
  } catch (error) {
    const message = error instanceof Error && /^DELTA_[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : "DELTA_PORTABLE_PREFLIGHT_FAILED";
    console.error(message);
    process.exitCode = 1;
  }
}
