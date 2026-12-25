/** Fast source-level checks for Delta's Windows portable release contract. */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const releaseVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/;
const commitPattern = /^[a-f0-9]{40}$/;
const importHistoryBaselineRole = "immutable-import-history-baseline";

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

/** @param {string} filePath @param {string} code @returns {Record<string, unknown>} */
function readJsonFile(filePath, code) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    fail(code);
  }
  if (!isRecord(parsed)) fail(code);
  return parsed;
}

/** @param {string} root @param {string} relativePath @param {string} code @returns {Record<string, unknown>} */
function readJson(root, relativePath, code) {
  return readJsonFile(join(root, relativePath), code);
}

/**
 * @param {string} policyPath
 * @returns {{ releaseVersion: string, importHistoryBaseline: string }}
 */
export function readPortablePolicy(policyPath) {
  const policy = readJsonFile(resolve(policyPath), "DELTA_PORTABLE_PREFLIGHT_POLICY_INVALID");
  if (
    Object.keys(policy).sort().join(",") !==
      "harness_source,harness_source_role,release_version,schema_version" ||
    policy.schema_version !== 1 ||
    typeof policy.release_version !== "string" ||
    !releaseVersionPattern.test(policy.release_version) ||
    typeof policy.harness_source !== "string" ||
    !commitPattern.test(policy.harness_source) ||
    policy.harness_source_role !== importHistoryBaselineRole
  ) {
    fail("DELTA_PORTABLE_PREFLIGHT_POLICY_INVALID");
  }
  return { releaseVersion: policy.release_version, importHistoryBaseline: policy.harness_source };
}

/**
 * @param {string} targetRoot
 * @param {{ releaseVersion: string, importHistoryBaseline: string }} policy
 * @returns {{ releaseVersion: string, importHistoryBaseline: string, runtimeCommit: string }}
 */
export function validatePortableSource(targetRoot, policy) {
  const root = resolve(targetRoot);
  if (
    !isRecord(policy) ||
    typeof policy.releaseVersion !== "string" ||
    !releaseVersionPattern.test(policy.releaseVersion) ||
    typeof policy.importHistoryBaseline !== "string" ||
    !commitPattern.test(policy.importHistoryBaseline)
  ) {
    fail("DELTA_PORTABLE_PREFLIGHT_POLICY_INVALID");
  }
  const expectedImportHistoryBaseline = policy.importHistoryBaseline;
  const expectedReleaseVersion = policy.releaseVersion;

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
  if (!isRecord(upstream) || upstream.commit !== expectedImportHistoryBaseline) {
    fail("DELTA_PORTABLE_PREFLIGHT_UPSTREAM_PIN_MISMATCH");
  }

  const engineLock = readJson(root, "engine/lock.json", "DELTA_PORTABLE_PREFLIGHT_ENGINE_LOCK_INVALID");
  const engine = engineLock.engine;
  if (!isRecord(engine) || typeof engine.commit !== "string" || !commitPattern.test(engine.commit)) {
    fail("DELTA_PORTABLE_PREFLIGHT_ENGINE_LOCK_INVALID");
  }
  const runtimeCommit = engine.commit;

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
    "sourceCommit,",
    "sourceDirty:",
    "platform: 'win32-x64'",
  ];
  if (!requiredMetadata.every((field) => metadata.includes(field))) {
    fail("DELTA_PORTABLE_PREFLIGHT_VERSION_FIELDS_MISMATCH");
  }
  if (/\bharnessSource\s*[:,]/.test(metadata)) {
    fail("DELTA_PORTABLE_PREFLIGHT_LEGACY_VERSION_FIELD");
  }

  const verifier = readText(
    root,
    "apps/desktop/scripts/verify-delta-release.mjs",
    "DELTA_PORTABLE_PREFLIGHT_VERIFIER_MISSING",
  );
  const requiredVerifierChecks = [
    "process.env.RELEASE_EXTRACTED_DIR",
    "metadata.product !== 'Delta'",
    "metadata.version !== values.version",
    "metadata.platform !== 'win32-x64'",
    "metadata.sourceCommit",
    "typeof metadata.sourceDirty !== 'boolean'",
  ];
  if (!requiredVerifierChecks.every((field) => verifier.includes(field))) {
    fail("DELTA_PORTABLE_PREFLIGHT_VERIFIER_CONTRACT_MISMATCH");
  }
  if (/\btar\.exe\b|\b7z\.exe\b|['"]-xf['"]|['"]-tf['"]/.test(verifier)) {
    fail("DELTA_PORTABLE_PREFLIGHT_DUPLICATE_EXTRACTION");
  }

  return { releaseVersion, importHistoryBaseline: expectedImportHistoryBaseline, runtimeCommit };
}

if (import.meta.main) {
  const [, , targetRoot, policyPath] = process.argv;
  try {
    if (!targetRoot || !policyPath) {
      fail("DELTA_PORTABLE_PREFLIGHT_ARGUMENTS_INVALID");
    }
    validatePortableSource(targetRoot, readPortablePolicy(policyPath));
    console.log("Delta portable source preflight passed.");
  } catch (error) {
    const message = error instanceof Error && /^DELTA_[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : "DELTA_PORTABLE_PREFLIGHT_FAILED";
    console.error(message);
    process.exitCode = 1;
  }
}
