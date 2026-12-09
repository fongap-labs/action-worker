import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";

export async function buildNativeLauncher(
  output: string,
  entry: string,
  dataVariable: string
): Promise<void> {
  if (
    !entry ||
    !entry.split("/").every((part) => /^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(part)) ||
    !/^[A-Z_][A-Z0-9_]*$/.test(dataVariable)
  ) {
    throw new CliError("Invalid launcher configuration.", 65);
  }
  const destination = resolve(output);
  const windows = process.platform === "win32";
  const macos = process.platform === "darwin";
  if (
    (!windows && !macos) ||
    (windows && !destination.endsWith(".exe")) ||
    (macos && !destination.endsWith(".app"))
  ) {
    throw new CliError("Use a native Windows or macOS build host and matching output.", 65);
  }
  const workspace = await mkdtemp(join(tmpdir(), "native-launcher-"));
  try {
    const binary = join(workspace, windows ? "launcher.exe" : "launcher");
    const source = fileURLToPath(new URL("./portable-native-launcher.rs", import.meta.url));
    await runCommand("rustc", ["--edition=2021", "-O", source, "-o", binary], {
      env: { ...process.env, PORTABLE_ENTRY: entry, PORTABLE_DATA_VARIABLE: dataVariable },
    });
    if (windows) {
      await copyFile(binary, destination, constants.COPYFILE_EXCL);
    } else {
      const name = basename(destination, ".app");
      if (!/^[A-Za-z0-9_. -]+$/.test(name)) {
        throw new CliError("Invalid app bundle name.", 65);
      }
      await mkdir(destination);
      try {
        const contents = join(destination, "Contents");
        const binaries = join(contents, "MacOS");
        await mkdir(binaries, { recursive: true });
        await copyFile(binary, join(binaries, "launcher"));
        const plist = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<plist version="1.0"><dict>',
          "<key>CFBundleExecutable</key><string>launcher</string>",
          `<key>CFBundleName</key><string>${name}</string>`,
          "<key>CFBundlePackageType</key><string>APPL</string>",
          "</dict></plist>",
        ].join("\n");
        await writeFile(join(contents, "Info.plist"), plist);
      } catch (error) {
        await rm(destination, { recursive: true, force: true });
        throw error;
      }
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const [output, entry, dataVariable] = process.argv.slice(2);
  if (!output || !entry || !dataVariable) {
    throw new CliError(
      "Usage: build-native-launcher.ts <output> <relative-entry> <data-variable>",
      64
    );
  }
  await buildNativeLauncher(output, entry, dataVariable);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
