import { createHash } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parsePackagingTarget } from "./release-packaging-target.ts";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

const pinnedTools = {
  appimagetoolX64: {
    url: "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage",
    sha256: "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0",
    name: "appimagetool-x86_64.AppImage",
  },
  appimagetoolArm64: {
    url: "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-aarch64.AppImage",
    sha256: "f0837e7448a0c1e4e650a93bb3e85802546e60654ef287576f46c71c126a9158",
    name: "appimagetool-aarch64.AppImage",
  },
  appimageRuntimeX64: {
    url: "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64",
    sha256: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
    name: "runtime-x86_64",
  },
  appimageRuntimeArm64: {
    url: "https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-aarch64",
    sha256: "00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444",
    name: "runtime-aarch64",
  },
  bundletool: {
    url: "https://github.com/google/bundletool/releases/download/1.18.2/bundletool-all-1.18.2.jar",
    sha256: "378b5434cd1378bef6b2bc527b8c7f0ff2584b273830335bce54d6d0813c8584",
    name: "bundletool-all-1.18.2.jar",
  },
} as const;

async function downloadPinnedFile(
  tool: (typeof pinnedTools)[keyof typeof pinnedTools],
  directory: string
): Promise<string> {
  const path = join(directory, tool.name);
  let response: Response;
  try {
    response = await fetch(tool.url, { signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new CliError(
      `Could not download pinned packaging tool ${tool.name}: ${String(error)}`,
      69
    );
  }
  if (!response.ok) {
    throw new CliError(
      `Could not download pinned packaging tool ${tool.name}: HTTP ${response.status}.`,
      69
    );
  }
  if (!response.body) {
    throw new CliError(`Pinned packaging tool ${tool.name} has no response body.`, 69);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > 64 * 1024 * 1024) {
      await reader.cancel();
      throw new CliError(`Pinned packaging tool ${tool.name} exceeds the size limit.`, 69);
    }
    chunks.push(chunk);
  }
  if (total === 0) {
    throw new CliError(`Pinned packaging tool ${tool.name} has an invalid size.`, 69);
  }
  const bytes = Buffer.concat(chunks, total);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== tool.sha256) {
    throw new CliError(`Pinned packaging tool ${tool.name} failed SHA256 verification.`, 69);
  }
  const temporary = `${path}.partial`;
  try {
    await writeFile(temporary, bytes, { flag: "wx" });
    await rm(path, { force: true });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return path;
}

export async function installPackagingVerificationTools(
  target: unknown,
  directory: string,
  githubEnvPath: string
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  await mkdir(directory, { recursive: true });
  const environment: string[] = [];
  if (packaging.format === "appimage") {
    if (process.arch !== "x64" && process.arch !== "arm64") {
      throw new CliError("The AppImage toolchain is unsupported on this runner architecture.", 69);
    }
    const toolSpec =
      process.arch === "arm64" ? pinnedTools.appimagetoolArm64 : pinnedTools.appimagetoolX64;
    const runtimeSpec =
      packaging.arch === "arm64"
        ? pinnedTools.appimageRuntimeArm64
        : pinnedTools.appimageRuntimeX64;
    const tool = await downloadPinnedFile(toolSpec, directory);
    const runtime = await downloadPinnedFile(runtimeSpec, directory);
    await chmod(tool, 0o755);
    await chmod(runtime, 0o755);
    environment.push(
      `APPIMAGETOOL_PATH=${tool}`,
      `APPIMAGETOOL_RUNTIME_FILE=${runtime}`,
      "APPIMAGE_EXTRACT_AND_RUN=1"
    );
  } else if (packaging.format === "aab") {
    const bundletool = await downloadPinnedFile(pinnedTools.bundletool, directory);
    environment.push(`BUNDLETOOL_JAR=${bundletool}`);
  }
  if (environment.length > 0) {
    await writeFile(githubEnvPath, `${environment.join("\n")}\n`, { flag: "a" });
  }
}

async function main(): Promise<void> {
  const [targetText, directory] = process.argv.slice(2);
  const githubEnvPath = process.env.GITHUB_ENV ?? "";
  if (!targetText || !directory || !githubEnvPath) {
    throw new CliError(
      "Usage: install-packaging-verification-tools.ts <target-json> <output-directory>",
      64
    );
  }
  await installPackagingVerificationTools(
    parseJson(targetText, "Packaging target must be valid JSON.", 65),
    directory,
    githubEnvPath
  );
}

if (isMain(import.meta.url)) main().catch(handleError);
