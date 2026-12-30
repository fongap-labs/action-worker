import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { engineBinaryPath } from "./lib/engine-binary.ts";
import { parsePackagingTarget, resolvePackagingNames } from "./release-packaging-target.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  parseJson,
  readJsonArgument,
  runCommand,
} from "./runtime-command.ts";

export const EXTRACTED_DIRECTORY_ENV = "RELEASE_EXTRACTED_DIR";
const ACTION_WORKER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export type ExtractedPackagingAsset = {
  directory: string;
  format: string;
  entries: number;
  bytes: number;
};

export async function extractPackagingAsset(
  target: unknown,
  asset: string,
  destination: string
): Promise<ExtractedPackagingAsset> {
  const packaging = parsePackagingTarget(target);
  if (packaging.format !== "zip" && packaging.format !== "tar.gz") {
    throw new CliError("Only ZIP and TAR.GZ packaging assets can be extracted.", 65);
  }
  const names = packaging.product ? resolvePackagingNames(packaging) : {};
  const destinationPath = resolve(destination);
  const output = await runCommand(
    engineBinaryPath(),
    [
      "extract-packaging-asset",
      JSON.stringify(packaging),
      JSON.stringify(names),
      resolve(asset),
      destinationPath,
    ],
    { cwd: ACTION_WORKER_ROOT, timeoutMs: 300_000, maxBuffer: 1024 * 1024 }
  );
  const parsed = parseJson(output.toString("utf8"), "Packaging extractor returned invalid output.", 66);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("Packaging extractor returned invalid output.", 66);
  }
  const result = parsed as Record<string, unknown>;
  const directory = typeof result.directory === "string" ? resolve(result.directory) : "";
  const relativeDirectory = relative(destinationPath, directory);
  const escapes =
    directory === "" ||
    relativeDirectory === ".." ||
    relativeDirectory.startsWith(`..${sep}`) ||
    isAbsolute(relativeDirectory);
  const expectedRelative =
    packaging.type === "portable" && packaging.product ? packaging.product : "";
  if (
    result.format !== packaging.format ||
    escapes ||
    relativeDirectory.split(sep).join("/") !== expectedRelative ||
    typeof result.entries !== "number" ||
    !Number.isInteger(result.entries) ||
    result.entries < 0 ||
    typeof result.bytes !== "number" ||
    !Number.isFinite(result.bytes) ||
    result.bytes < 0
  ) {
    throw new CliError("Packaging extractor returned a mismatched result.", 66);
  }
  return {
    directory,
    format: packaging.format,
    entries: result.entries,
    bytes: result.bytes,
  };
}

async function main(): Promise<void> {
  const [targetText, asset, destination, githubEnv] = process.argv.slice(2);
  if (!targetText || !asset || !destination) {
    throw new CliError(
      "Usage: extract-packaging-asset.ts <target-json|@file> <asset> <destination> [github-env-file]",
      64
    );
  }
  const result = await extractPackagingAsset(
    await readJsonArgument(targetText, "Packaging target must be valid JSON."),
    asset,
    destination
  );
  if (githubEnv) {
    if (/[\r\n]/.test(result.directory)) {
      throw new CliError("Extracted directory path is invalid.", 66);
    }
    await appendLines(githubEnv, [`${EXTRACTED_DIRECTORY_ENV}=${result.directory}`]);
  }
  console.log(result.directory);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
