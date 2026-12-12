import { readFileSync } from "node:fs";
import { CliError } from "./runtime-command.ts";

type FileNamePolicy = {
  max_kebab_segments: number;
  min_new_semantic_segments: number;
  lifecycle_banned_terms: string[];
  generic_warning_terms: string[];
};

type ExternalPolicy = {
  system_prefixes: string[];
  platform_prefixes: string[];
  forbidden_credential_terms: string[];
  boolean_required_prefixes: string[];
  boolean_action_terms: string[];
  boolean_suffixes: string[];
  mode_suffixes: string[];
};

export type NamingPolicy = {
  schema_version: 1;
  file_names: FileNamePolicy;
  external_configuration: ExternalPolicy;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown, key: keyof ExternalPolicy): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new CliError(`Invalid naming policy field: external_configuration.${key}.`, 65);
  }
  return value;
}

function loadNamingPolicy(): NamingPolicy {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(new URL("../policies/naming.json", import.meta.url), "utf8"));
  } catch (error) {
    throw new CliError(`Unable to read policies/naming.json: ${String(error)}`, 65);
  }

  if (!isRecord(value) || value.schema_version !== 1) {
    throw new CliError("Invalid policies/naming.json.", 65);
  }
  const fileNames = value.file_names;
  const external = value.external_configuration;
  if (!isRecord(fileNames)) throw new CliError("Invalid filename naming policy.", 65);
  if (!isRecord(external)) {
    throw new CliError("Invalid external-configuration naming policy.", 65);
  }

  const maxSegments = fileNames.max_kebab_segments;
  const minNewSegments = fileNames.min_new_semantic_segments;
  const lifecycleTerms = fileNames.lifecycle_banned_terms;
  const genericTerms = fileNames.generic_warning_terms;
  if (
    typeof maxSegments !== "number" ||
    !Number.isSafeInteger(maxSegments) ||
    maxSegments < 1 ||
    typeof minNewSegments !== "number" ||
    !Number.isSafeInteger(minNewSegments) ||
    minNewSegments < 1 ||
    minNewSegments > maxSegments ||
    !Array.isArray(lifecycleTerms) ||
    !lifecycleTerms.every((item) => typeof item === "string") ||
    !Array.isArray(genericTerms) ||
    !genericTerms.every((item) => typeof item === "string")
  ) {
    throw new CliError("Invalid filename naming policy.", 65);
  }

  return {
    schema_version: 1,
    file_names: {
      max_kebab_segments: maxSegments,
      min_new_semantic_segments: minNewSegments,
      lifecycle_banned_terms: lifecycleTerms,
      generic_warning_terms: genericTerms,
    },
    external_configuration: {
      system_prefixes: stringArray(external.system_prefixes, "system_prefixes"),
      platform_prefixes: stringArray(external.platform_prefixes, "platform_prefixes"),
      forbidden_credential_terms: stringArray(
        external.forbidden_credential_terms,
        "forbidden_credential_terms"
      ),
      boolean_required_prefixes: stringArray(
        external.boolean_required_prefixes,
        "boolean_required_prefixes"
      ),
      boolean_action_terms: stringArray(external.boolean_action_terms, "boolean_action_terms"),
      boolean_suffixes: stringArray(external.boolean_suffixes, "boolean_suffixes"),
      mode_suffixes: stringArray(external.mode_suffixes, "mode_suffixes"),
    },
  };
}

export const namingPolicy = loadNamingPolicy();
