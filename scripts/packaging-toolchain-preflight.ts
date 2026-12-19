import {
  access,
  chmod,
  constants,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { createReleaseArchive } from "./release-archive-engine.ts";
import {
  assertPackagingRunner,
  nativeToolArchitectureValues,
  parsePackagingTarget,
} from "./release-packaging-target.ts";
import { CliError, handleError, isMain, parseJson, runCommand } from "./runtime-command.ts";
import { verifyPackagingAsset } from "./verify-packaging-asset.ts";

async function locateCommand(command: string): Promise<string> {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  const output = await runCommand(locator, [command], { timeoutMs: 10_000, maxBuffer: 16_384 });
  const path = output.toString("utf8").split(/\r?\n/).find(Boolean)?.trim();
  if (!path) {
    throw new CliError(`Required packaging tool is unavailable: ${command}.`, 69);
  }
  return path;
}

async function requireCommand(command: string, args: string[] = ["--version"]): Promise<string> {
  const path = await locateCommand(command);
  await runCommand(path, args, { timeoutMs: 30_000, maxBuffer: 1_000_000 });
  return path;
}

async function requireAndroidTool(command: string): Promise<string> {
  try {
    return await requireCommand(command, ["version"]);
  } catch (error) {
    const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
    if (!sdk) throw error;
    const buildTools = join(sdk, "build-tools");
    const versions = (await readdir(buildTools).catch(() => [])).sort().reverse();
    const extension = process.platform === "win32" ? ".exe" : "";
    for (const version of versions) {
      const path = join(buildTools, version, `${command}${extension}`);
      try {
        await runCommand(path, ["version"], { timeoutMs: 30_000, maxBuffer: 1_000_000 });
        return path;
      } catch {}
    }
    throw new CliError(`Required Android SDK tool is unavailable: ${command}.`, 69);
  }
}

function runnerLabel(): string {
  if (process.platform === "win32") return "windows-latest";
  if (process.platform === "darwin") return "macos-15";
  if (process.platform === "linux") return "ubuntu-24.04";
  return process.platform;
}

async function verifyArchiveTool(format: "zip" | "tar.gz"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "aw-package-preflight-"));
  try {
    await writeFile(join(root, "payload.txt"), "archive-toolchain-preflight\n", "utf8");
    await createReleaseArchive(format, `probe.${format}`, ["payload.txt"], root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function verifyDmgProbe(image: string, command = runCommand): Promise<void> {
  const verify = () => command("hdiutil", ["verify", image], { timeoutMs: 120_000, maxBuffer: 1_000_000 });
  try {
    await verify();
  } catch (error) {
    // DiskImages can briefly hold the newly created probe. Never retry integrity errors.
    if (!(error instanceof CliError) ||
        !/(?:^|\n)hdiutil: verify failed - Resource temporarily unavailable$/.test(error.message)) {
      throw error;
    }
    await sleep(1000);
    await verify();
  }
}

async function verifyDmgToolchain(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "aw-dmg-preflight-"));
  try {
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(join(source, "probe.txt"), "hdiutil-preflight\n", "utf8");
    const image = join(root, "probe.dmg");
    await runCommand(
      "hdiutil",
      ["create", "-srcfolder", source, "-format", "UDZO", "-volname", "AWPreflight", "-o", image],
      { timeoutMs: 120_000, maxBuffer: 1_000_000 }
    );
    await verifyDmgProbe(image);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function verifyDebToolchain(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "aw-deb-preflight-"));
  try {
    const source = join(root, "source");
    const control = join(source, "DEBIAN");
    await mkdir(control, { recursive: true });
    await writeFile(
      join(control, "control"),
      "Package: action-worker-preflight\nVersion: 1.0.0\nArchitecture: all\nDescription: Packaging toolchain preflight\n",
      "utf8"
    );
    const packagePath = join(root, "probe.deb");
    await runCommand("dpkg-deb", ["--build", source, packagePath], {
      timeoutMs: 30_000,
      maxBuffer: 1_000_000,
    });
    await runCommand("dpkg-deb", ["--info", packagePath], {
      timeoutMs: 30_000,
      maxBuffer: 1_000_000,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function verifyNpmToolchain(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "aw-tgz-preflight-"));
  try {
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "action-worker-preflight", version: "1.0.0", main: "index.js" }),
      "utf8"
    );
    await writeFile(join(root, "index.js"), "export {};\n", "utf8");
    const output = await runCommand("npm", ["pack", "--ignore-scripts", "--json"], {
      cwd: root,
      timeoutMs: 30_000,
      maxBuffer: 1_000_000,
    });
    const result = JSON.parse(output.toString("utf8")) as Array<{ filename?: string }>;
    if (result.length !== 1 || !result[0]?.filename || !result[0].filename.endsWith(".tgz")) {
      throw new CliError("npm pack did not produce a valid TGZ package.", 69);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function verifyAppImageToolchain(
  target: ReturnType<typeof parsePackagingTarget>
): Promise<void> {
  const tool = await requireCommand(process.env.APPIMAGETOOL_PATH ?? "appimagetool", ["--version"]);
  const runtime = process.env.APPIMAGETOOL_RUNTIME_FILE;
  if (!runtime) {
    throw new CliError("The pinned AppImage runtime is unavailable.", 69);
  }
  try {
    await access(runtime, constants.R_OK);
  } catch {
    throw new CliError("The pinned AppImage runtime is unavailable.", 69);
  }
  await locateCommand("unsquashfs");
  await locateCommand("mksquashfs");
  await locateCommand("isoinfo");

  const root = await mkdtemp(join(tmpdir(), "aw-appimage-preflight-"));
  try {
    const appDir = join(root, "Integration.AppDir");
    const output = join(root, "Integration.appimage");
    await mkdir(appDir);
    await writeFile(join(appDir, "AppRun"), "#!/bin/sh\nprintf 'AppImage preflight\\n'\n", "utf8");
    await chmod(join(appDir, "AppRun"), 0o755);
    await writeFile(
      join(appDir, "integration.desktop"),
      "[Desktop Entry]\nName=Integration\nExec=AppRun\nIcon=integration\nType=Application\nCategories=Utility;\n",
      "utf8"
    );
    await writeFile(
      join(appDir, "integration.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>\n',
      "utf8"
    );
    await copyFile(join(appDir, "integration.svg"), join(appDir, ".DirIcon"));
    const architecture = nativeToolArchitectureValues("linux", target.arch)[0];
    await runCommand(tool, ["--no-appstream", "--runtime-file", runtime, appDir, output], {
      timeoutMs: 180_000,
      maxBuffer: 1_000_000,
      env: {
        ...process.env,
        ARCH: architecture,
        APPIMAGE_EXTRACT_AND_RUN: "1",
        APPIMAGETOOL_RUNTIME_FILE: runtime,
      },
    });
    await verifyPackagingAsset(target, output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function preflightPackagingToolchain(
  target: unknown,
  buildTools: readonly string[] = []
): Promise<void> {
  const packaging = parsePackagingTarget(target);
  if (
    !Array.isArray(buildTools) ||
    buildTools.some(
      (tool) => typeof tool !== "string" || !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/.test(tool)
    )
  ) {
    throw new CliError("Declared packaging build tools are invalid.", 65);
  }
  if (packaging.format === "exe" && buildTools.length === 0) {
    throw new CliError("EXE packaging requires a declared build tool.", 65);
  }
  assertPackagingRunner(packaging, [runnerLabel()]);
  for (const tool of buildTools) {
    await locateCommand(tool);
  }

  if (packaging.format === "zip" || packaging.format === "tar.gz") {
    await verifyArchiveTool(packaging.format);
    if (packaging.signature_required) {
      if (packaging.platform === "windows") await locateCommand("signtool");
      if (packaging.platform === "macos") await locateCommand("codesign");
    }
  } else if (packaging.format === "exe") {
    if (packaging.signature_required) await locateCommand("signtool");
  } else if (packaging.format === "dmg") {
    await requireCommand("hdiutil", ["help", "create"]);
    await verifyDmgToolchain();
    if (packaging.signature_required) await locateCommand("codesign");
  } else if (packaging.format === "appimage") {
    await verifyAppImageToolchain(packaging);
  } else if (packaging.format === "deb") {
    await requireCommand("dpkg-deb", ["--version"]);
    await verifyDebToolchain();
  } else if (packaging.format === "apk" || packaging.format === "aab") {
    await requireCommand("java", ["-version"]);
    if (!process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT) {
      throw new CliError("Android SDK root is not configured.", 69);
    }
    await requireAndroidTool("aapt");
    if (packaging.format === "apk" || packaging.signature_required) {
      await requireAndroidTool("apksigner");
    }
    if (packaging.format === "aab") {
      const jar = process.env.BUNDLETOOL_JAR;
      if (jar) {
        await runCommand("java", ["-jar", jar, "version"], { timeoutMs: 30_000 });
      } else {
        await requireCommand("bundletool", ["version"]);
      }
      if (packaging.signature_required) await requireCommand("jarsigner", ["-help"]);
    }
  } else if (packaging.format === "ipa") {
    await requireCommand("xcodebuild", ["-version"]);
    await requireCommand("xcrun", ["--sdk", "iphoneos", "--show-sdk-version"]);
    await requireCommand("xcrun", ["--find", "lipo"]);
    if (packaging.signature_required) await locateCommand("codesign");
  } else if (packaging.format === "tgz") {
    await requireCommand("node", ["--version"]);
    await requireCommand("npm", ["--version"]);
    await verifyNpmToolchain();
  } else if (packaging.format === "oci") {
    await requireCommand("docker", ["buildx", "version"]);
    await requireCommand("docker", ["info"]);
    const platforms = await runCommand("docker", ["buildx", "inspect", "--bootstrap"], {
      timeoutMs: 120_000,
      maxBuffer: 1_000_000,
    });
    const supported = platforms.toString("utf8");
    const required = packaging.arch === "multi" ? ["linux/amd64", "linux/arm64"] : [];
    if (required.some((platform) => !supported.includes(platform))) {
      throw new CliError("OCI builder does not support every declared target architecture.", 69);
    }
  }
}

async function main(): Promise<void> {
  const [targetText, buildToolsText = "[]"] = process.argv.slice(2);
  if (!targetText) {
    throw new CliError(
      "Usage: packaging-toolchain-preflight.ts <target-json> [build-tools-json]",
      64
    );
  }
  await preflightPackagingToolchain(
    parseJson(targetText, "Packaging target must be valid JSON.", 65),
    parseJson(buildToolsText, "Packaging build tools must be valid JSON.", 65) as string[]
  );
  process.stdout.write("Packaging toolchain preflight passed.\n");
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
