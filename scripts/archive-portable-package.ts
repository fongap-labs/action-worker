import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { assemblePortable } from "./assemble-portable-package.ts";
import { parsePackagingTarget } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, readJson, runCommand } from "./runtime-command.ts";

export async function archivePortable(
  target: unknown,
  inputs: { app: string; other: string; launcher: string; output: string }
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  if (packaging.type !== "portable") {
    throw new CliError("Archive creation requires a declared portable packaging target.", 65);
  }
  const output = resolve(inputs.output);
  if (!output.endsWith(`.${packaging.format}`)) {
    throw new CliError("Archive extension must match the declared packaging format.", 65);
  }
  const workspace = await mkdtemp(join(tmpdir(), "portable-archive-"));
  try {
    const root = join(workspace, "layout");
    await assemblePortable(target, { ...inputs, output: root });
    const archive = join(workspace, `package.${packaging.format}`);
    const names = (await readdir(root)).sort();
    const archiveArgument = relative(root, archive);
    if (packaging.format === "zip") {
      const archiveTool = process.platform === "win32" ? "tar" : "bsdtar";
      await runCommand(archiveTool, ["-a", "-cf", archiveArgument, "--", ...names], { cwd: root });
    } else {
      await runCommand("tar", ["-czf", archiveArgument, "--", ...names], { cwd: root });
    }
    if (!(await lstat(archive)).isFile()) {
      throw new CliError("The archive tool did not produce a regular output file.", 65);
    }
    await copyFile(archive, output, constants.COPYFILE_EXCL);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const [targetPath, app, other, launcher, output] = process.argv.slice(2);
  if (!targetPath || !app || !other || !launcher || !output) {
    throw new CliError(
      "Usage: archive-portable-package.ts <target-json> <app> <other> <launcher> <output>",
      64
    );
  }
  await archivePortable(await readJson(targetPath), { app, other, launcher, output });
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
