import { readFile } from "node:fs/promises";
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

/**
 * Resolve a Windows script from the central, reviewed test-pack allowlist.
 * A target repository's manifest may opt in, but cannot supply the script.
 */
const windowsTargetBranches = ["main", "dev", "next"];

export function resolveCentralWindowsScript(
  policyValue: unknown,
  repository: string,
  targetBranch = "main"
): string | undefined {
  if (!windowsTargetBranches.includes(targetBranch)) {
    throw new CliError("Central Windows route target branch is invalid.", 65);
  }
  if (
    !isJsonRecord(policyValue) ||
    policyValue.schema_version !== 1 ||
    Object.keys(policyValue).some((key) => key !== "schema_version" && key !== "routes") ||
    !Array.isArray(policyValue.routes)
  ) {
    throw new CliError("Central Windows route policy is invalid.", 65);
  }
  const names = new Set<string>();
  let match: string | undefined;
  for (const raw of policyValue.routes as unknown[]) {
    if (
      !isJsonRecord(raw) ||
      Object.keys(raw).some((key) => !["repository", "script", "branches"].includes(key)) ||
      typeof raw.repository !== "string" ||
      typeof raw.script !== "string" ||
      !repositoryPattern.test(raw.repository) ||
      !/^tests\/packs\/[a-z0-9-]+\/[a-z0-9-]+\.ps1$/.test(raw.script)
    ) {
      throw new CliError("Central Windows route entry is invalid.", 65);
    }
    const branches: unknown = Object.hasOwn(raw, "branches") ? raw.branches : windowsTargetBranches;
    if (!Array.isArray(branches) || branches.length === 0) {
      throw new CliError("Central Windows route branches are invalid.", 65);
    }
    for (const branch of branches as unknown[]) {
      if (typeof branch !== "string" || !windowsTargetBranches.includes(branch)) {
        throw new CliError("Central Windows route branch is invalid.", 65);
      }
      const key = `${raw.repository.toLowerCase()}:${branch}`;
      if (names.has(key)) {
        throw new CliError("Duplicate central Windows route.", 65);
      }
      names.add(key);
      if (raw.repository === repository && branch === targetBranch) match = raw.script;
    }
  }
  return match;
}

export function declaresWindowsJob(manifestValue: unknown): boolean {
  const jobs = parseExecutionManifest(manifestValue).operations.ci?.jobs ?? [];
  return jobs.some((job) => job.id === "windows");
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
  if (jobs.length > 0 && !jobs.some((item) => item.id === "linux")) {
    throw new CliError("CI manifest must declare a Linux job.", 65);
  }
  const job = jobs.find((item) => item.id === "linux");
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
  isPrivate = false,
  targetBranch = "main"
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
  const routePolicy = parseJson(
    await readFile("policies/ci-windows-routes.json", "utf8"),
    "Central Windows route policy is not valid JSON.",
    65
  );
  const centralWindowsScript = resolveCentralWindowsScript(routePolicy, repository, targetBranch);
  // Only an explicit Windows CI declaration on the trusted control ref can
  // enable an allowlisted central suite; untrusted PR content cannot opt in.
  const declaresWindows = manifest !== undefined && declaresWindowsJob(manifest);
  const hasWindows =
    hasTargetWindowsScript || (centralWindowsScript !== undefined && declaresWindows);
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
  if (args[0] === "--route") {
    if (args.length !== 3 || !args[1] || !args[2]) {
      throw new CliError("Windows route requires a repository and target branch.", 64);
    }
    const policy = parseJson(
      await readFile(new URL("../policies/ci-windows-routes.json", import.meta.url), "utf8"),
      "Central Windows route policy is not valid JSON.",
      65
    );
    console.log(
      JSON.stringify({ script: resolveCentralWindowsScript(policy, args[1], args[2]) ?? "" })
    );
    return;
  }
  const [repository = "", controlRef = "", targetBranch = "main"] = args;
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  const visibility = process.env.IS_PRIVATE;
  if (visibility !== "true" && visibility !== "false") {
    throw new CliError("Resolved target visibility must be true or false.", 64);
  }
  const capabilities = await resolveCiCapabilities(
    repository,
    controlRef,
    token,
    visibility === "true",
    targetBranch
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
