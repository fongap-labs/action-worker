import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { engineBinaryPath } from "./lib/engine-binary.ts";
import { CliError, runCommand } from "./runtime-command.ts";

export async function createReleaseArchive(
  format: string,
  output: string,
  members: string[],
  cwd: string
): Promise<void> {
  if (format !== "zip" && format !== "tar.gz") {
    throw new CliError("Unsupported archive format.", 65);
  }
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (process.platform === "win32" && (!systemRoot || !isAbsolute(systemRoot))) {
    throw new CliError("Windows system directory is unavailable.", 65);
  }
  const tarTool =
    process.platform === "win32" ? join(systemRoot ?? "", "System32", "tar.exe") : "tar";
  if (format === "zip") {
    await runCommand(
      engineBinaryPath(),
      ["create-packaging-archive", "zip", output, cwd, ...members],
      { timeoutMs: process.platform === "win32" ? 900_000 : 300_000, maxBuffer: 1024 * 1024 }
    );
  } else {
    await runCommand(tarTool, ["-czf", output, "--", ...members], { cwd });
  }
  const signature = format === "zip" ? [0x50, 0x4b, 0x03, 0x04] : [0x1f, 0x8b];
  const archive = resolve(cwd, output);
  if (!(await lstat(archive)).isFile()) {
    throw new CliError("The archive tool did not produce a regular output file.", 65);
  }
  const file = await open(archive, "r");
  try {
    const header = Buffer.alloc(signature.length);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || !header.equals(Buffer.from(signature))) {
      throw new CliError("Archive output has an invalid format signature.", 66);
    }
  } finally {
    await file.close();
  }
  if (format === "tar.gz") {
    await runCommand(tarTool, ["-tf", output], { cwd });
  }
}
