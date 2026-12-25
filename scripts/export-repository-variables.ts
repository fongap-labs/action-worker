import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { aiAgentRuntimeEntries, parseAiAgentConfig } from "./ai-agent-config.ts";
import {
  type BetaDeployTarget,
  readBetaDeployPolicy,
  resolveBetaDeployTarget,
  selectBetaDeployVariables,
} from "./beta-deploy-authorization.ts";
import { decodeGatewayOpsVariables, validateGatewayOpsVariables } from "./gateway-ops-variables.ts";
import { isJsonRecord } from "./github-api.ts";
import { appendLines, CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

function valueText(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function isReserved(name: string): boolean {
  return (
    /^(?:GITHUB_|RUNNER_|ACTIONS_)/.test(name) ||
    name === "NODE_OPTIONS" ||
    name.startsWith("AW_GOVERNANCE_")
  );
}

export function runtimeVariableValues(
  value: Readonly<Record<string, string>>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).filter(([name]) => !name.startsWith("AW_GOVERNANCE_"))
  );
}

export function variableEntries(value: unknown): Array<[string, string]> {
  if (!isJsonRecord(value)) {
    throw new CliError("::error::Repository Variables payload must be a JSON object.");
  }
  const entries: Array<[string, string]> = [];
  for (const name of Object.keys(value).sort()) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new CliError(`::error::Invalid Repository Variable name: ${name}`);
    }
    entries.push([name, valueText(value[name])]);
  }
  return entries;
}

export type DeployVariableRule = {
  credential_environment?: string;
  variable_prefix?: string;
  variable_sources?: readonly string[];
  required_variables?: readonly string[];
  public_variable_names?: readonly string[];
};

export type DeployVariablePolicy = {
  schema_version: number;
  deployments: Record<string, Record<string, DeployVariableRule>>;
};

const variableNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const secretNamePattern = /^(?:SECRET|TOKEN|KEY|CREDENTIAL)|(?:_SECRET|_TOKEN|_KEY|_CREDENTIAL)$/;

export function validateDeployVariablePolicy(value: unknown): DeployVariablePolicy {
  const invalid = (): never => {
    throw new CliError("Deploy variable handoff policy is invalid.", 77);
  };
  if (!isJsonRecord(value) || value.schema_version !== 1 || !isJsonRecord(value.deployments)) {
    return invalid();
  }
  const deployments = value.deployments;
  if (Object.keys(deployments).length === 0) return invalid();
  const gatewayRules: Array<{ repository: string; environment: string; rule: DeployVariableRule }> = [];
  const publicRules: Array<{ repository: string; environment: string; rule: DeployVariableRule }> = [];
  for (const [repository, environments] of Object.entries(deployments)) {
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(repository) ||
      !isJsonRecord(environments)
    ) {
      return invalid();
    }
    for (const [environment, raw] of Object.entries(environments)) {
      if (environment !== "production" || !isJsonRecord(raw)) return invalid();
      const rule = raw as DeployVariableRule;
      const isGateway = rule.variable_prefix !== undefined;
      const isPublic = rule.public_variable_names !== undefined;
      if (isGateway === isPublic) continue;
      if (isGateway) {
        if (
          typeof rule.credential_environment !== "string" ||
          !/^[a-z][a-z0-9-]*$/.test(rule.credential_environment) ||
          typeof rule.variable_prefix !== "string" ||
          !/^[A-Z][A-Z0-9_]*$/.test(rule.variable_prefix) ||
          !Array.isArray(rule.variable_sources) ||
          rule.variable_sources.length === 0 ||
          !rule.variable_sources.every(
            (name) =>
              typeof name === "string" &&
              variableNamePattern.test(name) &&
              !name.startsWith(rule.variable_prefix ?? "")
          ) ||
          !Array.isArray(rule.required_variables) ||
          rule.required_variables.length === 0 ||
          !rule.required_variables.every(
            (name) => typeof name === "string" && variableNamePattern.test(name)
          )
        ) {
          return invalid();
        }
        gatewayRules.push({ repository, environment, rule });
      } else {
        if (
          !Array.isArray(rule.public_variable_names) ||
          rule.public_variable_names.length === 0 ||
          !rule.public_variable_names.every(
            (name) =>
              typeof name === "string" &&
              variableNamePattern.test(name) &&
              !secretNamePattern.test(name)
          )
        ) {
          return invalid();
        }
        publicRules.push({ repository, environment, rule });
      }
    }
  }
  if (gatewayRules.length !== 1 || publicRules.length !== 1) return invalid();
  return value as DeployVariablePolicy;
}

export function readDeployVariablePolicy(): DeployVariablePolicy {
  return validateDeployVariablePolicy(
    parseJson(
      readFileSync(new URL("../policies/deploy-secrets.json", import.meta.url), "utf8"),
      "Deploy secret and variable policy must be valid JSON."
    )
  );
}

function uniqueDeploymentRule(
  policy: DeployVariablePolicy,
  predicate: (rule: DeployVariableRule) => boolean
): { repository: string; environment: string; rule: DeployVariableRule } {
  const matches: Array<{ repository: string; environment: string; rule: DeployVariableRule }> = [];
  for (const [repository, environments] of Object.entries(policy.deployments)) {
    for (const [environment, rule] of Object.entries(environments)) {
      if (predicate(rule)) matches.push({ repository, environment, rule });
    }
  }
  if (matches.length !== 1) {
    throw new CliError("Deploy variable handoff policy is ambiguous.", 77);
  }
  return matches[0]!;
}

export function deployVariableHandoffs(
  policy: DeployVariablePolicy = readDeployVariablePolicy(),
  repository?: string,
  environment?: string
): { gateway_variable_handoff: "true" | "false"; public_variable_handoff: "true" | "false" } {
  const gateway = uniqueDeploymentRule(policy, (rule) => Boolean(rule.variable_prefix));
  const publicRule = uniqueDeploymentRule(policy, (rule) => Boolean(rule.public_variable_names));
  return {
    gateway_variable_handoff:
      gateway.repository === repository && gateway.environment === environment ? "true" : "false",
    public_variable_handoff:
      publicRule.repository === repository && publicRule.environment === environment
        ? "true"
        : "false",
  };
}

export function scopedDeployVariables(
  rule: DeployVariableRule,
  environment: NodeJS.ProcessEnv
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of rule.public_variable_names ?? []) {
    const value = environment[`AW_MCP_HUB_VAR_${name}`];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

export function scopedMcpHubVariables(
  environment: NodeJS.ProcessEnv,
  policy: DeployVariablePolicy = readDeployVariablePolicy()
): Record<string, string> {
  const { rule } = uniqueDeploymentRule(policy, (item) => Boolean(item.public_variable_names));
  return scopedDeployVariables(rule, environment);
}

/**
 * Runtime Variables are supplied by the protected credential Environment declared
 * in policies/deploy-secrets.json. The Action Worker repository supplies
 * only explicitly allowlisted metadata. Repository-owned runtime Variables are
 * rejected before handoff.
 */
export function mergeApprovedGatewayOpsVariables(
  variables: Record<string, string>,
  sourceRepository: string | undefined,
  deployEnvironment: string | undefined,
  fromRepository: Readonly<Record<string, string | undefined>>,
  credentialEnvironment?: string,
  policy: DeployVariablePolicy = readDeployVariablePolicy()
): Record<string, string> {
  const handoff = uniqueDeploymentRule(policy, (item) => Boolean(item.variable_prefix));
  const prefix = handoff.rule.variable_prefix ?? "";
  const environmentLabel = handoff.rule.credential_environment ?? "";
  if (sourceRepository !== handoff.repository || deployEnvironment !== handoff.environment) {
    if (Object.values(fromRepository).some((value) => Boolean(value))) {
      throw new CliError(
        "Repository Variable handoff is not authorized for this deployment.",
        77
      );
    }
    return variables;
  }
  if (!environmentLabel || credentialEnvironment !== environmentLabel) {
    throw new CliError(
      `Production requires the protected ${environmentLabel} credential Environment.`,
      77
    );
  }
  if (Object.keys(fromRepository).some((name) => name.startsWith(prefix))) {
    throw new CliError(
      `Runtime Variables belong to ${environmentLabel}, not Action Worker repository.`,
      77
    );
  }
  const opsVariables = Object.fromEntries(
    Object.entries(variables).filter(([name]) => name.startsWith(prefix))
  );
  const allowedFromRepository = Object.fromEntries(
    (handoff.rule.variable_sources ?? []).map((name) => [name, fromRepository[name]])
  );
  const approved = validateGatewayOpsVariables({ ...opsVariables, ...allowedFromRepository });
  for (const name of handoff.rule.required_variables ?? []) {
    if (!approved[name]?.trim()) {
      throw new CliError(
        `Protected ${environmentLabel} Variable ${name} is unavailable or empty.`,
        77
      );
    }
  }
  // Do not pass unrelated Action Worker repository or organization Variables
  // to the source-owned deploy entrypoint.
  return approved;
}

const betaVariableSlots = 40;

export function betaVariableSources(target: BetaDeployTarget): string[] {
  const sources = Object.values(target.credentials)
    .filter((binding) => binding.kind === "variable")
    .map((binding) => binding.source)
    .sort();
  if (sources.length > betaVariableSlots) {
    throw new CliError("Beta Variable plan exceeds the fixed slot limit of 40.", 65);
  }
  return sources;
}

function betaVariableSlot(index: number): string {
  return String(index).padStart(2, "0");
}

export function scopedBetaDeployVariables(
  target: BetaDeployTarget,
  environment: NodeJS.ProcessEnv
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [index, source] of betaVariableSources(target).entries()) {
    const value = environment[`AW_BETA_VAR_${betaVariableSlot(index)}`];
    if (value) values[source] = value;
  }
  return selectBetaDeployVariables(target, values);
}

function selectedBetaDeployTarget(): BetaDeployTarget {
  if (process.env.DEPLOY_ENVIRONMENT !== "beta") {
    throw new CliError("Beta Variable selection requires a Beta deployment.", 77);
  }
  return resolveBetaDeployTarget(
    readBetaDeployPolicy(),
    process.env.DEPLOY_SOURCE_REPOSITORY ?? "",
    process.env.DEPLOY_PRODUCT ?? ""
  );
}

async function main(): Promise<void> {
  if (process.argv[2] === "plan-beta") {
    const sources = betaVariableSources(selectedBetaDeployTarget());
    await appendLines(
      process.env.GITHUB_OUTPUT,
      Array.from(
        { length: betaVariableSlots },
        (_, index) => `variable_${betaVariableSlot(index)}=${sources[index] ?? ""}`
      )
    );
    return;
  }
  const runnerTemp = process.env.RUNNER_TEMP ?? "";
  const githubEnv = process.env.GITHUB_ENV ?? "";
  if (!runnerTemp) {
    throw new CliError("::error::RUNNER_TEMP is not set.");
  }
  if (!githubEnv) {
    throw new CliError("::error::GITHUB_ENV is not set.");
  }
  const isBeta = process.env.DEPLOY_ENVIRONMENT === "beta";
  const variablePolicy = readDeployVariablePolicy();
  const publicRule = variablePolicy.deployments[process.env.DEPLOY_SOURCE_REPOSITORY ?? ""]?.[
    process.env.DEPLOY_ENVIRONMENT ?? ""
  ];
  const value = isBeta
    ? scopedBetaDeployVariables(selectedBetaDeployTarget(), process.env)
    : publicRule?.public_variable_names
      ? scopedDeployVariables(publicRule, process.env)
      : parseJson(
          process.env.REPOSITORY_VARS_JSON || "{}",
          "::error::Repository Variables payload must be valid JSON."
        );
  const all = Object.fromEntries(variableEntries(value));
  const sorted = isBeta
    ? all
    : mergeApprovedGatewayOpsVariables(
        Object.fromEntries(Object.entries(all).filter(([name]) => !name.startsWith("BETA_"))),
        process.env.DEPLOY_SOURCE_REPOSITORY,
        process.env.DEPLOY_ENVIRONMENT,
        process.env.AW_GATEWAY_VARIABLES_B64_FROM_REPOSITORY
          ? decodeGatewayOpsVariables(process.env.AW_GATEWAY_VARIABLES_B64_FROM_REPOSITORY)
          : {},
        process.env.DEPLOY_CREDENTIAL_ENVIRONMENT
      );
  const runtimeVariables = runtimeVariableValues(sorted);
  const entries = variableEntries(runtimeVariables);
  const aiAgentConfig = parseAiAgentConfig(
    isBeta ? "" : (runtimeVariables.AW_AI_AGENT_CONFIG ?? "")
  );
  const agentEntries = isBeta ? [] : aiAgentRuntimeEntries(aiAgentConfig);
  const repositoryNames = new Set(entries.map(([name]) => name));
  for (const [name] of agentEntries) {
    if (repositoryNames.has(name)) {
      throw new CliError(
        `::error::Repository Variable "${name}" conflicts with an AI Agent runtime variable derived from AW_AI_AGENT_CONFIG.`,
        65
      );
    }
  }
  const snapshot = `${runnerTemp}/action-worker-repository-vars.json`;
  await writeFile(snapshot, JSON.stringify(runtimeVariables), "utf8");
  await chmod(snapshot, 0o600);
  let _count = 0;
  for (const [name, text] of [...entries, ...agentEntries]) {
    if (isReserved(name)) {
      continue;
    }
    let delimiter = `__ACTION_WORKER_VAR_${randomBytes(12).toString("hex")}__`;
    while (text.split(/\r?\n/).includes(delimiter)) {
      delimiter = `__ACTION_WORKER_VAR_${randomBytes(12).toString("hex")}__`;
    }
    await appendLines(githubEnv, [`${name}<<${delimiter}`, text, delimiter]);
    _count += 1;
  }
  console.log(
    `Repository Variables exported: ${entries.length}; AI Agent runtime variables exported: ${agentEntries.length}`
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
