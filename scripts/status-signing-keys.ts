import { isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type StatusSigningKeys = {
  schema_version: 1;
  active: string;
  keys: Record<string, string>;
  // Retained in the serialized v1 format for old in-flight workflows. These values are now
  // treated only as HMAC verification material and are never used for GitHub API access.
  legacy_tokens: string[];
};

export function parseStatusSigningKeys(raw: string): StatusSigningKeys | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliError("Invalid AW_STATUS_KEYRING JSON.", 65);
  }
  if (
    !isJsonRecord(value) ||
    value.schema_version !== 1 ||
    typeof value.active !== "string" ||
    !/^[A-Za-z0-9_-]{1,12}$/.test(value.active) ||
    !isJsonRecord(value.keys) ||
    typeof value.keys[value.active] !== "string" ||
    !Object.entries(value.keys).every(
      ([id, key]) =>
        /^[A-Za-z0-9_-]{1,12}$/.test(id) &&
        typeof key === "string" &&
        /^[A-Za-z0-9_-]{43}$/.test(key)
    ) ||
    !Array.isArray(value.legacy_tokens) ||
    !value.legacy_tokens.every((t) => typeof t === "string" && t.length > 0)
  )
    throw new CliError("Invalid AW_STATUS_KEYRING keyring.", 65);
  return value as StatusSigningKeys;
}
