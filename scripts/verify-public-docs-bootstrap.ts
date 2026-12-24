import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseExecutionManifest } from "./execution-contract.ts";
import { CliError, runText } from "./runtime-command.ts";
import {
  assertApprovedBridgeTemplate,
  bridgePath,
  type ApprovalEntry,
} from "./verify-bridge-bootstrap.ts";

export const executionManifestPath = ".github/execution-manifest.json";

const documentationPaths = new Set([
  "AGENTS.md",
  "CHANGELOG.md",
  "CLAUDE.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "projects/README.md",
]);

function isDocumentationPath(path: string): boolean {
  return documentationPaths.has(path);
}

function isSafeBootstrapTreePath(path: string): boolean {
  return path === bridgePath || isDocumentationPath(path);
}

export function assertPublicDocsBootstrap(
  basePaths: readonly string[],
  headPaths: readonly string[],
  changedPaths: readonly string[]
): void {
  if (
    !basePaths.includes(bridgePath) ||
    !headPaths.includes(bridgePath) ||
    changedPaths.length === 0 ||
    changedPaths.some((path) => !isDocumentationPath(path)) ||
    [...basePaths, ...headPaths].some((path) => !isSafeBootstrapTreePath(path))
  ) {
    throw new CliError("Trusted documentation bootstrap accepts only documentation in an empty repository.", 65);
  }
}

export function assertPublicExecutionManifestBootstrap(
  basePaths: readonly string[],
  headPaths: readonly string[],
  changedPaths: readonly string[],
  value: unknown
): void {
  const manifest = parseExecutionManifest(value);
  const operationNames = Object.keys(manifest.operations);
  const jobs = manifest.operations.ci?.jobs ?? [];
  const job = jobs[0];
  const command = job?.command ?? [];
  const scriptPath = command[1]?.startsWith("{target_root}/")
    ? command[1].slice("{target_root}/".length)
    : "";
  if (
    !basePaths.includes(bridgePath) ||
    !headPaths.includes(bridgePath) ||
    !headPaths.includes(executionManifestPath) ||
    changedPaths.length !== 1 ||
    changedPaths[0] !== executionManifestPath ||
    basePaths.some((path) => !isSafeBootstrapTreePath(path)) ||
    headPaths.some((path) => path !== executionManifestPath && !isSafeBootstrapTreePath(path)) ||
    operationNames.length !== 1 ||
    operationNames[0] !== "ci" ||
    jobs.length !== 1 ||
    job === undefined ||
    job.id !== "linux" ||
    job.runner_profile !== "linux-standard" ||
    job.capability_requests.length !== 1 ||
    job.capability_requests[0] !== "source.read" ||
    job.working_directory !== undefined ||
    job.matrix !== undefined ||
    (job.depends_on?.length ?? 0) > 0 ||
    (job.artifacts?.length ?? 0) > 0 ||
    command[0] !== "node" ||
    command.length < 2 ||
    !/\.m?js$/.test(scriptPath) ||
    scriptPath.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
    command.slice(2).some((argument) => /[{}]/.test(argument))
  ) {
    throw new CliError(
      "Trusted execution-manifest bootstrap accepts one unprivileged Linux Node.js CI job in an empty repository.",
      65
    );
  }
}

async function treePaths(targetRoot: string, sha: string): Promise<string[]> {
  const output = await runText("git", ["ls-tree", "-r", "--name-only", sha], { cwd: targetRoot });
  return output.split("\n").filter(Boolean);
}

export async function isPublicBootstrapBase(targetRoot: string, base: string): Promise<boolean> {
  if (!/^[a-f0-9]{40}$/.test(base)) return false;
  return (await treePaths(targetRoot, base)).every(isSafeBootstrapTreePath);
}

export async function verifyPublicDocsBootstrap(
  targetRoot: string,
  base: string,
  head: string,
  workerRoot: string
): Promise<void> {
  if (![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))) {
    throw new CliError("Trusted documentation bootstrap requires pinned commits.", 65);
  }
  const [basePaths, headPaths, changed] = await Promise.all([
    treePaths(targetRoot, base),
    treePaths(targetRoot, head),
    runText("git", ["diff", "--no-renames", "--name-only", base, head], { cwd: targetRoot }),
  ]);
  const changedPaths = changed.split("\n").filter(Boolean);
  assertPublicDocsBootstrap(basePaths, headPaths, changedPaths);

  await verifyApprovedBridge(targetRoot, head, workerRoot);
}

export async function verifyPublicExecutionManifestBootstrap(
  targetRoot: string,
  base: string,
  head: string,
  workerRoot: string
): Promise<void> {
  if (![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha))) {
    throw new CliError("Trusted execution-manifest bootstrap requires pinned commits.", 65);
  }
  const [basePaths, headPaths, changed] = await Promise.all([
    treePaths(targetRoot, base),
    treePaths(targetRoot, head),
    runText("git", ["diff", "--no-renames", "--name-only", base, head], { cwd: targetRoot }),
  ]);
  const changedPaths = changed.split("\n").filter(Boolean);
  const candidate = await runText("git", ["show", `${head}:${executionManifestPath}`], {
    cwd: targetRoot,
  });
  if (Buffer.byteLength(candidate, "utf8") > 64 * 1024) {
    throw new CliError("Trusted execution-manifest bootstrap file is larger than 64 KiB.", 65);
  }
  let value: unknown;
  try {
    value = JSON.parse(candidate) as unknown;
  } catch {
    throw new CliError("Trusted execution-manifest bootstrap requires valid JSON.", 65);
  }
  assertPublicExecutionManifestBootstrap(basePaths, headPaths, changedPaths, value);
  const manifestTree = await runText("git", ["ls-tree", head, "--", executionManifestPath], {
    cwd: targetRoot,
  });
  if (!/^100644 blob [a-f0-9]{40}\t\.github\/execution-manifest\.json$/.test(manifestTree.trim())) {
    throw new CliError("Trusted execution-manifest bootstrap requires a regular tracked manifest.", 65);
  }
  await verifyApprovedBridge(targetRoot, head, workerRoot);
}

async function verifyApprovedBridge(
  targetRoot: string,
  head: string,
  workerRoot: string
): Promise<void> {
  const bridgeTree = await runText("git", ["ls-tree", head, "--", bridgePath], { cwd: targetRoot });
  if (
    !/^100644 blob [a-f0-9]{40}\t\.github\/workflows\/notify-action-worker\.yml$/.test(
      bridgeTree.trim()
    )
  ) {
    throw new CliError("Trusted documentation bootstrap requires a regular tracked bridge file.", 65);
  }
  const policy = JSON.parse(await readFile(join(workerRoot, "policies/security.json"), "utf8")) as {
    approved_workflows?: ApprovalEntry[];
  };
  if (!Array.isArray(policy.approved_workflows)) {
    throw new CliError("Trusted documentation bootstrap security policy is unavailable.", 65);
  }
  const [template, candidate] = await Promise.all([
    readFile(join(workerRoot, "templates/bridge/notify-action-worker.yml"), "utf8"),
    readFile(join(targetRoot, bridgePath), "utf8"),
  ]);
  assertApprovedBridgeTemplate(template, candidate, policy.approved_workflows);
}
