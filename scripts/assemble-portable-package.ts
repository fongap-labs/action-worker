import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parsePackagingTarget, resolvePackagingNames } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, readJson } from "./runtime-command.ts";

async function assertRegularTree(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    for (const name of await readdir(path)) {
      await assertRegularTree(join(path, name));
    }
  } else if (!stat.isFile()) {
    throw new CliError(
      "Portable package inputs must contain only regular files and directories.",
      65
    );
  }
}

async function refreshPortableChecksums(root: string): Promise<void> {
  const manifest = join(root, "Other", "SHA256SUMS.txt");
  try {
    if (!(await lstat(manifest)).isFile()) {
      throw new CliError("Portable checksum manifest must be a regular file.", 65);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const entries: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      if (path === manifest || path === join(root, "Data")) continue;
      if ((await lstat(path)).isDirectory()) {
        await visit(path);
      } else {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        entries.push(`${hash.digest("hex")}  ${relative(root, path).split(sep).join("/")}`);
      }
    }
  }
  await visit(root);
  await writeFile(manifest, `${entries.join("\n")}\n`, "utf8");
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export async function assemblePortable(
  target: unknown,
  inputs: { app: string; other: string; launcher: string; output: string }
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  if (packaging.type !== "portable") {
    throw new CliError("Portable assembly requires a declared portable packaging target.", 65);
  }
  const names = resolvePackagingNames(packaging);
  const app = resolve(inputs.app);
  const other = resolve(inputs.other);
  const launcher = resolve(inputs.launcher);
  const output = resolve(inputs.output);
  const name = basename(launcher);
  if (name !== names.launcher || ["app", "data", "other"].includes(name.toLowerCase())) {
    throw new CliError("Portable launcher name conflicts with the required platform layout.", 65);
  }
  for (const input of [app, other, launcher]) {
    if (isWithin(input, output) || isWithin(output, input)) {
      throw new CliError("Portable package output must not overlap any source input.", 65);
    }
    await assertRegularTree(input);
  }
  if (
    !(await lstat(app)).isDirectory() ||
    !(await lstat(other)).isDirectory() ||
    (packaging.platform === "macos"
      ? !(await lstat(launcher)).isDirectory()
      : !(await lstat(launcher)).isFile())
  ) {
    throw new CliError(
      "Portable package inputs do not match the required directory and launcher types.",
      65
    );
  }
  await mkdir(output);
  const productRoot = join(output, names.productRoot);
  try {
    await mkdir(productRoot);
    await cp(app, join(productRoot, "App"), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    if (packaging.platform === "windows") {
      const stagedApp = join(productRoot, "App");
      const files = await readdir(stagedApp);
      for (const expected of [names.executable, names.cli]) {
        const matches = files.filter((file) => file.toLowerCase() === expected.toLowerCase());
        if (expected === names.cli && matches.length === 0) continue;
        const actual = matches[0];
        if (
          matches.length !== 1 ||
          actual === undefined ||
          !(await lstat(join(stagedApp, actual))).isFile()
        ) {
          throw new CliError("Missing or ambiguous portable application entry.", 65);
        }
        if (actual !== expected) {
          await mkdir(join(stagedApp, ".entry-rename"));
          const intermediate = join(stagedApp, ".entry-rename", expected);
          await rename(join(stagedApp, actual), intermediate);
          await rename(intermediate, join(stagedApp, expected));
          await rm(join(stagedApp, ".entry-rename"), { recursive: true });
        }
      }
    }
    await mkdir(join(productRoot, "Data"));
    await cp(other, join(productRoot, "Other"), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    await cp(launcher, join(productRoot, name), {
      recursive: true,
      errorOnExist: true,
      force: false,
    });
    await refreshPortableChecksums(productRoot);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

async function main(): Promise<void> {
  const [targetPath, app, other, launcher, output] = process.argv.slice(2);
  if (!targetPath || !app || !other || !launcher || !output) {
    throw new CliError(
      "Usage: assemble-portable-package.ts <target-json> <app> <other> <launcher> <output>",
      64
    );
  }
  await assemblePortable(await readJson(targetPath), { app, other, launcher, output });
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
