import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseExecutionManifest } from "./execution-contract.ts";
import {
  getGithubJson,
  getJsonString,
  githubExists,
  isGithubMissing,
  isJsonRecord,
} from "./github-api.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const refPattern = /^(?:[0-9a-f]{40}|[A-Za-z0-9._/-]+)$/;
const shardPattern = /^[a-z][a-z0-9-]{0,31}$/;
const maxLinuxShards = 8;

// The value the workflow uses when the trusted manifest declares no shards: one Linux job that
// runs the whole project script without a shard argument.
export const unshardedLinuxCi = "all";

// A centrally reviewed allowlist: repository-owned test scripts cannot authorize
// publication of even numeric diagnostics from their private Windows logs.
export function allowPrivateWindowsNumericDiagnostic(
  policyValue: unknown,
  repository: string,
  isPrivate: boolean
): boolean {
  if (
    !isJsonRecord(policyValue) ||
    policyValue.schema_version !== 1 ||
    Object.keys(policyValue).some(
      (key) => key !== "schema_version" && key !== "private_windows_numeric_diagnostics"
    ) ||
    !Array.isArray(policyValue.private_windows_numeric_diagnostics)
  ) {
    throw new CliError("Central CI diagnostic policy is invalid.", 65);
  }
  const allowed = policyValue.private_windows_numeric_diagnostics as unknown[];
  const names = new Set<string>();
  for (const name of allowed) {
    if (typeof name !== "string" || !repositoryPattern.test(name) || names.has(name)) {
      throw new CliError("Central CI diagnostic repository allowlist is invalid.", 65);
    }
    names.add(name);
  }
  return isPrivate && names.has(repository);
}

type WindowsRootName = "target_root" | "control_root" | "central_root";

export type WindowsCommandRoots = Record<WindowsRootName, string>;

export type ResolvedWindowsCommand = {
  command: string[];
  script_path: string;
  script_root: WindowsRootName;
  script_relative: string;
  script_index: number;
};

const windowsRootNames: WindowsRootName[] = ["target_root", "control_root", "central_root"];

function parseWindowsRootPath(value: string): { root: WindowsRootName; relativePath: string } {
  const root = windowsRootNames.find((name) => value.startsWith(`{${name}}/`));
  if (!root) {
    throw new CliError("Trusted Windows CI script path must use an approved repository root.", 65);
  }
  const relativePath = value.slice(root.length + 3);
  const segments = relativePath.split("/");
  if (
    relativePath.includes(String.fromCharCode(92)) ||
    relativePath.includes(String.fromCharCode(0)) ||
    relativePath.includes("{") ||
    relativePath.includes("}") ||
    /^[A-Za-z]:/.test(relativePath) ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new CliError("Trusted Windows CI path is unsafe.", 65);
  }
  return { root, relativePath };
}

function hasSupportedWindowsScriptExtension(executable: string, relativePath: string): boolean {
  const lowerPath = relativePath.toLowerCase();
  if (executable === "pwsh") {
    return lowerPath.endsWith(".ps1");
  }
  return (
    executable === "node" &&
    [".mjs", ".cjs", ".js", ".ts"].some((extension) => lowerPath.endsWith(extension))
  );
}

function isPathWithinRoot(rootPath: string, candidatePath: string): boolean {
  const pathFromRoot = relative(rootPath, candidatePath);
  return (
    pathFromRoot !== "" &&
    pathFromRoot !== ".." &&
    !pathFromRoot.startsWith(`..${sep}`) &&
    !isAbsolute(pathFromRoot)
  );
}

function resolveRootedPath(
  reference: { root: WindowsRootName; relativePath: string },
  roots: WindowsCommandRoots
): string {
  const rootPath = resolve(roots[reference.root]);
  const resolvedPath = resolve(rootPath, ...reference.relativePath.split("/"));
  if (!isPathWithinRoot(rootPath, resolvedPath)) {
    throw new CliError("Trusted Windows CI path escapes its approved root.", 65);
  }
  return resolvedPath;
}

function resolveWindowsArgument(value: string, roots: WindowsCommandRoots): string {
  const exactRoot = windowsRootNames.find((name) => value === `{${name}}`);
  if (exactRoot) {
    return resolve(roots[exactRoot]);
  }
  if (windowsRootNames.some((name) => value.startsWith(`{${name}}/`))) {
    return resolveRootedPath(parseWindowsRootPath(value), roots);
  }
  if (value.includes("{") || value.includes("}")) {
    throw new CliError("Trusted Windows CI command contains an unsupported placeholder.", 65);
  }
  return value;
}

function trustedWindowsJob(
  manifestValue: unknown
): { command: string[]; scriptIndex: number } | undefined {
  if (manifestValue === undefined) {
    return undefined;
  }
  const jobs = parseExecutionManifest(manifestValue).operations.ci?.jobs ?? [];
  const windowsJobs = jobs.filter((job) => job.id === "windows");
  if (windowsJobs.length > 1) {
    throw new CliError("Trusted Windows CI manifest declares duplicate Windows jobs.", 65);
  }
  const job = windowsJobs[0];
  if (!job) {
    return undefined;
  }
  if (!job.runner_profile.startsWith("windows-")) {
    throw new CliError("Trusted Windows CI job must use a Windows runner profile.", 65);
  }

  const command = job.command;
  let scriptIndex: number;
  if (command[0] === "pwsh") {
    const fileIndex = command.indexOf("-File");
    if (
      (fileIndex !== 1 && !(fileIndex === 2 && command[1] === "-NoProfile")) ||
      command.indexOf("-File", fileIndex + 1) !== -1
    ) {
      throw new CliError(
        "Trusted Windows CI PowerShell command must use a supported -File form.",
        65
      );
    }
    scriptIndex = fileIndex + 1;
  } else if (command[0] === "node") {
    scriptIndex = 1;
  } else {
    throw new CliError("Trusted Windows CI command must use pwsh or node.", 65);
  }

  const scriptReference = command[scriptIndex];
  if (typeof scriptReference !== "string") {
    throw new CliError("Trusted Windows CI command is missing its script path.", 65);
  }
  const parsedScript = parseWindowsRootPath(scriptReference);
  if (!hasSupportedWindowsScriptExtension(command[0], parsedScript.relativePath)) {
    throw new CliError("Trusted Windows CI script extension is unsupported.", 65);
  }
  if (
    !command.some(
      (argument) => argument === "{target_root}" || argument.startsWith("{target_root}/")
    )
  ) {
    throw new CliError("Trusted Windows CI command must receive the target root.", 65);
  }
  return { command, scriptIndex };
}

export function declaresWindowsJob(manifestValue: unknown): boolean {
  return trustedWindowsJob(manifestValue) !== undefined;
}

export function resolveWindowsCommand(
  manifestValue: unknown,
  roots: WindowsCommandRoots
): ResolvedWindowsCommand {
  for (const rootName of windowsRootNames) {
    if (typeof roots[rootName] !== "string" || !isAbsolute(roots[rootName])) {
      throw new CliError(`Trusted Windows CI root is not absolute: ${rootName}.`, 65);
    }
  }

  const declaredJob = trustedWindowsJob(manifestValue);
  const command = declaredJob?.command ?? [
    "pwsh",
    "-NoProfile",
    "-File",
    "{control_root}/.github/scripts/central-ci.ps1",
    "-TargetRoot",
    "{target_root}",
  ];
  const executable = command[0];
  if (typeof executable !== "string") {
    throw new CliError("Trusted Windows CI command is missing its executable.", 65);
  }
  const scriptIndex = declaredJob?.scriptIndex ?? 3;
  const scriptValue = command[scriptIndex];
  if (typeof scriptValue !== "string") {
    throw new CliError("Trusted Windows CI command is missing its script path.", 65);
  }
  const scriptReference = parseWindowsRootPath(scriptValue);
  if (!hasSupportedWindowsScriptExtension(executable, scriptReference.relativePath)) {
    throw new CliError("Trusted Windows CI script extension is unsupported.", 65);
  }
  const scriptPath = resolveRootedPath(scriptReference, roots);
  const resolvedCommand = command.map((argument, index) =>
    index === scriptIndex ? scriptPath : resolveWindowsArgument(argument, roots)
  );

  return {
    command: resolvedCommand,
    script_path: scriptPath,
    script_root: scriptReference.root,
    script_relative: scriptReference.relativePath,
    script_index: scriptIndex,
  };
}

function verifyWindowsCommandFile(
  command: ResolvedWindowsCommand,
  roots: WindowsCommandRoots
): ResolvedWindowsCommand {
  try {
    const rootPath = realpathSync(roots[command.script_root]);
    const scriptPath = realpathSync(command.script_path);
    if (!statSync(scriptPath).isFile() || !isPathWithinRoot(rootPath, scriptPath)) {
      throw new Error("unsafe");
    }
    const resolvedCommand = [...command.command];
    resolvedCommand[command.script_index] = scriptPath;
    return { ...command, command: resolvedCommand, script_path: scriptPath };
  } catch {
    throw new CliError(
      "Trusted Windows CI script is missing or resolves outside its approved root.",
      65
    );
  }
}

export function resolveLinuxShards(manifestValue: unknown): string[] {
  const manifest = parseExecutionManifest(manifestValue);
  const jobs = manifest.operations.ci?.jobs ?? [];
  // The current central dispatcher executes Linux and Windows sandboxes only.
  // Declaring another CI job must never be accepted as evidence that it ran.
  for (const job of jobs) {
    if (job.id !== "linux" && job.id !== "windows") {
      throw new CliError(`CI job "${job.id}" is declared but not scheduled by Central CI.`, 65);
    }
  }
  const hasLinux = jobs.some((item) => item.id === "linux");
  const windowsOnly = jobs.length === 1 && jobs[0]?.id === "windows";
  if (jobs.length > 0 && !hasLinux && !windowsOnly) {
    throw new CliError("CI manifest must declare a Linux job.", 65);
  }
  const job = jobs.find((item) => item.id === "linux");
  // The Linux sandbox still runs the trusted maintenance verifier before it
  // requires a product script, so Windows-only manifests keep that fallback.
  const matrix = job?.matrix;
  if (!matrix) {
    return [unshardedLinuxCi];
  }
  const shards = matrix.shard;
  if (Object.keys(matrix).some((key) => key !== "shard") || !shards) {
    throw new CliError("The Linux CI job matrix supports only the shard key.", 65);
  }
  if (shards.length > maxLinuxShards) {
    throw new CliError(`The Linux CI job declares more than ${maxLinuxShards} shards.`, 65);
  }
  for (const shard of shards) {
    if (!shardPattern.test(shard) || shard === unshardedLinuxCi) {
      throw new CliError(`Invalid Linux CI shard name: ${shard}.`, 65);
    }
  }
  return shards;
}

async function readTrustedManifest(
  repository: string,
  encodedRef: string,
  token: string
): Promise<unknown> {
  let response: unknown;
  try {
    response = await getGithubJson(
      `repos/${repository}/contents/.github/execution-manifest.json?ref=${encodedRef}`,
      token
    );
  } catch (error) {
    if (isGithubMissing(error)) {
      return undefined;
    }
    throw error;
  }
  return parseJson(
    Buffer.from(getJsonString(response, "content"), "base64").toString("utf8"),
    "The trusted Execution Manifest is not valid JSON.",
    65
  );
}

export async function resolveCiCapabilities(
  repository: string,
  controlRef: string,
  token: string,
  isPrivate = false
): Promise<{
  has_windows: boolean;
  linux_shards: string[];
  private_windows_numeric_diagnostic: boolean;
}> {
  if (!repositoryPattern.test(repository)) {
    throw new CliError(`Invalid repository: ${repository}.`, 64);
  }
  if (!controlRef || !refPattern.test(controlRef) || controlRef.includes("..")) {
    throw new CliError("Invalid trusted control ref.", 64);
  }
  if (!token) {
    throw new CliError("AW_CONTROL_TOKEN is required.", 64);
  }

  const ref = encodeURIComponent(controlRef);
  const hasTargetWindowsScript = await githubExists(
    `repos/${repository}/contents/.github/scripts/central-ci.ps1?ref=${ref}`,
    token
  );
  const manifest = await readTrustedManifest(repository, ref, token);
  // Only the manifest read from the pinned target control ref can opt in to Windows CI.
  const declaresWindows = manifest !== undefined && declaresWindowsJob(manifest);
  const hasWindows = hasTargetWindowsScript || declaresWindows;
  const diagnosticPolicy = parseJson(
    await readFile("policies/ci-diagnostics.json", "utf8"),
    "Central CI diagnostic policy is not valid JSON.",
    65
  );
  return {
    has_windows: hasWindows,
    linux_shards: manifest === undefined ? [unshardedLinuxCi] : resolveLinuxShards(manifest),
    private_windows_numeric_diagnostic:
      hasWindows && allowPrivateWindowsNumericDiagnostic(diagnosticPolicy, repository, isPrivate),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "windows-command") {
    if (args.length !== 5 || args.slice(1).some((value) => !value)) {
      throw new CliError(
        "Windows command requires a manifest path, target root, control root, and central root.",
        64
      );
    }
    const [, manifestPath = "", targetRoot = "", controlRoot = "", centralRoot = ""] = args;
    const manifest =
      manifestPath === "-"
        ? undefined
        : parseJson(
            await readFile(manifestPath, "utf8"),
            "Trusted Execution Manifest is not valid JSON.",
            65
          );
    const roots = {
      target_root: targetRoot,
      control_root: controlRoot,
      central_root: centralRoot,
    };
    console.log(
      JSON.stringify(verifyWindowsCommandFile(resolveWindowsCommand(manifest, roots), roots))
    );
    return;
  }

  const [repository = "", controlRef = ""] = args;
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  const visibility = process.env.IS_PRIVATE;
  if (visibility !== "true" && visibility !== "false") {
    throw new CliError("Resolved target visibility must be true or false.", 64);
  }
  const capabilities = await resolveCiCapabilities(
    repository,
    controlRef,
    token,
    visibility === "true"
  );
  await appendLines(process.env.GITHUB_OUTPUT, [
    `has_windows=${capabilities.has_windows}`,
    `linux_shards=${JSON.stringify(capabilities.linux_shards)}`,
    `private_windows_numeric_diagnostic=${capabilities.private_windows_numeric_diagnostic}`,
  ]);
  console.log(JSON.stringify(capabilities));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
