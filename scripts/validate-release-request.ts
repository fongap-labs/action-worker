import {
  assertReleaseVersion,
  governedBranch,
  governedBranches,
  usesPlainStableNamespace,
} from "./branch-publication-policy.ts";
import { isJsonRecord } from "./github-api.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import { CliError, handleError, isMain, parseJson, readJson } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const requestPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const assetPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const versionPattern =
  /^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-beta\.[1-9][0-9]*)?$/;

function isExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

export function releaseChannel(version: string): "stable" | "beta" {
  return version.replace(/^v/, "").includes("-beta.") ? "beta" : "stable";
}

export function validateReleaseProvenance(request: unknown, provenance: unknown): void {
  if (
    !isJsonRecord(request) ||
    !isJsonRecord(provenance) ||
    !isExactKeys(
      provenance,
      [
        "artifact_repository",
        "artifact_run_id",
        "schema_version",
        "source_repository",
        "source_sha",
      ],
      ["source_branch"]
    ) ||
    provenance.source_branch !== request.source_branch ||
    provenance.schema_version !== "1" ||
    provenance.source_repository !== request.source_repository ||
    provenance.source_sha !== request.source_sha ||
    provenance.artifact_repository !== request.artifact_repository ||
    provenance.artifact_run_id !== request.artifact_run_id
  ) {
    throw new CliError("release provenance does not match the dispatch request.", 66);
  }
}

export function validateRelease(
  request: unknown,
  manifest: unknown | undefined,
  repositoryPolicy: unknown
): void {
  if (
    !isJsonRecord(request) ||
    !isExactKeys(
      request,
      [
        "artifact_name",
        "artifact_repository",
        "artifact_run_id",
        "request_id",
        "requested_version",
        "schema_version",
        "source_branch",
        "source_repository",
        "source_sha",
      ],
      ["global_control_receipt"]
    ) ||
    (Object.hasOwn(request, "global_control_receipt") &&
      (typeof request.global_control_receipt !== "string" ||
        !/^[A-Za-z0-9_-]{1,1024}$/.test(request.global_control_receipt))) ||
    request.schema_version !== "2" ||
    typeof request.source_branch !== "string" ||
    typeof request.requested_version !== "string" ||
    !versionPattern.test(request.requested_version) ||
    typeof request.request_id !== "string" ||
    !requestPattern.test(request.request_id) ||
    typeof request.source_repository !== "string" ||
    !repositoryPattern.test(request.source_repository) ||
    typeof request.source_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(request.source_sha) ||
    typeof request.artifact_repository !== "string" ||
    !repositoryPattern.test(request.artifact_repository) ||
    typeof request.artifact_run_id !== "number" ||
    !Number.isInteger(request.artifact_run_id) ||
    request.artifact_run_id < 1 ||
    typeof request.artifact_name !== "string" ||
    request.artifact_name.length > 128 ||
    !/^[A-Za-z0-9._-]+$/.test(request.artifact_name)
  ) {
    throw new CliError("release dispatch payload is invalid.", 64);
  }
  const artifactName = String(request.artifact_name);
  const branch = String(request.source_branch);
  const record = governedBranch(String(request.source_repository), branch);
  if (!record) {
    throw new CliError("Release source must be a governed branch.", 65);
  }
  const channel = releaseChannel(String(request.requested_version));
  if (!record.channels.includes(channel)) {
    throw new CliError("Release source branch does not support the requested channel.", 65);
  }
  const plainArtifact = channel === "stable" && usesPlainStableNamespace(record);
  if (
    plainArtifact
      ? governedBranches().some((item) =>
          item.channels.some((itemChannel) =>
            artifactName.startsWith(`${item.lineId}-${itemChannel}-`)
          )
        )
      : !artifactName.startsWith(`${record.lineId}-${channel}-`)
  ) {
    throw new CliError("Release artifact namespace does not match the source branch.", 65);
  }
  validateRepositoryCapability(request.source_repository, repositoryPolicy, "release-source");
  if (manifest === undefined) {
    return;
  }
  const requiredKeys = ["schema_version", "target_repository", "release_key", "version", "assets"];
  const optionalKeys = [
    "release_name",
    "release_notes",
    "changelog_entries",
    "prerelease",
    "license",
  ];
  if (
    !isJsonRecord(manifest) ||
    !isExactKeys(manifest, requiredKeys, optionalKeys) ||
    manifest.schema_version !== "1" ||
    typeof manifest.target_repository !== "string" ||
    !repositoryPattern.test(manifest.target_repository) ||
    typeof manifest.release_key !== "string" ||
    manifest.release_key.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.release_key) ||
    typeof manifest.version !== "string" ||
    !versionPattern.test(manifest.version) ||
    (manifest.release_name !== undefined &&
      (typeof manifest.release_name !== "string" || manifest.release_name.length > 160)) ||
    (manifest.release_notes !== undefined &&
      (typeof manifest.release_notes !== "string" || manifest.release_notes.length > 20_000)) ||
    (manifest.changelog_entries !== undefined &&
      (!Array.isArray(manifest.changelog_entries) ||
        manifest.changelog_entries.length < 1 ||
        manifest.changelog_entries.length > 20 ||
        manifest.changelog_entries.some(
          (line) =>
            typeof line !== "string" ||
            line.length > 300 ||
            line.includes("\n") ||
            line.includes("\r")
        ))) ||
    (manifest.prerelease !== undefined && typeof manifest.prerelease !== "boolean") ||
    !Array.isArray(manifest.assets) ||
    manifest.assets.length < 1 ||
    manifest.assets.length > 50
  ) {
    throw new CliError("release manifest is invalid.", 64);
  }
  const assetNames: string[] = [];
  for (const item of manifest.assets) {
    if (
      !isJsonRecord(item) ||
      !isExactKeys(item, ["name", "sha256"]) ||
      typeof item.name !== "string" ||
      item.name.length > 160 ||
      !assetPattern.test(item.name) ||
      typeof item.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.sha256)
    ) {
      throw new CliError("release manifest is invalid.", 64);
    }
    assetNames.push(item.name);
  }
  if (new Set(assetNames).size !== assetNames.length) {
    throw new CliError("release manifest is invalid.", 64);
  }
  if (manifest.license !== undefined) {
    const license = manifest.license;
    if (
      !isJsonRecord(license) ||
      !isExactKeys(license, ["expression"], ["file"]) ||
      typeof license.expression !== "string" ||
      license.expression.length > 128 ||
      !/^[A-Za-z0-9][A-Za-z0-9.+() -]*$/.test(license.expression) ||
      (license.file !== undefined &&
        (typeof license.file !== "string" ||
          license.file.length > 160 ||
          !assetPattern.test(license.file))) ||
      (typeof license.file === "string" && !assetNames.includes(license.file))
    ) {
      throw new CliError("release manifest is invalid.", 64);
    }
  }
  if (
    String(manifest.version).replace(/^v/, "") !==
    String(request.requested_version).replace(/^v/, "")
  ) {
    throw new CliError("release manifest version does not match the dispatch request.", 66);
  }
  assertReleaseVersion(
    String(request.source_repository),
    branch,
    manifest.version,
    manifest.prerelease === true
  );
  validateRepositoryCapability(manifest.target_repository, repositoryPolicy, "release-target");
}

async function main(): Promise<void> {
  const requestPath = process.argv[2] ?? "";
  const manifestPath = process.argv[3];
  if (!requestPath) {
    throw new CliError("release request file is required.", 64);
  }
  let request: unknown;
  try {
    request = await readJson(requestPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new CliError("release request file is required.", 64);
    }
    throw error;
  }
  let manifest: unknown | undefined;
  if (manifestPath) {
    try {
      manifest = await readJson(manifestPath);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new CliError(`release manifest not found: ${manifestPath}`, 66);
      }
      throw error;
    }
  }
  const repositoryPolicy = readRepositoryPolicyText();
  if (!repositoryPolicy) {
    throw new CliError("::error::Missing Repository Variable: AW_REPOSITORY_POLICY.", 65);
  }
  validateRelease(
    request,
    manifest,
    parseJson(repositoryPolicy, "::error::AW_REPOSITORY_POLICY must be valid JSON.", 65)
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
