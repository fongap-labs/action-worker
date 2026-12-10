import { lstat, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertBranchReleaseVersion } from "./branch-publication-policy.ts";
import { sha256File } from "./lib/stream-file-hash.ts";
import { CliError, handleError, isMain, readJson } from "./runtime-command.ts";
import {
  parseReleaseBuildManifest,
  RELEASE_VERSION_PATTERN,
  type ReleaseBuildManifest,
} from "./validate-release-build-request.ts";
import { verifyPackagingAsset } from "./verify-packaging-asset.ts";

/**
 * The packaged manifest carries the display name only. The publisher appends the version to form
 * the release title, so a version here would print it twice. The release notes are the manifest's
 * own value; an empty value is filled at publication from the changelog version section.
 */
export function buildReleaseManifest(
  manifest: ReleaseBuildManifest,
  version: string,
  assets: { name: string; sha256: string }[]
) {
  const releaseNotes = manifest.release_notes;
  if (releaseNotes.length > 20_000) {
    throw new CliError(
      `Release notes hold ${releaseNotes.length} characters, above the 20000 character manifest limit.`,
      66
    );
  }
  return {
    schema_version: "1",
    target_repository: manifest.target_repository,
    release_key: manifest.release_key,
    version,
    release_name: manifest.release_name,
    release_notes: releaseNotes,
    ...(manifest.changelog_entries !== undefined
      ? { changelog_entries: manifest.changelog_entries }
      : {}),
    // A beta is published as a GitHub pre-release, so it never becomes the repository's latest release.
    prerelease: version.includes("-beta."),
    license: { expression: manifest.license_expression },
    assets,
  };
}

export function parsePackageArguments(args: readonly string[]) {
  const [manifestPath = "", sourceRepository = "", sourceSha = "", version = "", artifactDir = ""] =
    args;
  // The version is the one the release request validated: a formal X.Y.Z or a beta X.Y.Z-beta.N.
  if (
    !manifestPath ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(sourceRepository) ||
    !/^[0-9a-f]{40}$/.test(sourceSha) ||
    !RELEASE_VERSION_PATTERN.test(version) ||
    !artifactDir
  ) {
    throw new CliError(
      "Usage: package-release-build.ts <manifest> <source-repository> <source-sha> <version> <artifact-dir>",
      64
    );
  }
  return { manifestPath, sourceRepository, sourceSha, version, artifactDir };
}

async function main(): Promise<void> {
  const { manifestPath, sourceRepository, sourceSha, version, artifactDir } = parsePackageArguments(
    process.argv.slice(2)
  );

  const branch = process.env.RELEASE_SOURCE_BRANCH || "main";
  assertBranchReleaseVersion(branch, version, branch === "dev" || branch === "next");
  const manifest = parseReleaseBuildManifest(await readJson(manifestPath));
  const expected = [
    ...manifest.builds.flatMap((build) => build.assets),
    ...(manifest.sbom_asset ? [manifest.sbom_asset] : []),
  ].sort();
  const actual = (await readdir(artifactDir, { withFileTypes: true }))
    .filter((item) => item.isFile())
    .map((item) => item.name)
    .sort();
  if (actual.length !== expected.length || actual.some((item, index) => item !== expected[index])) {
    throw new CliError(
      `Release build assets do not match manifest: expected=${expected.join(",")} actual=${actual.join(",")}.`,
      66
    );
  }

  for (const build of manifest.builds) {
    if (build.packaging) {
      const format = build.packaging.format;
      const candidates = build.assets.filter(
        (name) => format === "binary" || name.toLowerCase().endsWith(`.${format}`)
      );
      if (candidates.length === 0) {
        throw new CliError("Declared packaging target has no matching release asset.", 66);
      }
      for (const name of candidates) {
        await verifyPackagingAsset(build.packaging, join(artifactDir, name));
      }
    }
  }
  const assets = [];
  for (const name of expected) {
    if ((await lstat(join(artifactDir, name))).size === 0) {
      throw new CliError("Release asset is empty.", 66);
    }
    assets.push({ name, sha256: await sha256File(join(artifactDir, name)) });
  }

  const artifactRepository = process.env.GITHUB_REPOSITORY ?? "";
  const artifactRunId = Number(process.env.GITHUB_RUN_ID ?? "");
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(artifactRepository) ||
    !Number.isInteger(artifactRunId) ||
    artifactRunId < 1
  ) {
    throw new CliError("Release artifact runtime identity is invalid.", 77);
  }

  const releaseManifest = buildReleaseManifest(manifest, version, assets);
  const provenance = {
    schema_version: "1",
    source_repository: sourceRepository,
    source_sha: sourceSha,
    ...(branch === "dev" || branch === "next" ? { source_branch: branch } : {}),
    artifact_repository: artifactRepository,
    artifact_run_id: artifactRunId,
  };

  await writeFile(
    join(artifactDir, "release-manifest.json"),
    `${JSON.stringify(releaseManifest, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(artifactDir, "release-provenance.json"),
    `${JSON.stringify(provenance, null, 2)}\n`,
    "utf8"
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
