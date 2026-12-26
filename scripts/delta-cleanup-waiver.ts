import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

// Owner-approved, one-time deletion-only baseline. Not a product or release acceptance.
// Authorization: delta#540 comment 8092250468 (2026-12-26).
export const cleanupBase = "01d3729668d9129ead8fbe817a8815d4206884d6";
export const cleanupHead = "3427917bbf96b976126e2d68d2955dfd183a0f7b";
export const cleanupTree = "2f7e2e038b3b3f57d0d29060cb98b050d8eac446";
export const cleanupExpiry = Date.parse("2026-12-28T11:50:00Z");

export type CleanupScope = {
  repository: string; branch: string; private: string; base: string; head: string;
  pr: string; action: string; queueRef: string;
};

export function cleanupWaiverMode(scope: CleanupScope, now = Date.now()): "pr" | "queue" | null {
  if (now >= cleanupExpiry || scope.repository !== "fongap-labs/delta" ||
      scope.branch !== "main" || scope.private !== "false" || scope.base !== cleanupBase) return null;
  if (scope.action === "run-central-ci" && scope.pr === "540" && scope.head === cleanupHead) return "pr";
  if (scope.action === "run-central-ci-merge-group" && scope.pr === "0" &&
      scope.queueRef === `refs/heads/gh-readonly-queue/main/pr-540-${cleanupBase}` &&
      /^[0-9a-f]{40}$/.test(scope.head)) return "queue";
  return null;
}

export function verifyCleanupFacts(mode: "pr" | "queue", requestedHead: string, facts: {
  actual: string; tree: string; parents: string[]; files: string[];
}): void {
  if (facts.tree !== cleanupTree || facts.files.length !== 100 ||
      facts.files.some((path) => /^(apps|packages|plugins|vendor|native|scripts)\//.test(path)) ||
      facts.parents[0] !== cleanupBase ||
      (mode === "pr" ? requestedHead !== cleanupHead || facts.parents.length !== 2 || facts.parents[1] !== cleanupHead
        : facts.actual !== requestedHead || ![1, 2].includes(facts.parents.length) ||
          (facts.parents.length === 2 && facts.parents[1] !== cleanupHead))) {
    throw new CliError("Delta #540 cleanup waiver identity or reviewed source tree mismatch.", 65);
  }
}

async function main(): Promise<void> {
  const scope = {
    repository: process.env.TARGET_REPOSITORY ?? "", branch: process.env.CENTRAL_CI_TARGET_BRANCH ?? "",
    private: process.env.TARGET_PRIVATE ?? "", base: process.env.CENTRAL_CI_BASE_SHA ?? "",
    head: process.env.CENTRAL_CI_HEAD_SHA ?? "", pr: process.env.CENTRAL_CI_PR_NUMBER ?? "",
    action: process.env.CENTRAL_CI_EVENT_ACTION ?? "", queueRef: process.env.CENTRAL_CI_QUEUE_REF ?? "",
  };
  const mode = cleanupWaiverMode(scope);
  if (!mode) { console.log("normal"); return; }
  const cwd = process.argv[2];
  if (!cwd) throw new CliError("Delta #540 cleanup waiver requires the trusted checkout.", 65);
  const [actual, tree, parents, files] = await Promise.all([
    runText("git", ["rev-parse", "HEAD"], { cwd }),
    runText("git", ["rev-parse", "HEAD^{tree}"], { cwd }),
    runText("git", ["cat-file", "-p", "HEAD"], { cwd }),
    runText("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd }),
  ]);
  verifyCleanupFacts(mode, scope.head, { actual: actual.trim(), tree: tree.trim(),
    parents: parents.split(/\r?\n\r?\n/, 1)[0]!.split(/\r?\n/).filter((line) => line.startsWith("parent ")).map((line) => line.slice(7)), files: files.trim().split(/\r?\n/) });
  console.log("cleanup-waiver");
}
if (isMain(import.meta.url)) main().catch(handleError);
