import { lstat } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { parsePackagingTarget, resolvePackagingNames } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";
import { verifyPackagingAsset } from "./verify-packaging-asset.ts";

export async function verifyReleaseBuildOutput(
  directory: string,
  target: unknown,
  assets: unknown,
  buildId: string,
  reportPath: string
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  const root = resolve(directory);
  if (
    !Array.isArray(assets) ||
    assets.length !== 1 ||
    typeof assets[0] !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(assets[0]) ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(buildId)
  ) {
    throw new CliError("Release packaging output declaration is invalid.", 65);
  }
  const name = assets[0];
  if (packaging.product && resolvePackagingNames(packaging).archive !== name) {
    throw new CliError("Release asset name does not match central packaging rules.", 65);
  }
  const path = resolve(root, name);
  const relativePath = relative(root, path);
  if (!relativePath || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new CliError("Release packaging asset must stay within its output directory.", 65);
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new CliError("Release packaging asset must be a regular file.", 66);
  }
  await verifyPackagingAsset(packaging, path, { reportPath, buildId });
  if (basename(path) !== name) {
    throw new CliError("Release packaging asset path is invalid.", 65);
  }
}

async function main(): Promise<void> {
  const directory = process.env.RELEASE_OUTPUT_DIR ?? "";
  const buildId = process.env.RELEASE_BUILD_ID ?? "";
  const reportPath = process.env.RELEASE_VERIFICATION_REPORT ?? "";
  if (!directory || !buildId || !reportPath) {
    throw new CliError("Release packaging verification inputs are incomplete.", 64);
  }
  await verifyReleaseBuildOutput(
    directory,
    parseJson(process.env.PACKAGING_TARGET_JSON ?? "", "Packaging target must be valid JSON.", 65),
    parseJson(
      process.env.PACKAGING_ASSETS_JSON ?? "",
      "Packaging asset list must be valid JSON.",
      65
    ),
    buildId,
    reportPath
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
