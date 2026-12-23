import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import releaseBuild from "../contracts/release-build.json" with { type: "json" };
import { archivePortable } from "./archive-portable-package.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { preflightPackagingToolchain } from "./packaging-toolchain-preflight.ts";
import { createReleaseArchive } from "./release-archive-engine.ts";
import {
  nativeArchitectureValues,
  nativeToolArchitectureValues,
  type PackagingTarget,
  parsePackagingTarget,
  resolvePackagingNames,
} from "./release-packaging-target.ts";
import { CliError, handleError, isMain, runCommand } from "./runtime-command.ts";
import { verifyPackagingAsset } from "./verify-packaging-asset.ts";

const packagingSchema = releaseBuild.properties.builds.items.properties.packaging;
const rules = packagingSchema.oneOf as unknown as Array<{
  properties: Record<string, { const?: string; enum?: string[] }>;
}>;

function targetsFor(
  type: string,
  platform: string,
  format: string,
  product = "Integration"
): PackagingTarget[] {
  const rule = rules.find(
    ({ properties }) =>
      properties.type?.const === type &&
      properties.platform?.const === platform &&
      properties.format?.enum?.includes(format)
  );
  const architectures = rule?.properties.arch?.enum;
  if (!architectures?.length) {
    throw new CliError(
      `Packaging integration target is absent from the central contract: ${type}/${platform}/${format}.`,
      65
    );
  }
  return architectures.map((arch) =>
    parsePackagingTarget({ type, platform, arch, format, product })
  );
}

function targetFor(type: string, platform: string, format: string, arch: string): PackagingTarget {
  const target = targetsFor(type, platform, format).find((candidate) => candidate.arch === arch);
  if (!target) {
    throw new CliError(
      `Native runner architecture is not declared for ${type}/${platform}/${format}: ${arch}.`,
      65
    );
  }
  return target;
}

function assertRunnerArchitecture(): void {
  const expected = process.env.PACKAGING_INTEGRATION_RUNNER_ARCH;
  if (expected && expected !== process.arch) {
    throw new CliError(
      `The native integration runner architecture is ${process.arch}, expected ${expected}.`,
      65
    );
  }
}

export function runnerExecutesTarget(
  platform: string,
  runnerArch: string,
  targetArch: string
): boolean {
  const runnerToolArch = nativeToolArchitectureValues(platform, runnerArch)[0];
  return (
    runnerToolArch !== undefined &&
    nativeToolArchitectureValues(platform, targetArch).includes(runnerToolArch)
  );
}

export function applePackagingTargets(): {
  portable: PackagingTarget[];
  dmg: PackagingTarget[];
  cli: PackagingTarget[];
  ipa: PackagingTarget;
} {
  return {
    portable: targetsFor("portable", "macos", "zip"),
    dmg: targetsFor("installer", "macos", "dmg"),
    cli: targetsFor("cli", "macos", "tar.gz"),
    ipa: targetFor("installer", "ios", "ipa", "arm64"),
  };
}

export async function retryTransientOperation<T>(
  operation: () => Promise<T>,
  wait: (milliseconds: number) => Promise<void> = sleep,
  attempts = 3,
  baseDelayMs = 30_000
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof CliError) || error.exitCode !== 75 || attempt >= attempts) {
        throw error;
      }
      const delayMs = baseDelayMs * attempt;
      process.stdout.write(
        `Transient dependency failure; retrying in ${delayMs / 1000}s (attempt ${attempt + 1}/${attempts}).\n`
      );
      await wait(delayMs);
    }
  }
}

function assetPath(directory: string, target: PackagingTarget): string {
  return join(directory, resolvePackagingNames(target).archive);
}

async function verifyNative(target: PackagingTarget, asset: string): Promise<void> {
  await verifyPackagingAsset(target, asset);
  process.stdout.write(`Verified native packaging output: ${basename(asset)}\n`);
}

async function extractArchive(asset: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  await runCommand(process.platform === "win32" ? "tar.exe" : "tar", ["-xf", asset], {
    cwd: destination,
    timeoutMs: 120_000,
    maxBuffer: 1_000_000,
  });
}

async function extractAndRunPortable(
  target: PackagingTarget,
  asset: string,
  destination: string,
  executableRelativePath: string,
  execute = true
): Promise<void> {
  await extractArchive(asset, destination);
  const productRoot = join(destination, target.product ?? "");
  const dataDirectory = join(productRoot, "Data");
  if ((await readdir(dataDirectory)).length !== 0) {
    throw new CliError("The portable integration archive must keep its Data directory empty.", 66);
  }
  if (!execute) {
    process.stdout.write(
      `Verified portable archive layout for cross-compiled ${target.platform}-${target.arch} without executing it on ${process.arch}.\n`
    );
    return;
  }
  const output = await runCommand(join(productRoot, executableRelativePath), [], {
    cwd: destination,
    timeoutMs: 30_000,
  });
  if (!output.toString("utf8").includes("native-")) {
    throw new CliError("The relocated portable application did not run.", 66);
  }
}

async function writeExecutable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

function cProgram(label: string): string {
  return `#include <stdio.h>\nint main(void) { puts("${label}"); return 0; }\n`;
}

async function buildLinux(root: string): Promise<void> {
  assertRunnerArchitecture();
  const scope = process.env.PACKAGING_INTEGRATION_SCOPE ?? "all";
  if (scope === "linux-cross") {
    await buildLinuxCrossPlatform(root);
    return;
  }
  if (scope !== "all" && scope !== "linux-native") {
    throw new CliError("The Linux packaging integration scope is invalid.", 64);
  }
  const arch = process.arch;
  const portable = targetFor("portable", "linux", "tar.gz", arch);
  const appImage = targetFor("installer", "linux", "appimage", arch);
  const deb = targetFor("installer", "linux", "deb", arch);
  const cli = targetFor("cli", "linux", "tar.gz", arch);
  await preflightPackagingToolchain(portable);
  await preflightPackagingToolchain(appImage);
  await preflightPackagingToolchain(deb);
  await preflightPackagingToolchain(cli);

  const source = join(root, "integration.c");
  const binary = join(root, "integration-native");
  await writeFile(source, cProgram("native-linux-integration"), "utf8");
  await runCommand("cc", ["-O2", source, "-o", binary], { timeoutMs: 120_000 });
  const binaryOutput = await runCommand(binary, []);
  if (!binaryOutput.toString("utf8").includes("native-linux-integration")) {
    throw new CliError("The Linux integration executable did not run.", 66);
  }

  const app = join(root, "portable-app");
  const other = join(root, "portable-other");
  await mkdir(app);
  await mkdir(other);
  await copyFile(binary, join(app, resolvePackagingNames(portable).executable));
  await writeFile(join(other, "LICENSE.txt"), "Packaging integration license.\n", "utf8");
  const launcher = join(root, resolvePackagingNames(portable).launcher);
  await writeExecutable(
    launcher,
    '#!/bin/sh\nHERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HERE/App/' +
      resolvePackagingNames(portable).executable +
      '" "$@"\n'
  );
  const portableAsset = assetPath(root, portable);
  await archivePortable(portable, { app, other, launcher, output: portableAsset });
  await verifyNative(portable, portableAsset);
  await extractAndRunPortable(
    portable,
    portableAsset,
    join(root, `relocated-linux-${arch}-迁移 package`),
    resolvePackagingNames(portable).launcher
  );

  const appDir = join(root, "Integration.AppDir");
  await mkdir(join(appDir, "usr", "bin"), { recursive: true });
  await copyFile(binary, join(appDir, "usr", "bin", "Integration"));
  await writeExecutable(
    join(appDir, "AppRun"),
    '#!/bin/sh\nHERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HERE/usr/bin/Integration" "$@"\n'
  );
  await writeFile(
    join(appDir, "integration.desktop"),
    "[Desktop Entry]\nName=Integration\nExec=Integration\nIcon=integration\nType=Application\nCategories=Utility;\n",
    "utf8"
  );
  await writeFile(
    join(appDir, "integration.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>\n',
    "utf8"
  );
  await copyFile(join(appDir, "integration.svg"), join(appDir, ".DirIcon"));
  const appImageAsset = assetPath(root, appImage);
  const appImageTool = process.env.APPIMAGETOOL_PATH;
  const appImageRuntime = process.env.APPIMAGETOOL_RUNTIME_FILE;
  if (!appImageTool || !appImageRuntime) {
    throw new CliError("Pinned AppImage toolchain variables are missing.", 69);
  }
  const outputArch = nativeToolArchitectureValues("linux", arch)[0];
  await runCommand(
    appImageTool,
    ["--no-appstream", "--runtime-file", appImageRuntime, appDir, appImageAsset],
    {
      timeoutMs: 180_000,
      maxBuffer: 1_000_000,
      env: {
        ...process.env,
        ARCH: outputArch,
        APPIMAGE_EXTRACT_AND_RUN: "1",
        APPIMAGETOOL_RUNTIME_FILE: appImageRuntime,
      },
    }
  );
  await verifyNative(appImage, appImageAsset);
  const appImageRun = await runCommand(appImageAsset, [], {
    timeoutMs: 30_000,
    env: { ...process.env, APPIMAGE_EXTRACT_AND_RUN: "1" },
  });
  if (!appImageRun.toString("utf8").includes("native-linux-integration")) {
    throw new CliError("The generated AppImage did not launch its native application.", 66);
  }

  const debRoot = join(root, "deb-root");
  const debControl = join(debRoot, "DEBIAN");
  const debBinary = join(debRoot, "usr", "bin", "Integration");
  await mkdir(debControl, { recursive: true });
  await mkdir(join(debRoot, "usr", "bin"), { recursive: true });
  await copyFile(binary, debBinary);
  await chmod(debBinary, 0o755);
  const debArch = nativeArchitectureValues("deb", arch)[0];
  await writeFile(
    join(debControl, "control"),
    `Package: packaging-integration\nVersion: 1.0.0\nArchitecture: ${debArch}\nDescription: Native packaging integration test\n`,
    "utf8"
  );
  const debAsset = assetPath(root, deb);
  await runCommand("dpkg-deb", ["--build", "--root-owner-group", debRoot, debAsset], {
    timeoutMs: 120_000,
  });
  await verifyNative(deb, debAsset);
  const debExtract = join(root, "deb-extract");
  await mkdir(debExtract);
  await runCommand("dpkg-deb", ["--extract", debAsset, debExtract]);
  const installedDebOutput = await runCommand(join(debExtract, "usr", "bin", "Integration"), []);
  if (!installedDebOutput.toString("utf8").includes("native-linux-integration")) {
    throw new CliError("The extracted DEB executable did not run.", 66);
  }

  const cliRoot = join(root, "linux-cli");
  await mkdir(cliRoot);
  await copyFile(binary, join(cliRoot, resolvePackagingNames(cli).executable));
  await chmod(join(cliRoot, resolvePackagingNames(cli).executable), 0o755);
  const cliAsset = assetPath(root, cli);
  await createReleaseArchive("tar.gz", cliAsset, [resolvePackagingNames(cli).executable], cliRoot);
  await verifyNative(cli, cliAsset);
  if (scope === "linux-native") return;
  await buildLinuxCrossPlatform(root);
}

async function buildLinuxCrossPlatform(root: string): Promise<void> {
  await buildAndroid(root);
  await buildTgz(root);
  await buildOci(root);

  const workerRoot = join(root, "worker");
  await mkdir(workerRoot);
  await writeFile(join(workerRoot, "worker.js"), "export const isIntegration = true;\n", "utf8");
  const worker = targetFor("worker", "any", "tar.gz", "any");
  const workerAsset = assetPath(root, worker);
  await createReleaseArchive("tar.gz", workerAsset, ["worker.js"], workerRoot);
  await verifyNative(worker, workerAsset);
}

async function buildAndroid(root: string): Promise<void> {
  const apkTargets = targetsFor("installer", "android", "apk");
  const aabTargets = targetsFor("installer", "android", "aab");
  for (const target of apkTargets) await preflightPackagingToolchain(target);
  for (const target of aabTargets) await preflightPackagingToolchain(target);

  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!sdk) throw new CliError("Android SDK root is unavailable to the integration build.", 69);
  const ndkRoot = join(sdk, "ndk");
  const ndkVersions = await readdir(ndkRoot).catch(() => []);
  const ndkVersion =
    basename(process.env.ANDROID_NDK_HOME ?? process.env.ANDROID_NDK_ROOT ?? "") ||
    ndkVersions.sort().at(-1);
  if (!ndkVersion) throw new CliError("Android NDK is unavailable to the integration build.", 69);

  const project = join(root, "android-project");
  const app = join(project, "app");
  const javaRoot = join(app, "src", "main", "java", "org", "fongap", "packagingintegration");
  const nativeRoot = join(app, "src", "main", "cpp");
  await mkdir(javaRoot, { recursive: true });
  await mkdir(nativeRoot, { recursive: true });
  await writeFile(
    join(project, "settings.gradle"),
    "pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }\ndependencyResolutionManagement { repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS); repositories { google(); mavenCentral() } }\nrootProject.name = 'PackagingIntegration'\ninclude ':app'\n",
    "utf8"
  );
  const androidFlavors = apkTargets
    .map((target) => {
      const filters = nativeToolArchitectureValues("android", target.arch)
        .map((abi) => `'${abi}'`)
        .join(", ");
      return `    ${target.arch} { dimension 'abi'; ndk { abiFilters ${filters} } }`;
    })
    .join("\n");
  await writeFile(
    join(app, "build.gradle"),
    `plugins { id 'com.android.application' version '8.8.2' }\nandroid {\n  namespace 'org.fongap.packagingintegration'\n  compileSdk 35\n  ndkVersion '${ndkVersion}'\n  defaultConfig { applicationId 'org.fongap.packagingintegration'; minSdk 23; targetSdk 35; versionCode 1; versionName '1.0' }\n  flavorDimensions += 'abi'\n  productFlavors {\n${androidFlavors}\n  }\n  externalNativeBuild { cmake { path file('src/main/cpp/CMakeLists.txt') } }\n}\n`,
    "utf8"
  );
  await writeFile(
    join(app, "src", "main", "AndroidManifest.xml"),
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application android:label="Packaging Integration"><activity android:name=".MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/><category android:name="android.intent.category.LAUNCHER"/></intent-filter></activity></application></manifest>\n',
    "utf8"
  );
  await writeFile(
    join(javaRoot, "MainActivity.java"),
    'package org.fongap.packagingintegration;\nimport android.app.Activity;\nimport android.os.Bundle;\nimport android.widget.TextView;\npublic final class MainActivity extends Activity { static { System.loadLibrary("integration"); } @Override protected void onCreate(Bundle state) { super.onCreate(state); TextView view = new TextView(this); view.setText("Native packaging integration"); setContentView(view); } }\n',
    "utf8"
  );
  await writeFile(
    join(nativeRoot, "CMakeLists.txt"),
    "cmake_minimum_required(VERSION 3.22.1)\nproject(packaging_integration C)\nadd_library(integration SHARED integration.c)\n",
    "utf8"
  );
  await writeFile(
    join(nativeRoot, "integration.c"),
    "#include <jni.h>\nJNIEXPORT jint JNICALL JNI_OnLoad(JavaVM *vm, void *reserved) { (void)vm; (void)reserved; return JNI_VERSION_1_6; }\n",
    "utf8"
  );
  const variantTasks = apkTargets.flatMap((target) => {
    const taskArch = `${target.arch[0]?.toUpperCase()}${target.arch.slice(1)}`;
    return [`:app:assemble${taskArch}Debug`, `:app:bundle${taskArch}Debug`];
  });
  await retryTransientOperation(() =>
    runCommand("gradle", ["--no-daemon", "--stacktrace", ...variantTasks], {
      cwd: project,
      timeoutMs: 1_200_000,
      maxBuffer: 25 * 1024 * 1024,
    })
  );

  const findByVariant = async (
    directory: string,
    extension: string,
    arch: string
  ): Promise<string> => {
    const matches: string[] = [];
    const visit = async (path: string): Promise<void> => {
      for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await visit(child);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(extension))
          matches.push(child);
      }
    };
    await visit(directory);
    const variant = matches.filter((path) =>
      basename(path).toLowerCase().includes(arch.toLowerCase())
    );
    if (variant.length !== 1) {
      throw new CliError(
        `Android build did not produce exactly one ${arch} ${extension} artifact.`,
        66
      );
    }
    return variant[0] as string;
  };

  for (const target of apkTargets) {
    const built = await findByVariant(join(app, "build", "outputs", "apk"), ".apk", target.arch);
    const asset = assetPath(root, target);
    await copyFile(built, asset);
    await verifyNative(target, asset);
  }
  for (const target of aabTargets) {
    const built = await findByVariant(join(app, "build", "outputs", "bundle"), ".aab", target.arch);
    const asset = assetPath(root, target);
    await copyFile(built, asset);
    await verifyNative(target, asset);
  }
}

async function buildTgz(root: string): Promise<void> {
  const npmTarget = targetFor("npm", "any", "tgz", "any");
  await preflightPackagingToolchain(npmTarget);
  const packageRoot = join(root, "npm-package");
  await mkdir(packageRoot);
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify(
      {
        name: "packaging-integration",
        version: "1.0.0",
        main: "index.cjs",
        exports: "./index.cjs",
      },
      null,
      2
    ),
    "utf8"
  );
  await writeFile(join(packageRoot, "index.cjs"), "module.exports = { answer: 42 };\n", "utf8");
  const packed = await runCommand("npm", ["pack", "--ignore-scripts", "--json"], {
    cwd: packageRoot,
    timeoutMs: 60_000,
  });
  const result = JSON.parse(packed.toString("utf8")) as Array<{ filename?: string }>;
  const packedFile = result[0]?.filename;
  if (result.length !== 1 || !packedFile)
    throw new CliError("npm pack did not produce a TGZ integration artifact.", 66);
  const asset = assetPath(root, npmTarget);
  await copyFile(join(packageRoot, packedFile), asset);
  await verifyNative(npmTarget, asset);
  const pluginTarget = targetFor("plugin", "any", "tgz", "any");
  await verifyNative(pluginTarget, asset);

  const consumer = join(root, "npm-consumer");
  await mkdir(consumer);
  await runCommand(
    "npm",
    ["install", "--prefix", consumer, "--ignore-scripts", "--no-audit", "--no-fund", asset],
    {
      timeoutMs: 120_000,
    }
  );
  const loaded = await runCommand(
    "node",
    ["-e", "process.stdout.write(String(require('packaging-integration').answer))"],
    {
      cwd: consumer,
    }
  );
  if (loaded.toString("utf8") !== "42")
    throw new CliError("Installed TGZ package did not resolve its declared entry point.", 66);
}

async function buildOci(root: string): Promise<void> {
  const targets = targetsFor("container", "linux", "oci");
  const builder = `aw-packaging-integration-${process.pid}`;
  await runCommand("docker", [
    "buildx",
    "create",
    "--name",
    builder,
    "--driver",
    "docker-container",
    "--use",
  ]);
  try {
    await runCommand("docker", ["buildx", "inspect", builder, "--bootstrap"], {
      timeoutMs: 180_000,
    });
    for (const target of targets) await preflightPackagingToolchain(target);
    const context = join(root, "oci-context");
    await mkdir(context);
    await writeFile(join(context, "payload.txt"), "real OCI integration layer\n", "utf8");
    await writeFile(
      join(context, "Dockerfile"),
      "FROM scratch\nCOPY payload.txt /payload.txt\n",
      "utf8"
    );
    for (const target of targets) {
      const platforms = nativeToolArchitectureValues("oci", target.arch);
      const asset = assetPath(root, target);
      await runCommand(
        "docker",
        [
          "buildx",
          "build",
          "--builder",
          builder,
          "--platform",
          platforms.join(","),
          "--provenance=false",
          "--sbom=false",
          "--output",
          `type=oci,dest=${asset}`,
          "--file",
          join(context, "Dockerfile"),
          context,
        ],
        { timeoutMs: 600_000, maxBuffer: 10 * 1024 * 1024 }
      );
      await verifyNative(target, asset);
    }
  } finally {
    await runCommand("docker", ["buildx", "rm", "--force", builder], { timeoutMs: 60_000 }).catch(
      () => undefined
    );
  }
}

async function buildWindows(root: string): Promise<void> {
  assertRunnerArchitecture();
  const arch = process.arch;
  const portable = targetFor("portable", "windows", "zip", arch);
  const installer = targetFor("installer", "windows", "exe", arch);
  const cli = targetFor("cli", "windows", "zip", arch);
  await preflightPackagingToolchain(portable);
  await preflightPackagingToolchain(installer, ["dotnet"]);

  const project = join(root, "windows-app");
  const published = join(root, "windows-publish");
  const runtimeIdentifier = nativeToolArchitectureValues("windows", arch)[0];
  if (!runtimeIdentifier)
    throw new CliError("Windows runtime identifier is absent from the packaging contract.", 65);
  await runCommand("dotnet", ["new", "console", "--no-restore", "--output", project], {
    timeoutMs: 60_000,
  });
  await writeFile(
    join(project, "Program.cs"),
    'Console.WriteLine("native-windows-integration");\n',
    "utf8"
  );
  await runCommand(
    "dotnet",
    [
      "publish",
      join(project, "windows-app.csproj"),
      "--configuration",
      "Release",
      "--runtime",
      runtimeIdentifier,
      "--self-contained",
      "true",
      "-p:PublishSingleFile=true",
      "-p:IncludeNativeLibrariesForSelfExtract=true",
      "--output",
      published,
    ],
    { timeoutMs: 600_000, maxBuffer: 10 * 1024 * 1024 }
  );
  const binary = join(published, "windows-app.exe");
  const executableCandidates = (await readdir(published)).filter((name) =>
    name.toLowerCase().endsWith(".exe")
  );
  const appBinary =
    executableCandidates.map((name) => join(published, name)).find((name) => name === binary) ??
    join(published, executableCandidates[0] ?? "");
  if (!executableCandidates.length)
    throw new CliError("Windows native publish did not produce an executable.", 66);
  const runOutput = await runCommand(appBinary, []);
  if (!runOutput.toString("utf8").includes("native-windows-integration")) {
    throw new CliError("The Windows integration executable did not run.", 66);
  }

  const app = join(root, "portable-app");
  const other = join(root, "portable-other");
  await mkdir(app);
  await mkdir(other);
  await copyFile(appBinary, join(app, resolvePackagingNames(portable).executable));
  await writeFile(join(other, "LICENSE.txt"), "Packaging integration license.\n", "utf8");
  const launcher = join(root, resolvePackagingNames(portable).launcher);
  await copyFile(appBinary, launcher);
  const portableAsset = assetPath(root, portable);
  await archivePortable(portable, {
    app,
    other,
    launcher,
    output: portableAsset,
  });
  await verifyNative(portable, portableAsset);
  await extractAndRunPortable(
    portable,
    portableAsset,
    join(root, `relocated-windows-${arch}-迁移 package`),
    resolvePackagingNames(portable).launcher
  );

  const cliRoot = join(root, "windows-cli");
  await mkdir(cliRoot);
  await copyFile(appBinary, join(cliRoot, resolvePackagingNames(cli).executable));
  const cliAsset = assetPath(root, cli);
  await createReleaseArchive("zip", cliAsset, [resolvePackagingNames(cli).executable], cliRoot);
  await verifyNative(cli, cliAsset);

  const installerProject = join(root, "windows-installer");
  const installerPayload = join(installerProject, "Payload");
  await runCommand("dotnet", ["new", "console", "--no-restore", "--output", installerProject], {
    timeoutMs: 60_000,
  });
  await mkdir(installerPayload);
  await copyFile(appBinary, join(installerPayload, "Integration.exe"));
  const projectFile = join(installerProject, "windows-installer.csproj");
  const projectContents = await readFile(projectFile, "utf8");
  if (!projectContents.includes("</Project>")) {
    throw new CliError("The generated Windows installer project is invalid.", 66);
  }
  const embeddedPayload =
    '<ItemGroup><EmbeddedResource Include="Payload\\Integration.exe" LogicalName="PackagingIntegration.Payload.Integration.exe" /></ItemGroup>\n';
  await writeFile(
    projectFile,
    projectContents.replace("</Project>", `${embeddedPayload}</Project>`),
    "utf8"
  );
  await writeFile(
    join(installerProject, "Program.cs"),
    [
      "using System.Reflection;",
      'var installRoot = Environment.GetEnvironmentVariable("PACKAGING_INSTALL_TEST_ROOT");',
      "if (string.IsNullOrWhiteSpace(installRoot)) return 2;",
      "Directory.CreateDirectory(installRoot);",
      'using var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("PackagingIntegration.Payload.Integration.exe");',
      "if (payload is null) return 3;",
      'using var installed = File.Create(Path.Combine(installRoot, "Integration.exe"));',
      "payload.CopyTo(installed);",
      "return 0;",
      "",
    ].join("\n"),
    "utf8"
  );
  const installerPublished = join(root, "windows-installer-publish");
  await runCommand(
    "dotnet",
    [
      "publish",
      projectFile,
      "--configuration",
      "Release",
      "--runtime",
      runtimeIdentifier,
      "--self-contained",
      "true",
      "-p:PublishSingleFile=true",
      "-p:IncludeNativeLibrariesForSelfExtract=true",
      "--output",
      installerPublished,
    ],
    { timeoutMs: 600_000, maxBuffer: 10 * 1024 * 1024 }
  );
  const installerAsset = assetPath(root, installer);
  await copyFile(join(installerPublished, "windows-installer.exe"), installerAsset);
  await verifyNative(installer, installerAsset);
  const installRoot = join(root, "installed-app 迁移");
  const installerEnv = { ...process.env, PACKAGING_INSTALL_TEST_ROOT: installRoot };
  await runCommand(installerAsset, [], { timeoutMs: 120_000, env: installerEnv });
  const installed = join(installRoot, "Integration.exe");
  const installOutput = await runCommand(installed, []);
  if (!installOutput.toString("utf8").includes("native-windows-integration")) {
    throw new CliError("The Windows EXE installer did not install a runnable application.", 66);
  }
}

function darwinArchitectureFlags(arch: string): string[] {
  return nativeToolArchitectureValues("macos", arch).flatMap((value) => ["-arch", value]);
}

function macAppInfo(): string {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Integration</string><key>CFBundleIdentifier</key><string>org.fongap.packagingintegration</string><key>CFBundleName</key><string>Integration</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string></dict></plist>\n';
}

async function buildMacApp(root: string, arch: string): Promise<string> {
  const appBundle = join(root, `macos-${arch}`, "Integration.app");
  const contents = join(appBundle, "Contents");
  const executableDirectory = join(contents, "MacOS");
  await mkdir(executableDirectory, { recursive: true });
  await writeFile(join(root, "integration-macos.c"), cProgram("native-macos-integration"), "utf8");
  await runCommand(
    "xcrun",
    [
      "--sdk",
      "macosx",
      "clang",
      ...darwinArchitectureFlags(arch),
      "-mmacosx-version-min=12.0",
      join(root, "integration-macos.c"),
      "-o",
      join(executableDirectory, "Integration"),
    ],
    { timeoutMs: 120_000 }
  );
  await chmod(join(executableDirectory, "Integration"), 0o755);
  await writeFile(join(contents, "Info.plist"), macAppInfo(), "utf8");
  return appBundle;
}

async function verifyMountedMacArchitecture(
  executable: string,
  target: PackagingTarget
): Promise<void> {
  const output = await runCommand("xcrun", ["lipo", "-archs", executable], {
    timeoutMs: 60_000,
    maxBuffer: 16_384,
  });
  const actual = output.toString("utf8").trim().split(/\s+/).filter(Boolean).sort();
  const expected = [...nativeToolArchitectureValues("macos", target.arch)].sort();
  if (actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) {
    throw new CliError(
      `Mounted DMG executable architecture is ${actual.join(", ") || "missing"}, expected ${expected.join(", ")}.`,
      66
    );
  }
}

async function buildMac(root: string): Promise<void> {
  assertRunnerArchitecture();
  const runnerArch = process.arch;
  if (!nativeToolArchitectureValues("macos", runnerArch)[0]) {
    throw new CliError("macOS runner architecture is not in the contract.", 65);
  }
  const {
    portable: portableTargets,
    dmg: dmgTargets,
    cli: cliTargets,
    ipa: ipaTarget,
  } = applePackagingTargets();
  await preflightPackagingToolchain(portableTargets[0] as PackagingTarget);
  await preflightPackagingToolchain(dmgTargets[0] as PackagingTarget);
  await preflightPackagingToolchain(ipaTarget);

  const appBundles = new Map<string, string>();
  for (const target of portableTargets) {
    const appBundle = await buildMacApp(root, target.arch);
    appBundles.set(target.arch, appBundle);
    const app = join(root, `portable-app-${target.arch}`);
    const other = join(root, `portable-other-${target.arch}`);
    await mkdir(app);
    await mkdir(other);
    await copyFile(
      join(appBundle, "Contents", "MacOS", "Integration"),
      join(app, resolvePackagingNames(target).executable)
    );
    await writeFile(join(other, "LICENSE.txt"), "Packaging integration license.\n", "utf8");
    const portableAsset = assetPath(root, target);
    await archivePortable(target, {
      app,
      other,
      launcher: appBundle,
      output: portableAsset,
    });
    await verifyNative(target, portableAsset);
    await extractAndRunPortable(
      target,
      portableAsset,
      join(root, `relocated-macos-${target.arch}-迁移 package`),
      join(resolvePackagingNames(target).launcher, "Contents", "MacOS", "Integration"),
      runnerExecutesTarget("macos", runnerArch, target.arch)
    );
  }

  for (const target of dmgTargets) {
    const appBundle = appBundles.get(target.arch);
    if (!appBundle)
      throw new CliError(`macOS application fixture is missing for ${target.arch}.`, 66);
    const imageSource = join(root, `dmg-source-${target.arch}`);
    await mkdir(imageSource);
    await cp(appBundle, join(imageSource, "Integration.app"), { recursive: true });
    const image = assetPath(root, target);
    await runCommand(
      "hdiutil",
      [
        "create",
        "-srcfolder",
        imageSource,
        "-format",
        "UDZO",
        "-volname",
        "Integration",
        "-ov",
        image,
      ],
      {
        timeoutMs: 180_000,
      }
    );
    await verifyNative(target, image);
    const mount = join(root, `dmg-mount-${target.arch}`);
    await mkdir(mount);
    try {
      await runCommand(
        "hdiutil",
        ["attach", image, "-readonly", "-nobrowse", "-mountpoint", mount],
        { timeoutMs: 120_000 }
      );
      if (!(await readdir(mount)).includes("Integration.app")) {
        throw new CliError("Mounted DMG does not contain the generated native application.", 66);
      }
      const executable = join(mount, "Integration.app", "Contents", "MacOS", "Integration");
      await verifyMountedMacArchitecture(executable, target);
      if (runnerExecutesTarget("macos", runnerArch, target.arch)) {
        const launched = await runCommand(executable, [], { cwd: root, timeoutMs: 30_000 });
        if (!launched.toString("utf8").includes("native-macos-integration")) {
          throw new CliError("The mounted DMG application did not run.", 66);
        }
      } else {
        process.stdout.write(
          `Verified mounted DMG layout and architecture for cross-compiled macos-${target.arch} without executing it on ${runnerArch}.\n`
        );
      }
    } finally {
      await runCommand("hdiutil", ["detach", mount], { timeoutMs: 120_000 }).catch(() => undefined);
    }
  }

  for (const target of cliTargets) {
    const appBundle = appBundles.get(target.arch);
    if (!appBundle) throw new CliError(`macOS CLI fixture is missing for ${target.arch}.`, 66);
    const cliRoot = join(root, `macos-cli-${target.arch}`);
    await mkdir(cliRoot);
    await copyFile(
      join(appBundle, "Contents", "MacOS", "Integration"),
      join(cliRoot, resolvePackagingNames(target).executable)
    );
    await chmod(join(cliRoot, resolvePackagingNames(target).executable), 0o755);
    const cliAsset = assetPath(root, target);
    await createReleaseArchive(
      "tar.gz",
      cliAsset,
      [resolvePackagingNames(target).executable],
      cliRoot
    );
    await verifyNative(target, cliAsset);
  }

  await buildIpa(root, ipaTarget);
}

async function buildIpa(root: string, target: PackagingTarget): Promise<void> {
  const payload = join(root, "ios-payload", "Payload", "Integration.app");
  const executableDirectory = payload;
  await mkdir(executableDirectory, { recursive: true });
  const source = join(root, "integration-ios.m");
  await writeFile(
    source,
    "#import <UIKit/UIKit.h>\n@interface IntegrationAppDelegate : UIResponder <UIApplicationDelegate>\n@end\n@implementation IntegrationAppDelegate\n@end\nint main(int argc, char *argv[]) { @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass([IntegrationAppDelegate class])); } }\n",
    "utf8"
  );
  await runCommand(
    "xcrun",
    [
      "--sdk",
      "iphoneos",
      "clang",
      "-arch",
      nativeToolArchitectureValues("ios", "arm64")[0] as string,
      "-miphoneos-version-min=13.0",
      "-fobjc-arc",
      "-isysroot",
      (await runCommand("xcrun", ["--sdk", "iphoneos", "--show-sdk-path"])).toString("utf8").trim(),
      "-framework",
      "UIKit",
      source,
      "-o",
      join(executableDirectory, "Integration"),
    ],
    { timeoutMs: 180_000 }
  );
  const info =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Integration</string><key>CFBundleIdentifier</key><string>org.fongap.packagingintegration.ios</string><key>CFBundleName</key><string>Integration</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>MinimumOSVersion</key><string>13.0</string><key>UIDeviceFamily</key><array><integer>1</integer><integer>2</integer></array></dict></plist>\n';
  await writeFile(join(payload, "Info.plist"), info, "utf8");
  const asset = assetPath(root, target);
  await runCommand("zip", ["-q", "-r", asset, "Payload"], {
    cwd: join(root, "ios-payload"),
    timeoutMs: 120_000,
  });
  await verifyNative(target, asset);
}

async function buildIntegration(): Promise<void> {
  const base = process.env.RUNNER_TEMP || tmpdir();
  const root = await mkdtemp(join(base, "aw-packaging-integration-"));
  try {
    if (process.platform === "win32") await buildWindows(root);
    else if (process.platform === "darwin") await buildMac(root);
    else if (process.platform === "linux") await buildLinux(root);
    else throw new CliError(`Unsupported packaging integration runner: ${process.platform}.`, 69);
    process.stdout.write("Real native packaging integration checks passed for this runner.\n");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

if (isMain(import.meta.url)) buildIntegration().catch(handleError);
