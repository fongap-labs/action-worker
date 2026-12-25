import { join } from "node:path";
import { parseCronSchedule } from "./cron-schedule.ts";
import { decodeGithubContent, isJsonRecord } from "./github-api.ts";
import {
  assertExactKeys,
  isSafeRelativePath as safeRelativePath,
} from "./lib/manifest-input-validation.ts";
import {
  isProductName,
  isRepositoryRelativePath,
  PRODUCTS_DIRECTORY,
  ROOT_MANIFEST_DIRECTORY,
} from "./product-discovery.ts";
import { readRepositoryPolicyText, validateRepositoryCapability } from "./repository-policy.ts";
import { parseRunnerPolicy, resolveRunnerProfile } from "./runner-policy.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  parseJson,
  readJson,
  runCommand,
} from "./runtime-command.ts";

export type DeployAdapter = "source-script";

// schema 1: one environment for the whole repository. `automatic: true` is a push trigger on every
// path; `automatic: false` declares no trigger, so only a person can start the deploy.
export type DeployManifestV1 = {
  schema_version: "1";
  adapter: DeployAdapter;
  automatic: boolean;
  ignore_docs_only: boolean;
  runner_profile: string;
  environment: string;
  entrypoint: string;
};

export type DeployTriggerDeclaration = {
  push?: true | { paths: string[] };
  schedule?: string[];
};

// schema 2: several environments, each with its own triggers. The root is the product directory;
// a push trigger of `true` watches it.
export type DeployManifestV2 = {
  schema_version: "2";
  adapter: DeployAdapter;
  root: string;
  entrypoint: string;
  runner_profile: string;
  ignore_docs_only: boolean;
  environments: Record<string, { triggers?: DeployTriggerDeclaration }>;
};

export type DeployManifest = DeployManifestV1 | DeployManifestV2;

// The path pattern that matches every push, used for schema 1 and for `push: true` at the root.
export const wholeRepositoryPath = "**";

export type DeployEnvironmentPlan = {
  environment: string;
  // Path patterns of a push that starts an automatic deploy; null when only a person can start it.
  push_paths: readonly string[] | null;
  schedule: readonly string[];
  // True when a schema 2 manifest declares triggers for the environment. Only those environments are
  // checked for required reviewers, because schema 1 keeps its existing behavior.
  declares_triggers: boolean;
};

// Both schemas, converted to one structure organized by environment.
export type DeployPlan = {
  schema_version: "1" | "2";
  adapter: DeployAdapter;
  root: string;
  entrypoint: string;
  runner_profile: string;
  ignore_docs_only: boolean;
  environments: DeployEnvironmentPlan[];
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/;
const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
const rootDeployManifestPath = ".github/deploy.json";

export function isDeployEnvironmentName(value: string): boolean {
  return namePattern.test(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  assertExactKeys(value, expected, "Deploy manifest");
}

// A trigger path is a repository-relative path, or a directory with a trailing /**. A bare "**" is
// not accepted here: a repository-wide trigger is `push: true` at the root.
function triggerPathValid(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const base = value.endsWith("/**") ? value.slice(0, -3) : value;
  return base !== "" && isRepositoryRelativePath(base);
}

export function decodeDeployManifestContent(value: unknown): string {
  return decodeGithubContent(value, "GitHub deploy manifest response is invalid.");
}

function parseSchemaOne(value: Record<string, unknown>): DeployManifestV1 {
  exactKeys(value, [
    "adapter",
    "automatic",
    "entrypoint",
    "environment",
    "ignore_docs_only",
    "runner_profile",
    "schema_version",
  ]);
  if (
    value.schema_version !== "1" ||
    value.adapter !== "source-script" ||
    typeof value.automatic !== "boolean" ||
    typeof value.ignore_docs_only !== "boolean" ||
    typeof value.runner_profile !== "string" ||
    !namePattern.test(value.runner_profile) ||
    typeof value.environment !== "string" ||
    !namePattern.test(value.environment) ||
    typeof value.entrypoint !== "string"
  ) {
    throw new CliError("Deploy manifest is invalid.", 65);
  }

  if (!safeRelativePath(value.entrypoint)) {
    throw new CliError("Source-script deploy manifest requires a safe relative entrypoint.", 65);
  }

  return value as DeployManifestV1;
}

function parseSchedule(value: unknown, environment: string): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw new CliError(`Deploy schedule is invalid for environment ${environment}.`, 65);
  }
  for (const item of value) {
    if (typeof item !== "string") {
      throw new CliError(`Deploy schedule is invalid for environment ${environment}.`, 65);
    }
    // The same parser the scheduler uses, so a cron that cannot run is refused here.
    parseCronSchedule(item, "Deploy schedule");
  }
}

function parseTriggers(value: unknown, environment: string): void {
  const invalid = () =>
    new CliError(`Deploy triggers are invalid for environment ${environment}.`, 65);
  if (!isJsonRecord(value)) {
    throw invalid();
  }
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((key) => key !== "push" && key !== "schedule")) {
    throw invalid();
  }
  if (value.push !== undefined) {
    const push = value.push;
    const isWhole = push === true;
    const isPaths =
      isJsonRecord(push) &&
      Object.keys(push).length === 1 &&
      Array.isArray(push.paths) &&
      push.paths.length > 0 &&
      push.paths.length <= 50 &&
      push.paths.every(triggerPathValid);
    if (!isWhole && !isPaths) {
      throw invalid();
    }
  }
  if (value.schedule !== undefined) {
    parseSchedule(value.schedule, environment);
  }
}

function parseSchemaTwo(value: Record<string, unknown>): DeployManifestV2 {
  exactKeys(value, [
    "adapter",
    "entrypoint",
    "environments",
    "ignore_docs_only",
    "root",
    "runner_profile",
    "schema_version",
  ]);
  const root = value.root;
  if (
    value.schema_version !== "2" ||
    value.adapter !== "source-script" ||
    typeof root !== "string" ||
    (root !== "" && !isRepositoryRelativePath(root)) ||
    typeof value.ignore_docs_only !== "boolean" ||
    typeof value.runner_profile !== "string" ||
    !namePattern.test(value.runner_profile) ||
    typeof value.entrypoint !== "string" ||
    !isJsonRecord(value.environments)
  ) {
    throw new CliError("Deploy manifest is invalid.", 65);
  }
  if (!safeRelativePath(value.entrypoint)) {
    throw new CliError("Source-script deploy manifest requires a safe relative entrypoint.", 65);
  }

  const names = Object.keys(value.environments);
  if (names.length === 0) {
    throw new CliError("Deploy manifest must declare at least one environment.", 65);
  }
  for (const [name, environment] of Object.entries(value.environments)) {
    if (!namePattern.test(name) || !isJsonRecord(environment)) {
      throw new CliError("Deploy manifest environment is invalid.", 65);
    }
    const keys = Object.keys(environment);
    if (keys.some((key) => key !== "triggers")) {
      throw new CliError(`Deploy manifest environment has unknown keys: ${name}.`, 65);
    }
    if (environment.triggers !== undefined) {
      parseTriggers(environment.triggers, name);
    }
  }
  return value as DeployManifestV2;
}

export function parseDeployManifest(value: unknown): DeployManifest {
  if (!isJsonRecord(value)) {
    throw new CliError("Deploy manifest must be an object.", 65);
  }
  return value.schema_version === "2" ? parseSchemaTwo(value) : parseSchemaOne(value);
}

// Converts either schema into the environment-organized plan. A root of "" in schema 2 and every
// schema 1 manifest watch the whole repository.
export function toDeployPlan(manifest: DeployManifest): DeployPlan {
  if (manifest.schema_version === "1") {
    return {
      schema_version: "1",
      adapter: manifest.adapter,
      root: "",
      entrypoint: manifest.entrypoint,
      runner_profile: manifest.runner_profile,
      ignore_docs_only: manifest.ignore_docs_only,
      environments: [
        {
          environment: manifest.environment,
          push_paths: manifest.automatic ? [wholeRepositoryPath] : null,
          schedule: [],
          declares_triggers: false,
        },
      ],
    };
  }

  return {
    schema_version: "2",
    adapter: manifest.adapter,
    root: manifest.root,
    entrypoint: manifest.entrypoint,
    runner_profile: manifest.runner_profile,
    ignore_docs_only: manifest.ignore_docs_only,
    environments: Object.entries(manifest.environments).map(([environment, declared]) => {
      const push = declared.triggers?.push;
      let pushPaths: readonly string[] | null = null;
      if (push === true) {
        pushPaths = manifest.root === "" ? [wholeRepositoryPath] : [`${manifest.root}/**`];
      } else if (push !== undefined) {
        pushPaths = [...push.paths];
      }
      return {
        environment,
        push_paths: pushPaths,
        schedule: [...(declared.triggers?.schedule ?? [])],
        declares_triggers: declared.triggers !== undefined,
      };
    }),
  };
}

export function parseDeployPlan(text: string, repository: string): DeployPlan {
  return toDeployPlan(
    parseDeployManifest(parseJson(text, `Deploy manifest must be valid JSON: ${repository}.`, 65))
  );
}

export type DeploySelection = {
  // The product directory name under projects/. Empty selects the root layout (.github/).
  product?: string;
  // The environment declared by the manifest. Empty is allowed when the manifest declares one.
  environment?: string;
};

export type ResolvedDeployManifest = {
  schema_version: "1" | "2";
  repository: string;
  source_sha: string;
  product: string;
  product_directory: string;
  environment: string;
  adapter: DeployAdapter;
  automatic: boolean;
  push_paths: readonly string[] | null;
  schedule: readonly string[];
  declares_triggers: boolean;
  root: string;
  entrypoint: string;
  ignore_docs_only: boolean;
  runner_profile: string;
  runner_backend: string;
  trust_domain: string;
  runner_labels_json: string;
};

export type TrustedDeployManifestResolver = typeof resolveDeployManifestWithTrustedEngine;

export type TrustedDeployManifestBatchResolver = typeof resolveDeployManifestsWithTrustedEngine;

function selectEnvironment(plan: DeployPlan, requested: string): DeployEnvironmentPlan {
  const names = plan.environments.map((item) => item.environment).join(", ");
  if (requested !== "") {
    const match = plan.environments.find((item) => item.environment === requested);
    if (!match) {
      throw new CliError(
        `Deploy manifest does not declare environment ${requested}. Declared: ${names}.`,
        65
      );
    }
    return match;
  }
  const [only] = plan.environments;
  if (plan.environments.length === 1 && only !== undefined) {
    return only;
  }
  throw new CliError(
    `Deploy environment is required because the manifest declares several: ${names}.`,
    64
  );
}

export async function resolveDeployManifest(
  repository: string,
  sourceSha: string,
  repositoryPolicyValue: unknown,
  runnerPolicyValue: unknown,
  reader: { get(path: string): Promise<unknown> },
  selection: DeploySelection = {}
): Promise<ResolvedDeployManifest> {
  if (!repositoryPattern.test(repository) || !shaPattern.test(sourceSha)) {
    throw new CliError("Deploy manifest source identity is invalid.", 64);
  }
  validateRepositoryCapability(repository, repositoryPolicyValue, "deploy");

  const product = selection.product ?? "";
  if (product !== "" && !isProductName(product)) {
    throw new CliError(`Deploy product name is invalid: ${product}.`, 64);
  }
  // The root layout keeps its manifest in .github/; a product keeps it in its own directory.
  const productDirectory =
    product === "" ? ROOT_MANIFEST_DIRECTORY : `${PRODUCTS_DIRECTORY}/${product}`;
  const manifestPath = product === "" ? rootDeployManifestPath : `${productDirectory}/deploy.json`;
  const manifestResponse = await reader.get(
    `repos/${repository}/contents/${manifestPath}?ref=${sourceSha}`
  );
  const plan = parseDeployPlan(decodeDeployManifestContent(manifestResponse), repository);
  const environment = selectEnvironment(plan, selection.environment ?? "");

  const runnerPolicy = parseRunnerPolicy(runnerPolicyValue);
  const resolvedRunner = resolveRunnerProfile(runnerPolicy, plan.runner_profile);
  if (resolvedRunner.profile.trust_domain !== "privileged") {
    throw new CliError(
      `Deploy runner profile must use the privileged trust domain: ${plan.runner_profile}.`,
      77
    );
  }

  if (plan.entrypoint) {
    await reader.get(`repos/${repository}/contents/${plan.entrypoint}?ref=${sourceSha}`);
  }

  return {
    schema_version: plan.schema_version,
    repository,
    source_sha: sourceSha,
    product,
    product_directory: productDirectory,
    environment: environment.environment,
    adapter: plan.adapter,
    automatic: environment.push_paths !== null,
    push_paths: environment.push_paths,
    schedule: environment.schedule,
    declares_triggers: environment.declares_triggers,
    root: plan.root,
    entrypoint: plan.entrypoint,
    ignore_docs_only: plan.ignore_docs_only,
    runner_profile: plan.runner_profile,
    runner_backend: resolvedRunner.profile.backend,
    trust_domain: resolvedRunner.profile.trust_domain,
    runner_labels_json: JSON.stringify(resolvedRunner.profile.labels),
  };
}

function trustedEngineBinary(): string {
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!workspace && !process.env.AW_ENGINE_BIN) {
    throw new CliError("Trusted Rust deploy manifest resolver is unavailable.", 77);
  }
  return process.env.AW_ENGINE_BIN ??
    join(
      workspace!,
      "rust-engine",
      "target",
      "debug",
      `aw-engine${process.platform === "win32" ? ".exe" : ""}`
    );
}

async function runTrustedManifestCommand(
  command: string,
  args: readonly string[],
  runnerPolicyValue: unknown
): Promise<unknown> {
  const output = await runCommand(
    trustedEngineBinary(),
    [command, ...args],
    {
      input: JSON.stringify(runnerPolicyValue),
      maxBuffer: 1024 * 1024,
      timeoutMs: 5 * 60 * 1000,
    }
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.toString("utf8"));
  } catch {
    throw new CliError("Rust deploy manifest resolver returned invalid JSON.", 65);
  }
  return parsed;
}

export function validateTrustedManifestResult(
  parsed: unknown,
  repository: string,
  sourceSha: string,
  product: string,
  environment?: string
): ResolvedDeployManifest {
  let runnerLabels: unknown;
  try {
    runnerLabels = isJsonRecord(parsed) ? JSON.parse(String(parsed.runner_labels_json)) : undefined;
  } catch {
    runnerLabels = undefined;
  }
  if (
    !isJsonRecord(parsed) ||
    typeof parsed.schema_version !== "string" ||
    !["1", "2"].includes(parsed.schema_version) ||
    parsed.repository !== repository ||
    parsed.source_sha !== sourceSha ||
    parsed.product !== product ||
    (environment !== undefined && environment !== "" && parsed.environment !== environment) ||
    typeof parsed.product !== "string" ||
    typeof parsed.product_directory !== "string" ||
    typeof parsed.environment !== "string" ||
    parsed.adapter !== "source-script" ||
    typeof parsed.automatic !== "boolean" ||
    (parsed.push_paths !== null &&
      (!Array.isArray(parsed.push_paths) ||
        parsed.push_paths.some((path) => typeof path !== "string"))) ||
    !Array.isArray(parsed.schedule) ||
    parsed.schedule.some((schedule) => typeof schedule !== "string") ||
    typeof parsed.declares_triggers !== "boolean" ||
    typeof parsed.root !== "string" ||
    typeof parsed.entrypoint !== "string" ||
    typeof parsed.ignore_docs_only !== "boolean" ||
    typeof parsed.runner_profile !== "string" ||
    typeof parsed.runner_backend !== "string" ||
    parsed.trust_domain !== "privileged" ||
    typeof parsed.runner_labels_json !== "string" ||
    !Array.isArray(runnerLabels) ||
    runnerLabels.some((label) => typeof label !== "string")
  ) {
    throw new CliError("Rust deploy manifest resolver returned an invalid result.", 65);
  }
  return parsed as ResolvedDeployManifest;
}

export async function resolveDeployManifestWithTrustedEngine(
  repository: string,
  sourceSha: string,
  runnerPolicyValue: unknown,
  selection: DeploySelection = {}
): Promise<ResolvedDeployManifest> {
  const parsed = await runTrustedManifestCommand(
    "resolve-deploy-manifest",
    [repository, sourceSha, selection.product ?? "", selection.environment ?? ""],
    runnerPolicyValue
  );
  return validateTrustedManifestResult(
    parsed,
    repository,
    sourceSha,
    selection.product ?? "",
    typeof selection.environment === "string" && selection.environment !== ""
      ? selection.environment
      : undefined
  );
}

export async function resolveDeployManifestsWithTrustedEngine(
  repository: string,
  sourceSha: string,
  runnerPolicyValue: unknown,
  product = ""
): Promise<ResolvedDeployManifest[]> {
  const parsed = await runTrustedManifestCommand(
    "resolve-deploy-manifests",
    [repository, sourceSha, product],
    runnerPolicyValue
  );
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new CliError("Rust deploy manifest resolver returned an invalid result.", 65);
  }
  const resolved = parsed.map((manifest) =>
    validateTrustedManifestResult(manifest, repository, sourceSha, product)
  );
  const environments = new Set(resolved.map((manifest) => manifest.environment));
  if (environments.size !== resolved.length) {
    throw new CliError("Rust deploy manifest resolver returned duplicate environments.", 65);
  }
  return resolved;
}

async function main(): Promise<void> {
  const [repository = "", sourceSha = "", runnerPolicyPath = "policies/runner.json"] =
    process.argv.slice(2);
  const token = process.env.AW_CONTROL_TOKEN ?? "";
  const rawRepositoryPolicy = readRepositoryPolicyText() ?? "";
  if (!token || !rawRepositoryPolicy) {
    throw new CliError("AW_CONTROL_TOKEN and AW_REPOSITORY_POLICY are required.", 77);
  }

  const resolved = await resolveDeployManifestWithTrustedEngine(
    repository,
    sourceSha,
    await readJson(runnerPolicyPath)
  );

  await appendLines(process.env.GITHUB_OUTPUT, [
    `adapter=${resolved.adapter}`,
    `automatic=${resolved.automatic}`,
    `ignore_docs_only=${resolved.ignore_docs_only}`,
    `runner_profile=${resolved.runner_profile}`,
    `runner_backend=${resolved.runner_backend}`,
    `runner_labels_json=${resolved.runner_labels_json}`,
    `trust_domain=${resolved.trust_domain}`,
    `environment=${resolved.environment}`,
    `entrypoint=${resolved.entrypoint}`,
  ]);
  console.log(JSON.stringify(resolved));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
