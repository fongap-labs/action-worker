import { readFileSync, writeFileSync } from "node:fs";
import { type ChangeEntry, listChangeSet, pathsForStatuses } from "./detect-pr-context.ts";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";
import { trustedPaths } from "./trusted-change-set.ts";

export type SharedChangeSet = {
  changed_files: string[];
  acmr_paths: string[];
  acmrt_paths: string[];
  acr_paths: string[];
  acmrd_paths: string[];
};

export function sharedChangeSet(value: unknown): SharedChangeSet {
  return {
    changed_files: trustedPaths(value, "changed_files"),
    acmr_paths: trustedPaths(value, "acmr_paths"),
    acmrt_paths: trustedPaths(value, "acmrt_paths"),
    acr_paths: trustedPaths(value, "acr_paths"),
    acmrd_paths: trustedPaths(value, "acmrd_paths"),
  };
}

export function sharedChangeSetFromEntries(entries: readonly ChangeEntry[]): SharedChangeSet {
  const changedFiles = entries.map((entry) => entry.path);
  return sharedChangeSet({
    changed_files: changedFiles,
    acmr_paths: pathsForStatuses(entries, ["A", "C", "M", "R"]),
    acmrt_paths: pathsForStatuses(entries, ["A", "C", "M", "R", "T"]),
    acr_paths: pathsForStatuses(entries, ["A", "C", "R"]),
    acmrd_paths: pathsForStatuses(entries, ["A", "C", "M", "R", "D"]),
  });
}

export async function readSharedChangeSet(path: string): Promise<SharedChangeSet> {
  return sharedChangeSet(
    parseJson(readFileSync(path, "utf8"), "::error::Invalid shared change set.", 65)
  );
}

async function main(): Promise<void> {
  const [base = "", head = "", root = "", outputPath = ""] = process.argv.slice(2);
  if (!base || !head || !root || !outputPath) {
    throw new CliError(
      "Usage: prepare-change-set.ts <base-sha> <head-sha> <repo-root> <output>",
      64
    );
  }
  const entries = await listChangeSet(base, head, root);
  const changeSet = sharedChangeSetFromEntries(entries);
  const inline = (paths: readonly string[]) =>
    `[${paths.map((path) => JSON.stringify(path)).join(", ")}]`;
  const lines = [
    "{",
    `  "changed_files": ${inline(changeSet.changed_files)},`,
    `  "acmr_paths": ${inline(changeSet.acmr_paths)},`,
    `  "acmrt_paths": ${inline(changeSet.acmrt_paths)},`,
    `  "acr_paths": ${inline(changeSet.acr_paths)},`,
    `  "acmrd_paths": ${inline(changeSet.acmrd_paths)}`,
    "}",
    "",
  ];
  writeFileSync(outputPath, lines.join("\n"), "utf8");
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
