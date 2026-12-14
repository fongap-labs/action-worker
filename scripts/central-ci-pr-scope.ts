import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const gitShaPattern = /^[0-9a-f]{40}$/;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isCurrentCentralCiPrScope(
  pullRequest: unknown,
  expectedHeadSha: string,
  targetBranch: string,
  managedBranches: readonly string[]
): boolean {
  if (
    !gitShaPattern.test(expectedHeadSha) ||
    targetBranch.length === 0 ||
    managedBranches.some((branch) => typeof branch !== "string" || branch.length === 0)
  ) {
    return false;
  }

  const pull = asRecord(pullRequest);
  const base = asRecord(pull?.base);
  const head = asRecord(pull?.head);
  const headRef = head?.ref;

  return (
    pull?.state === "open" &&
    base?.ref === targetBranch &&
    typeof headRef === "string" &&
    headRef.length > 0 &&
    !managedBranches.includes(headRef) &&
    head?.sha === expectedHeadSha
  );
}

function main(): void {
  const [expectedHeadSha, targetBranch, managedJson] = process.argv.slice(2);
  if (!expectedHeadSha || !targetBranch || !managedJson) {
    process.stderr.write(
      "Usage: central-ci-pr-scope.ts <head-sha> <target-branch> <managed-branches-json>\n"
    );
    process.exitCode = 64;
    return;
  }

  let managedBranches: unknown;
  try {
    managedBranches = JSON.parse(managedJson);
  } catch {
    process.stderr.write("Invalid managed-branches JSON.\n");
    process.exitCode = 64;
    return;
  }
  if (
    !Array.isArray(managedBranches) ||
    !managedBranches.every((branch): branch is string => typeof branch === "string")
  ) {
    process.stderr.write("Invalid managed-branches JSON.\n");
    process.exitCode = 64;
    return;
  }

  let pullRequest: unknown;
  try {
    pullRequest = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.stderr.write("Invalid pull-request JSON.\n");
    process.exitCode = 65;
    return;
  }

  process.exitCode = isCurrentCentralCiPrScope(
    pullRequest,
    expectedHeadSha,
    targetBranch,
    managedBranches
  )
    ? 0
    : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
