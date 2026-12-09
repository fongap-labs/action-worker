import { readFile } from "node:fs/promises";
import { readBetaDeployPolicy, resolveBetaDeployTarget } from "./beta-deploy-authorization.ts";
import { isDeployPolicyKey, productPolicyKey } from "./deploy-policy-key.ts";
import { GithubReader, isJsonRecord } from "./github-api.ts";
import { getParameter, resolveParameters } from "./governance-param-resolver.ts";
import { type ContentReader } from "./product-discovery.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

const environmentPattern = /^[a-z][a-z0-9-]{0,63}$/;
const opsPattern = /^[a-z][a-z0-9-]{0,59}-ops$/;

export type CredentialEnvironmentSelection = {
  credential_environment: string;
  create_deployment: boolean;
};

export type CredentialEnvironmentGrant = {
  repository_id: number;
  product: string;
  environment: string;
};

const grantVariableName = "AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS";
const environmentPageSize = 100;
const maximumCredentialEnvironments = 1000;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const productPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Parse one non-sensitive Environment variable that declares existing deploy grants. */
export function parseCredentialEnvironmentGrantValue(value: string): CredentialEnvironmentGrant[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CliError("Deployment credential grant metadata is invalid.", 65);
  }
  if (
    !isJsonRecord(parsed) ||
    Object.keys(parsed).sort().join(",") !== "grants,schema_version" ||
    parsed.schema_version !== 1 ||
    !Array.isArray(parsed.grants) ||
    parsed.grants.length > 100
  ) {
    throw new CliError("Deployment credential grant metadata is invalid.", 65);
  }

  const grants: CredentialEnvironmentGrant[] = [];
  const sources = new Set<string>();
  const repositories = new Set<number>();
  for (const raw of parsed.grants) {
    if (
      !isJsonRecord(raw) ||
      Object.keys(raw).sort().join(",") !== "environment,product,repository_id" ||
      typeof raw.repository_id !== "number" ||
      !Number.isSafeInteger(raw.repository_id) ||
      raw.repository_id < 1 ||
      typeof raw.product !== "string" ||
      (raw.product !== "" && !productPattern.test(raw.product)) ||
      typeof raw.environment !== "string" ||
      !environmentPattern.test(raw.environment)
    ) {
      throw new CliError("Deployment credential grant metadata is invalid.", 65);
    }
    const key = raw.repository_id + ":" + raw.product + ":" + raw.environment;
    if (sources.has(key)) {
      throw new CliError("Deployment credential grant metadata contains a duplicate source.", 65);
    }
    sources.add(key);
    repositories.add(raw.repository_id);
    grants.push({
      repository_id: raw.repository_id,
      product: raw.product,
      environment: raw.environment,
    });
  }
  if (repositories.size > 1) {
    throw new CliError(
      "A credential Environment cannot authorize multiple source repositories.",
      65
    );
  }
  return grants;
}

async function credentialEnvironmentNames(
  controlReader: ContentReader,
  controlRepository: string
): Promise<string[]> {
  if (!repositoryPattern.test(controlRepository)) {
    throw new CliError("Deployment control repository is invalid.", 65);
  }
  const [owner, repository] = controlRepository.split("/");
  const endpoint = "repos/" + owner + "/" + repository + "/environments";
  let expectedCount: number | undefined;
  let page = 1;
  const names: string[] = [];
  const seen = new Set<string>();
  for (;;) {
    const response = await controlReader.get(
      endpoint + "?per_page=" + environmentPageSize + "&page=" + page
    );
    if (
      !isJsonRecord(response) ||
      !Array.isArray(response.environments) ||
      typeof response.total_count !== "number" ||
      !Number.isSafeInteger(response.total_count) ||
      response.total_count < 0 ||
      response.total_count > maximumCredentialEnvironments
    ) {
      throw new CliError("GitHub credential Environment listing is invalid.", 65);
    }
    if (expectedCount === undefined) expectedCount = response.total_count;
    else if (expectedCount !== response.total_count) {
      throw new CliError("Credential Environments changed while being discovered.", 65);
    }
    if (response.environments.length > environmentPageSize) {
      throw new CliError("GitHub credential Environment listing is invalid.", 65);
    }
    for (const raw of response.environments) {
      if (
        !isJsonRecord(raw) ||
        typeof raw.name !== "string" ||
        !environmentPattern.test(raw.name) ||
        seen.has(raw.name)
      ) {
        throw new CliError("GitHub credential Environment listing is invalid.", 65);
      }
      seen.add(raw.name);
      names.push(raw.name);
    }
    if (names.length === expectedCount) break;
    if (response.environments.length === 0 || names.length > (expectedCount ?? 0)) {
      throw new CliError("GitHub credential Environment pagination is incomplete.", 65);
    }
    page += 1;
    if (page > Math.ceil(maximumCredentialEnvironments / environmentPageSize)) {
      throw new CliError("GitHub credential Environment pagination exceeded its safety limit.", 65);
    }
  }
  return names;
}

/**
 * Discover the credential Environment from its own non-sensitive grant declaration.
 * Returns undefined only while no Environment has adopted the dynamic registry.
 * API failures and partial/ambiguous registries fail closed.
 */
export async function discoverDeployCredentialEnvironment(
  sourceReader: ContentReader,
  controlRepository: string,
  sourceRepository: string,
  product: string,
  environment: string,
  controlToken: string,
  controlReader: ContentReader = sourceReader
): Promise<CredentialEnvironmentSelection | undefined> {
  if (
    !repositoryPattern.test(sourceRepository) ||
    !repositoryPattern.test(controlRepository) ||
    typeof product !== "string" ||
    (product !== "" && !productPattern.test(product)) ||
    !environmentPattern.test(environment) ||
    typeof controlToken !== "string" ||
    controlToken.trim() === ""
  ) {
    throw new CliError("Dynamic deployment credential discovery input is invalid.", 65);
  }

  const metadata = await sourceReader.get("repos/" + sourceRepository);
  if (
    !isJsonRecord(metadata) ||
    metadata.full_name !== sourceRepository ||
    typeof metadata.id !== "number" ||
    !Number.isSafeInteger(metadata.id) ||
    metadata.id < 1
  ) {
    throw new CliError("Deploy source repository identity cannot be verified.", 77);
  }

  const names = await credentialEnvironmentNames(controlReader, controlRepository);
  const matching: string[] = [];
  let hasRegistryDeclaration = false;
  for (const name of names) {
    const params = await resolveParameters(
      [
        {
          scope: "environment",
          source: "credential-environment",
          repository: controlRepository,
          environment: name,
        },
      ],
      [{ name: grantVariableName, type: "json" }],
      controlToken,
      async (path) => controlReader.get(path)
    );
    const value = getParameter(params, grantVariableName);
    if (value === undefined) continue;
    hasRegistryDeclaration = true;
    const grants = parseCredentialEnvironmentGrantValue(value);
    if (
      grants.some(
        (grant) =>
          grant.repository_id === metadata.id &&
          grant.product === product &&
          grant.environment === environment
      )
    ) {
      matching.push(name);
    }
  }

  if (!hasRegistryDeclaration) return undefined;
  if (matching.length !== 1) {
    throw new CliError(
      matching.length === 0
        ? "No dynamic credential Environment grant matches this deploy source."
        : "Dynamic credential Environment grants are ambiguous for this deploy source.",
      77
    );
  }
  const credentialEnvironment = matching[0] ?? "";
  return {
    credential_environment: credentialEnvironment,
    create_deployment: credentialEnvironment === environment,
  };
}

/** Central policy cannot be supplied by an untrusted source repository. */
export function selectDeployCredentialEnvironment(
  policy: unknown,
  authorizedEnvironments: Readonly<Record<string, readonly string[]>>,
  repository: string,
  product: string,
  environment: string,
  betaPolicy?: unknown
): CredentialEnvironmentSelection {
  if (environment === "beta") {
    const target = resolveBetaDeployTarget(betaPolicy, repository, product);
    return { credential_environment: target.credential_environment, create_deployment: false };
  }
  const key = productPolicyKey(repository, product);
  if (
    !isDeployPolicyKey(key) ||
    !environmentPattern.test(environment) ||
    !authorizedEnvironments[key]?.includes(environment)
  ) {
    throw new CliError("Deployment credential scope is not authorized.", 77);
  }
  if (!isJsonRecord(policy) || policy.schema_version !== 1 || !isJsonRecord(policy.routes)) {
    throw new CliError("Deployment credential Environment policy is invalid.", 65);
  }
  const opsOwners = new Map<string, string>();
  for (const [routeKey, entry] of Object.entries(policy.routes)) {
    if (!isDeployPolicyKey(routeKey) || !isJsonRecord(entry) || Object.keys(entry).length === 0) {
      throw new CliError("Deployment credential Environment policy entry is invalid.", 65);
    }
    if (!Object.hasOwn(authorizedEnvironments, routeKey)) {
      throw new CliError("Deployment credential Environment policy exceeds deploy grants.", 65);
    }
    for (const [logical, actual] of Object.entries(entry)) {
      if (
        !environmentPattern.test(logical) ||
        !authorizedEnvironments[routeKey]?.includes(logical) ||
        typeof actual !== "string" ||
        !opsPattern.test(actual) ||
        actual.startsWith("beta-")
      ) {
        throw new CliError("Deployment credential Environment route is invalid.", 65);
      }
      const owner = routeKey.split("/").slice(0, 2).join("/");
      const previous = opsOwners.get(actual);
      if (previous && previous !== owner) {
        throw new CliError("Deployment credentials cannot cross repository ops owners.", 65);
      }
      opsOwners.set(actual, owner);
    }
  }
  const route = policy.routes[key] as Record<string, unknown> | undefined;
  const actual = route?.[environment];
  return {
    credential_environment: typeof actual === "string" ? actual : environment,
    create_deployment: actual === undefined,
  };
}

async function main(): Promise<void> {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_REPOSITORY !== "fongap-labs/action-worker" ||
    process.env.GITHUB_REF !== "refs/heads/main" ||
    !process.env.GITHUB_OUTPUT
  ) {
    throw new CliError("Deployment credential route requires approved main-branch Actions.", 77);
  }
  const sourceRepository = process.env.DEPLOY_SOURCE_REPOSITORY ?? "";
  const product = process.env.DEPLOY_PRODUCT ?? "";
  const environment = process.env.DEPLOY_ENVIRONMENT ?? "";
  const routes = JSON.parse(await readFile("policies/deploy-credential-environments.json", "utf8"));
  const policy = JSON.parse(await readFile("policies/deploy-environments.json", "utf8")) as {
    schema_version?: number;
    repositories?: Record<string, string[]>;
  };
  if (policy.schema_version !== 1 || !isJsonRecord(policy.repositories)) {
    throw new CliError("Deployment environment authorization policy is invalid.", 65);
  }

  // Keep the existing deploy authorization and route as a second, independent policy check
  // until the Environment metadata migration is fully verified.
  const authorizedSelection = selectDeployCredentialEnvironment(
    routes,
    policy.repositories,
    sourceRepository,
    product,
    environment,
    environment === "beta" ? readBetaDeployPolicy() : undefined
  );
  let dynamicSelection: CredentialEnvironmentSelection | undefined;
  if (environment !== "beta") {
    const sourceToken = process.env.AW_SOURCE_TOKEN ?? "";
    const controlToken = process.env.AW_CONTROL_TOKEN ?? "";
    if (!sourceToken.trim()) {
      throw new CliError("Dynamic deployment source identity token is missing.", 77);
    }
    if (!controlToken.trim()) {
      throw new CliError("Dynamic deployment control Environment token is missing.", 77);
    }
    const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
    const sourceReader = new GithubReader(apiUrl, sourceToken);
    const controlReader = new GithubReader(apiUrl, controlToken);
    dynamicSelection = await discoverDeployCredentialEnvironment(
      sourceReader,
      process.env.GITHUB_REPOSITORY ?? "",
      sourceRepository,
      product,
      environment,
      controlToken,
      controlReader
    );
    if (
      dynamicSelection &&
      dynamicSelection.credential_environment !== authorizedSelection.credential_environment
    ) {
      throw new CliError(
        "Dynamic credential Environment does not match the currently authorized route.",
        77
      );
    }
  }

  const selection = dynamicSelection ?? authorizedSelection;
  if (!dynamicSelection && environment !== "beta") {
    console.log("Legacy deployment route used; dynamic Environment grants are not configured yet.");
  }

  await appendLines(process.env.GITHUB_OUTPUT, [
    "credential_environment=" + selection.credential_environment,
    "create_deployment=" + selection.create_deployment,
  ]);
  console.log("Deployment credential Environment selected by central policy; no Secret accessed.");
}

if (isMain(import.meta.url)) main().catch(handleError);
