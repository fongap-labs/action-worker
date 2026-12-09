import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { archivePortable } from "./archive-portable-package.ts";
import { parsePackagingTarget, resolvePackagingNames } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, readJson } from "./runtime-command.ts";
import { packageDistribution } from "./stage-package-distribution.ts";

function member(root: string, value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new CliError("Invalid package recipe member.", 65);
  }
  return join(root, value);
}

export async function assembleReleaseOutput(directory: string, target: unknown): Promise<void> {
  const packaging = parsePackagingTarget(target);
  const root = await realpath(directory);
  const staging = join(root, ".packaging");
  try {
    const stat = await lstat(staging);
    if (!stat.isDirectory()) {
      throw new CliError("Invalid package staging directory.", 65);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (!packaging.product) {
        return;
      }
      throw new CliError("Named packaging requires a staging recipe.", 65);
    }
    throw error;
  }
  const recipePath = join(staging, "recipe.json");
  if (!(await lstat(recipePath)).isFile()) {
    throw new CliError("Invalid package recipe file.", 65);
  }
  const recipe = (await readJson(recipePath)) as Record<string, unknown>;
  if (!recipe || typeof recipe !== "object" || Array.isArray(recipe)) {
    throw new CliError("Invalid package recipe.", 65);
  }
  if (packaging.product) {
    const names = resolvePackagingNames(packaging);
    if (
      recipe.output !== names.archive ||
      (packaging.type === "portable" && recipe.launcher !== names.launcher)
    ) {
      throw new CliError("Package recipe does not match central naming rules.", 65);
    }
  }
  const output = member(root, recipe.output);
  if (packaging.type === "portable") {
    if (packaging.product && packaging.platform === "windows") {
      const names = resolvePackagingNames(packaging);
      const app = member(staging, recipe.app);
      const files = await readdir(app);
      const expected = [names.executable];
      if (files.some((name) => name.toLowerCase() === names.cli.toLowerCase())) {
        expected.push(names.cli);
      }
      for (const name of expected) {
        if (!files.includes(name) || !(await lstat(join(app, name))).isFile()) {
          throw new CliError("Portable application entry does not match central naming rules.", 65);
        }
      }
    }
    await archivePortable(packaging, {
      app: member(staging, recipe.app),
      other: member(staging, recipe.other),
      launcher: member(staging, recipe.launcher),
      output,
    });
  } else {
    await packageDistribution(packaging, member(staging, recipe.input), output);
  }
  await rm(staging, { recursive: true });
}

async function main(): Promise<void> {
  const [directory, target] = process.argv.slice(2);
  if (!directory || !target) {
    throw new CliError("Usage: assemble-release-output.ts <directory> <target-json>", 64);
  }
  await assembleReleaseOutput(resolve(directory), JSON.parse(target));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
