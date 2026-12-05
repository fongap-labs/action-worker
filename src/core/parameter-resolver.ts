/**
 * Unified Parameter Resolver
 *
 * Dynamic parameter resolution with scope merging, type validation,
 * conflict detection, and on-demand injection.
 *
 * Scope hierarchy (later scopes override earlier):
 * 1. Central Repository Variables (organization-wide defaults)
 * 2. Central Common Environment Variables (shared scenario parameters)
 * 3. Central Specific Environment Variables (repo/product-specific)
 * 4. Target Repository Variables (repo-specific overrides)
 * 5. Target Environment Variables (deployment-specific)
 */

import { getGithubJson, getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type ParameterScope = "central-repo" | "central-env-common" | "central-env-specific" | "target-repo" | "target-env";

export interface ResolvedParameter {
  name: string;
  value: string;
  source: ParameterScope;
  environment?: string;
}

export interface ParameterSet {
  parameters: Map<string, ResolvedParameter>;
  conflicts: string[];
  missing_required: string[];
}

/**
 * Fetch repository variables from GitHub API
 */
async function fetchRepositoryVariables(
  repository: string,
  token: string
): Promise<Map<string, string>> {
  const vars = new Map<string, string>();
  try {
    const data = await getGithubJson(`repos/${repository}/actions/variables`, token);
    if (!isJsonRecord(data) || !Array.isArray(data.variables)) return vars;

    for (const v of data.variables) {
      if (!isJsonRecord(v)) continue;
      const name = getJsonString(v, "name");
      const value = getJsonString(v, "value");
      if (name) vars.set(name, value);
    }
  } catch {
    // Variables API not accessible
  }
  return vars;
}

/**
 * Fetch environment variables from GitHub API
 */
async function fetchEnvironmentVariables(
  repository: string,
  environment: string,
  token: string
): Promise<Map<string, string>> {
  const vars = new Map<string, string>();
  try {
    const data = await getGithubJson(
      `repos/${repository}/environments/${environment}/variables`,
      token
    );
    if (!isJsonRecord(data) || !Array.isArray(data.variables)) return vars;

    for (const v of data.variables) {
      if (!isJsonRecord(v)) continue;
      const name = getJsonString(v, "name");
      const value = getJsonString(v, "value");
      if (name) vars.set(name, value);
    }
  } catch {
    // Environment API not accessible (Free tier on private repos)
  }
  return vars;
}

/**
 * Resolve parameters for a repository with scope merging.
 *
 * @param controlRepo - The control repository (action-worker)
 * @param targetRepo - The target repository to resolve parameters for
 * @param environment - Optional environment name for env-specific resolution
 * @param requiredParams - List of required parameter names
 * @param token - GitHub token with appropriate permissions
 */
export async function resolveParameters(
  controlRepo: string,
  targetRepo: string,
  environment: string | undefined,
  requiredParams: string[],
  token: string
): Promise<ParameterSet> {
  const parameters = new Map<string, ResolvedParameter>();
  const conflicts: string[] = [];
  const missingRequired: string[] = [];

  // 1. Central Repository Variables (lowest priority)
  const centralRepoVars = await fetchRepositoryVariables(controlRepo, token);
  for (const [name, value] of centralRepoVars) {
    parameters.set(name, { name, value, source: "central-repo" });
  }

  // 2. Central Common Environment Variables
  const commonEnvVars = await fetchEnvironmentVariables(controlRepo, "ci", token);
  for (const [name, value] of commonEnvVars) {
    if (parameters.has(name)) {
      conflicts.push(`${name}: central-repo → central-env-common`);
    }
    parameters.set(name, { name, value, source: "central-env-common", environment: "ci" });
  }

  // 3. Central Specific Environment Variables (if environment specified)
  if (environment) {
    const specificEnvVars = await fetchEnvironmentVariables(controlRepo, environment, token);
    for (const [name, value] of specificEnvVars) {
      if (parameters.has(name)) {
        const prev = parameters.get(name)!;
        if (prev.source !== "central-repo") {
          conflicts.push(`${name}: ${prev.source} → central-env-specific`);
        }
      }
      parameters.set(name, { name, value, source: "central-env-specific", environment });
    }
  }

  // 4. Target Repository Variables
  const targetRepoVars = await fetchRepositoryVariables(targetRepo, token);
  for (const [name, value] of targetRepoVars) {
    if (parameters.has(name)) {
      const prev = parameters.get(name)!;
      conflicts.push(`${name}: ${prev.source} → target-repo`);
    }
    parameters.set(name, { name, value, source: "target-repo" });
  }

  // 5. Target Environment Variables (highest priority)
  if (environment) {
    const targetEnvVars = await fetchEnvironmentVariables(targetRepo, environment, token);
    for (const [name, value] of targetEnvVars) {
      if (parameters.has(name)) {
        const prev = parameters.get(name)!;
        conflicts.push(`${name}: ${prev.source} → target-env`);
      }
      parameters.set(name, { name, value, source: "target-env", environment });
    }
  }

  // Check required parameters
  for (const required of requiredParams) {
    if (!parameters.has(required)) {
      missingRequired.push(required);
    }
  }

  return { parameters, conflicts, missing_required: missingRequired };
}

/**
 * Get a resolved parameter value
 */
export function getParameter(
  params: ParameterSet,
  name: string,
  defaultValue?: string
): string | undefined {
  const param = params.parameters.get(name);
  return param?.value ?? defaultValue;
}

/**
 * Get a required parameter value (throws if missing)
 */
export function requireParameter(
  params: ParameterSet,
  name: string
): string {
  const param = params.parameters.get(name);
  if (!param) {
    throw new CliError(`::error::Required parameter is missing: ${name}`, 65);
  }
  return param.value;
}

/**
 * Build environment variable map for injection
 */
export function buildEnvMap(
  params: ParameterSet,
  prefix: string = ""
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, param] of params.parameters) {
    env[`${prefix}${name}`] = param.value;
  }
  return env;
}

/**
 * Validate parameter types
 */
export function validateParameterType(
  value: string,
  type: "string" | "number" | "boolean" | "json" | "array"
): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return !isNaN(Number(value));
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
        const parsed = JSON.parse(value);
        return Array.isArray(parsed);
      } catch {
        return false;
      }
    default:
      return false;
  }
}
