import { isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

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
  !/^[A-Za-z]:/.test(item) &&
  !item.split(/[\\/]+/).includes("..");

export function trustedPaths(value: unknown, key: string): string[] {
  if (!isJsonRecord(value) || !Array.isArray(value[key]) || !value[key].every(isSafePath)) {
    throw new CliError(`::error::Invalid trusted change set field: ${key}.`, 65);
  }
  return [...new Set(value[key] as string[])].sort();
}
