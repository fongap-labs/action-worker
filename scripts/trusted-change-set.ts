import { isJsonRecord } from "./github-api.ts";
import { CliError, readJson } from "./runtime-command.ts";
import { sourceImportBaselineForBase } from "./source-import-baselines.ts";

export type TrustedChangeSet = {
  acmr_paths: string[];
  acr_paths: string[];
};

const isSafePath = (item: unknown): item is string =>
  typeof item === "string" &&
  item.length > 0 &&
  item.length <= 512 &&
  !item.startsWith("/") &&
  !item.startsWith("\\") &&
  !/^[A-Za-z]:[\\/]/.test(item) &&
  !item.split(/[\\/]+/).includes("..");

export function trustedPaths(value: unknown, key: string): string[] {
  if (!isJsonRecord(value) || !Array.isArray(value[key]) || !value[key].every(isSafePath)) {
    throw new CliError(`::error::Invalid trusted change set field: ${key}.`, 65);
  }
  return [...new Set(value[key] as string[])].sort();
}

export async function readTrustedChangeSet(path: string): Promise<TrustedChangeSet> {
  const value: unknown = await readJson(path);
  return {
    acmr_paths: trustedPaths(value, "acmr_paths"),
    acr_paths: trustedPaths(value, "acr_paths"),
  };
}

// Bootstrap PRs compare against a pinned upstream commit. The shared context is
// computed from the original base, so its paths must not be reused for that range.
export function shouldUseTrustedChangeSet(base: string): boolean {
  return !sourceImportBaselineForBase(base);
}
