/**
 * Resolves only declared, non-sensitive GitHub Actions Variables from caller-supplied scopes.
 * Scope order defines precedence. API and response errors fail closed; Secrets are never read.
 */
import { getGithubJson, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type ParameterScope = "repository" | "environment";
export type ParameterType = "string" | "number" | "boolean" | "json" | "array";

export type ParameterScopeBinding = {
  scope: ParameterScope;
  source: string;
  repository: string;
  environment?: string;
};

export type ParameterDefinition = {
  name: string;
  type: ParameterType;
  required?: boolean;
};

export type ResolvedParameter = {
  name: string;
  value: string;
  source: string;
  repository: string;
  scope: ParameterScope;
  environment?: string;
};

export type ParameterSet = {
  parameters: Map<string, ResolvedParameter>;
  conflicts: string[];
  conflicted_names: string[];
  missing_required: string[];
  invalid_values: string[];
};

export type GithubJsonReader = (path: string, token: string) => Promise<unknown>;

const VARIABLE_PAGE_SIZE = 100;
const PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SOURCE_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const ENVIRONMENT_NAME = /^[A-Za-z0-9_. -]{1,255}$/;

function invalidInput(message: string): never {
  throw new CliError("::error::Invalid parameter resolver input: " + message, 65);
}

function validateBindings(bindings: readonly ParameterScopeBinding[]): void {
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const binding of bindings) {
    if (
      !binding ||
      (binding.scope !== "repository" && binding.scope !== "environment") ||
      typeof binding.source !== "string" ||
      !SOURCE_NAME.test(binding.source) ||
      typeof binding.repository !== "string" ||
      !REPOSITORY_NAME.test(binding.repository)
    ) {
      invalidInput("each variable scope must identify a source and owner/repository.");
    }
    if (sources.has(binding.source)) invalidInput("scope source names must be unique.");
    sources.add(binding.source);

    if (binding.scope === "environment") {
      if (
        typeof binding.environment !== "string" ||
        !ENVIRONMENT_NAME.test(binding.environment) ||
        binding.environment === "." ||
        binding.environment === ".."
      ) {
        invalidInput("environment scopes require an environment name.");
      }
    } else if (binding.environment !== undefined) {
      invalidInput("repository scopes cannot include an environment name.");
    }

    const target =
      binding.scope + ":" + binding.repository.toLowerCase() + ":" + (binding.environment ?? "");
    if (targets.has(target)) invalidInput("a variable scope target cannot be repeated.");
    targets.add(target);
  }
}

function validateDefinitions(definitions: readonly ParameterDefinition[]): void {
  const names = new Set<string>();
  for (const definition of definitions) {
    if (
      !definition ||
      typeof definition.name !== "string" ||
      !PARAMETER_NAME.test(definition.name) ||
      !["string", "number", "boolean", "json", "array"].includes(definition.type) ||
      (definition.required !== undefined && typeof definition.required !== "boolean")
    ) {
      invalidInput("parameter definitions require a valid name, type, and required flag.");
    }
    if (names.has(definition.name)) invalidInput("parameter names must be unique.");
    names.add(definition.name);
  }
}

function variablesPath(binding: ParameterScopeBinding, page: number): string {
  const [owner, repository] = binding.repository.split("/");
  const repositoryPath =
    "repos/" + encodeURIComponent(owner ?? "") + "/" + encodeURIComponent(repository ?? "");
  const path =
    binding.scope === "environment"
      ? repositoryPath +
        "/environments/" +
        encodeURIComponent(binding.environment ?? "") +
        "/variables"
      : repositoryPath + "/actions/variables";
  return path + "?per_page=" + VARIABLE_PAGE_SIZE + "&page=" + page;
}

async function fetchVariables(
  binding: ParameterScopeBinding,
  token: string,
  reader: GithubJsonReader
): Promise<Map<string, string>> {
  const values = new Map<string, string>();
  let expectedCount: number | undefined;
  let receivedCount = 0;
  for (let page = 1; ; page += 1) {
    const data = await reader(variablesPath(binding, page), token);
    if (
      !isJsonRecord(data) ||
      !Array.isArray(data.variables) ||
      typeof data.total_count !== "number" ||
      !Number.isSafeInteger(data.total_count) ||
      data.total_count < 0
    ) {
      throw new CliError(
        "::error::GitHub Variables response is invalid for scope " + binding.source + ".",
        65
      );
    }
    if (expectedCount === undefined) expectedCount = data.total_count;
    else if (expectedCount !== data.total_count) {
      throw new CliError(
        "::error::GitHub Variables changed while reading scope " + binding.source + ".",
        65
      );
    }

    for (const item of data.variables) {
      if (!isJsonRecord(item)) {
        throw new CliError(
          "::error::GitHub Variables response is invalid for scope " + binding.source + ".",
          65
        );
      }
      const name = item.name;
      const value = item.value;
      if (
        typeof name !== "string" ||
        !PARAMETER_NAME.test(name) ||
        typeof value !== "string" ||
        values.has(name)
      ) {
        throw new CliError(
          "::error::GitHub Variables response is invalid for scope " + binding.source + ".",
          65
        );
      }
      values.set(name, value);
      receivedCount += 1;
    }

    if (receivedCount === expectedCount) break;
    if (
      data.variables.length === 0 ||
      data.variables.length > VARIABLE_PAGE_SIZE ||
      receivedCount > (expectedCount ?? 0)
    ) {
      throw new CliError(
        "::error::GitHub Variables pagination is incomplete for scope " + binding.source + ".",
        65
      );
    }
  }
  return values;
}

export async function resolveParameters(
  bindings: readonly ParameterScopeBinding[],
  definitions: readonly ParameterDefinition[],
  token: string,
  reader: GithubJsonReader = getGithubJson
): Promise<ParameterSet> {
  validateBindings(bindings);
  validateDefinitions(definitions);
  if (typeof token !== "string" || token.trim() === "") {
    invalidInput("a GitHub API token is required.");
  }

  const parameters = new Map<string, ResolvedParameter>();
  const conflicts: string[] = [];
  const conflictedNames = new Set<string>();
  const definitionNames = new Set(definitions.map((definition) => definition.name));

  for (const binding of bindings) {
    const variables = await fetchVariables(binding, token, reader);
    for (const name of definitionNames) {
      const value = variables.get(name);
      if (value === undefined) continue;
      const previous = parameters.get(name);
      if (previous && previous.value !== value) {
        conflicts.push(name + ": " + previous.source + " -> " + binding.source);
        conflictedNames.add(name);
      }
      parameters.set(name, {
        name,
        value,
        source: binding.source,
        repository: binding.repository,
        scope: binding.scope,
        ...(binding.environment === undefined ? {} : { environment: binding.environment }),
      });
    }
  }

  const missingRequired: string[] = [];
  const invalidValues: string[] = [];
  for (const definition of definitions) {
    const parameter = parameters.get(definition.name);
    if (!parameter) {
      if (definition.required) missingRequired.push(definition.name);
      continue;
    }
    if (!validateParameterType(parameter.value, definition.type)) {
      invalidValues.push(definition.name);
    }
  }

  return {
    parameters,
    conflicts,
    conflicted_names: [...conflictedNames],
    missing_required: missingRequired,
    invalid_values: invalidValues,
  };
}

function assertParameterUsable(params: ParameterSet, name: string): void {
  if (params.conflicted_names.includes(name)) {
    throw new CliError("::error::Parameter has conflicting values: " + name, 65);
  }
  if (params.invalid_values.includes(name)) {
    throw new CliError("::error::Parameter has an invalid value: " + name, 65);
  }
}

export function getParameter(
  params: ParameterSet,
  name: string,
  defaultValue?: string
): string | undefined {
  assertParameterUsable(params, name);
  return params.parameters.get(name)?.value ?? defaultValue;
}

export function requireParameter(params: ParameterSet, name: string): string {
  assertParameterUsable(params, name);
  const param = params.parameters.get(name);
  if (!param || params.missing_required.includes(name)) {
    throw new CliError("::error::Required parameter is missing: " + name, 65);
  }
  return param.value;
}

export function buildEnvMap(params: ParameterSet, prefix = ""): Record<string, string> {
  if (
    params.conflicts.length > 0 ||
    params.missing_required.length > 0 ||
    params.invalid_values.length > 0
  ) {
    throw new CliError(
      "::error::Resolved parameter set has conflicts, missing values, or invalid types.",
      65
    );
  }
  if (prefix !== "" && !PARAMETER_NAME.test(prefix)) {
    throw new CliError("::error::Invalid environment variable prefix.", 65);
  }
  const env: Record<string, string> = {};
  for (const [name, param] of params.parameters) {
    const key = prefix + name;
    if (!PARAMETER_NAME.test(key) || typeof param.value !== "string" || key in env) {
      throw new CliError("::error::Resolved parameter set cannot be injected safely.", 65);
    }
    env[key] = param.value;
  }
  return env;
}

export function validateParameterType(value: string, type: ParameterType): boolean {
  switch (type) {
    case "string":
      return value.trim() !== "";
    case "number":
      return value.trim() !== "" && Number.isFinite(Number(value));
    case "boolean":
      return value === "true" || value === "false";
    case "json":
      try {
        JSON.parse(value);
        return true;
      } catch {
        return false;
      }
    case "array":
      try {
        return Array.isArray(JSON.parse(value));
      } catch {
        return false;
      }
  }
}
