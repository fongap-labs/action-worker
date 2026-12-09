import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parsePackagingTarget } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, readJson, runCommand } from "./runtime-command.ts";

export async function packageDistribution(
  target: unknown,
  input: string,
  output: string
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  if (packaging.type !== "installer" && packaging.type !== "cli") {
    throw new CliError("Expected an installer or CLI target.", 65);
  }
  const source = resolve(input);
  const destination = resolve(output);
  const stat = await lstat(source);
  if (!stat.isFile() || stat.size === 0) {
    throw new CliError("Expected a nonempty regular input file.", 65);
  }
  const format = packaging.format;
  if (format !== "binary" && !destination.toLowerCase().endsWith(`.${format}`)) {
    throw new CliError("Output extension does not match the target.", 65);
  }
  if (packaging.type === "installer" || format === "exe" || format === "binary") {
    if (format !== "binary" && !source.toLowerCase().endsWith(`.${format}`)) {
      throw new CliError("Input must already have the requested native format.", 65);
    }
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    return;
  }
  const workspace = await mkdtemp(join(tmpdir(), "distribution-"));
  try {
    const archive = join(workspace, `package.${format}`);
    const args = ["-C", dirname(source), "--", basename(source)];
    if (format === "zip") {
      await runCommand("bsdtar", ["-a", "-cf", archive, ...args]);
    } else {
      await runCommand("tar", ["-czf", archive, ...args]);
    }
    await copyFile(archive, destination, constants.COPYFILE_EXCL);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const [targetPath, input, output] = process.argv.slice(2);
  if (!targetPath || !input || !output) {
    throw new CliError("Usage: stage-package-distribution.ts <target-json> <input> <output>", 64);
  }
  await packageDistribution(await readJson(targetPath), input, output);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
