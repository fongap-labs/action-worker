import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CliError, runText } from "./runtime-command.ts";
import {
  assertApprovedBridgeTemplate,
  bridgePath,
  type ApprovalEntry,
} from "./verify-bridge-bootstrap.ts";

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

async function treePaths(targetRoot: string, sha: string): Promise<string[]> {
  const output = await runText("git", ["ls-tree", "-r", "--name-only", sha], { cwd: targetRoot });
  return output.split("\n").filter(Boolean);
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
