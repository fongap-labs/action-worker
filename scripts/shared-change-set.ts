import { readFileSync } from "node:fs";
import { type ChangeEntry, pathsForStatuses } from "./detect-pr-context.ts";
import { CliError, parseJson } from "./runtime-command.ts";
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
