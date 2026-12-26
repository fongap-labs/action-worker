import { readFileSync } from "node:fs";
import { isJsonRecord } from "./github-api.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

export const repositoryCapabilities = [
  "pr",
  "task",
  "merge-queue",
  "release-source",
  "release-target",
  "deploy",
] as const;

export type RepositoryCapability = (typeof repositoryCapabilities)[number];
const canonicalPolicyFile = "policies/repository-access.json";
const repositoryPattern = /^([A-Za-z0-9_.-]+)\/[A-Za-z0-9_.-]+$/;
const ownerPattern = /^[A-Za-z0-9_.-]+$/;

export type RepositoryPolicyContext = {
  organization: string;
  grants: Record<string, RepositoryCapability[]>;
  excluded_repositories: string[];
};

export function resolveRepositoryPolicyOwner(repository: string, ownerValue?: string): string {
  const repositoryOwner = repositoryPattern.exec(repository)?.[1] ?? "";
  const configuredOwner = ownerValue?.trim() ?? "";
  if (
    (repository.trim() !== "" && !repositoryOwner) ||
    (configuredOwner !== "" && !ownerPattern.test(configuredOwner)) ||
    (repositoryOwner !== "" &&
      configuredOwner !== "" &&
      repositoryOwner.toLowerCase() !== configuredOwner.toLowerCase())
  ) {
    throw new CliError("::error::GitHub repository owner context is invalid.", 65);
  }
  const owner = repositoryOwner || configuredOwner;
  if (!owner || !ownerPattern.test(owner)) {
    throw new CliError("::error::GitHub repository owner context is unavailable.", 65);
  }
  return owner;
}

export function readRepositoryPolicyOwner(): string {
  return resolveRepositoryPolicyOwner(
    process.env.GITHUB_REPOSITORY ?? "",
    process.env.GITHUB_REPOSITORY_OWNER
  );
}

function belongsToOwner(repository: string, owner: string): boolean {
  return repository.split("/")[0]?.toLowerCase() === owner.toLowerCase();
}

export function parseVersionedRepositoryPolicy(
  value: unknown,
  owner: string
): RepositoryPolicyContext {
  if (
    !ownerPattern.test(owner) ||
    !isJsonRecord(value) ||
    value.schema_version !== 1 ||
    typeof value.organization !== "string" ||
    value.organization.toLowerCase() !== owner.toLowerCase() ||
    !isJsonRecord(value.grants) ||
    !Array.isArray(value.excluded_repositories)
  ) {
    throw new CliError("::error::Repository access policy schema is invalid.", 65);
  }
  let grants: Record<string, RepositoryCapability[]>;
  try {
    grants = parseRepositoryPolicy(value.grants);
  } catch {
    throw new CliError("::error::Repository access policy schema is invalid.", 65);
  }
  if (Object.keys(grants).some((name) => !belongsToOwner(name, owner))) {
    throw new CliError("::error::Repository access policy contains an outside organization.", 65);
  }
  const exclusions = value.excluded_repositories;
  if (
    !exclusions.every(
      (name) =>
        typeof name === "string" && repositoryPattern.test(name) && belongsToOwner(name, owner)
    ) ||
    new Set(exclusions).size !== exclusions.length
  ) {
    throw new CliError("::error::Repository access policy exclusions are invalid.", 65);
  }
  return {
    organization: owner,
    grants,
    excluded_repositories: exclusions as string[],
  };
}

function readVersionedRepositoryPolicy(owner: string): RepositoryPolicyContext {
  const raw = readFileSync(canonicalPolicyFile, "utf8");
  let data: unknown;
  try {
    data = JSON.parse(raw) as unknown;
  } catch {
    throw new CliError("::error::Repository access policy is invalid JSON.", 65);
  }
  return parseVersionedRepositoryPolicy(data, owner);
}

/**
 * Reject split policy state while the versioned mapping remains a migration fallback.
 * The Actions Environment variable is synchronized after the policy commit lands, so it
 * briefly lags behind on the default branch. A lagging value only narrows access, which is
 * accepted; any grant absent from the versioned policy is still rejected.
 */
export function assertRepositoryPoliciesMatch(configured: unknown, versioned: unknown): void {
  const normalize = (value: unknown): Record<string, RepositoryCapability[]> =>
    Object.fromEntries(
      Object.entries(parseRepositoryPolicy(value))
        .map(([repository, capabilities]) => [repository, [...capabilities].sort()] as const)
        .sort(([left], [right]) => left.localeCompare(right))
    );
  const configuredPolicy = normalize(configured);
  const versionedPolicy = normalize(versioned);
  const widened = Object.entries(configuredPolicy).some(([repository, capabilities]) =>
    capabilities.some((capability) => !versionedPolicy[repository]?.includes(capability))
  );
  if (widened) {
    throw new CliError(
      "::error::AW_REPOSITORY_POLICY differs from the versioned migration fallback.",
      65
    );
  }
}

export function assertRuntimeRepositoryPolicyConfigured(
  rawPolicy: string,
  isActionsRuntime: boolean
): void {
  if (isActionsRuntime && !rawPolicy.trim()) {
    throw new CliError("::error::AW_REPOSITORY_POLICY is required in GitHub Actions.", 65);
  }
}

/** Read the protected runtime policy; use the migration fallback only outside GitHub Actions. */
export function readRepositoryPolicyContext(): RepositoryPolicyContext {
  const owner = readRepositoryPolicyOwner();
  const rawConfigured = process.env.AW_REPOSITORY_POLICY ?? "";
  assertRuntimeRepositoryPolicyConfigured(rawConfigured, process.env.GITHUB_ACTIONS === "true");
  const configured = readConfiguredRepositoryPolicyText(rawConfigured, owner);
  const versioned = readVersionedRepositoryPolicy(owner);
  if (configured) {
    assertRepositoryPoliciesMatch(JSON.parse(configured) as unknown, versioned.grants);
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    const source = configured ? "configured Actions environment" : "versioned migration fallback";
    console.log(`Repository policy source: ${source}.`);
  }
  return {
    organization: owner,
    grants: configured
      ? (JSON.parse(configured) as Record<string, RepositoryCapability[]>)
      : versioned.grants,
    excluded_repositories: versioned.excluded_repositories,
  };
}

export function readRepositoryPolicyText(): string {
  const fixture = process.env.NODE_TEST_CONTEXT ? process.env.AW_REPOSITORY_POLICY : "";
  if (fixture) {
    let value: unknown;
    try {
      value = JSON.parse(fixture) as unknown;
    } catch {
      throw new CliError("::error::Test repository policy fixture is invalid JSON.", 65);
    }
    return JSON.stringify(parseRepositoryPolicy(value));
  }
  return JSON.stringify(readRepositoryPolicyContext().grants);
}

const capabilitySet = new Set<string>(repositoryCapabilities);

export function readConfiguredRepositoryPolicyText(raw: string, owner: string): string | undefined {
  if (!raw.trim()) return undefined;
  if (!ownerPattern.test(owner)) {
    throw new CliError("::error::GitHub repository owner context is invalid.", 65);
  }

  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new CliError("::error::AW_REPOSITORY_POLICY is invalid JSON.", 65);
  }

  let policy: Record<string, RepositoryCapability[]>;
  try {
    policy = parseRepositoryPolicy(value);
  } catch {
    throw new CliError("::error::AW_REPOSITORY_POLICY has an invalid schema.", 65);
  }
  if (Object.keys(policy).some((repository) => !belongsToOwner(repository, owner))) {
    throw new CliError(
      "::error::AW_REPOSITORY_POLICY contains a repository outside the authorized owner.",
      65
    );
  }
  return JSON.stringify(policy);
}

export function parseRepositoryPolicy(value: unknown): Record<string, RepositoryCapability[]> {
  if (!isJsonRecord(value) || Object.keys(value).length === 0) {
    throw new CliError(
      "::error::AW_REPOSITORY_POLICY must be a non-empty repository policy JSON object.",
      65
    );
  }
  const policy: Record<string, RepositoryCapability[]> = {};
  for (const [repository, rawCapabilities] of Object.entries(value)) {
    if (!repositoryPattern.test(repository)) {
      throw new CliError(`::error::Invalid repository in AW_REPOSITORY_POLICY: ${repository}.`, 65);
    }
    if (
      !Array.isArray(rawCapabilities) ||
      rawCapabilities.length === 0 ||
      !rawCapabilities.every((item) => typeof item === "string" && capabilitySet.has(item)) ||
      new Set(rawCapabilities).size !== rawCapabilities.length
    ) {
      throw new CliError(
        `::error::Invalid capabilities for repository in AW_REPOSITORY_POLICY: ${repository}.`,
        65
      );
    }
    policy[repository] = rawCapabilities as RepositoryCapability[];
  }
  return policy;
}

/** Archived managed repositories are read-only and cannot accept statuses, dispatches or issues. */
export function isArchivedRepository(value: unknown): boolean {
  return isJsonRecord(value) && value.archived === true;
}

export function repositoriesForCapability(
  value: unknown,
  capability: RepositoryCapability
): string[] {
  const policy = parseRepositoryPolicy(value);
  return Object.entries(policy)
    .filter(([, capabilities]) => capabilities.includes(capability))
    .map(([repository]) => repository)
    .sort();
}

/**
 * Ignore only known managed wake-up targets lacking the requested capability.
 * Full cron sweeps, invalid hints and new repositories still run every scan.
 */
export function shouldRunIntakeCapability(
  value: unknown,
  capability: RepositoryCapability,
  requested: string
): boolean {
  const policy = parseRepositoryPolicy(value);
  if (!requested || !Object.hasOwn(policy, requested)) return true;
  return policy[requested]!.includes(capability);
}

/** True when the policy grants the capability; unlike validateRepositoryCapability it never throws for a missing grant. */
export function hasRepositoryCapability(
  repository: string,
  value: unknown,
  capability: RepositoryCapability
): boolean {
  return parseRepositoryPolicy(value)[repository]?.includes(capability) ?? false;
}

export function validateRepositoryCapability(
  repository: string,
  value: unknown,
  capability: RepositoryCapability
): void {
  if (!repositoryPattern.test(repository)) {
    throw new CliError("::error::Invalid repository. Enter it as owner/name.", 64);
  }
  const policy = parseRepositoryPolicy(value);
  if (!policy[repository]?.includes(capability)) {
    throw new CliError(`::error::Repository is not allowed for ${capability}.`, 77);
  }
}

/**
 * Read-only intake token needs the control repository plus the policy's scoped names.
 * Preserve the original union and order, without asking GitHub App for duplicate repos.
 */
export function intakeReadRepositoryNames(
  controlRepository: string,
  policyRepositoryNames: readonly string[]
): string {
  if (!repositoryPattern.test(controlRepository)) {
    throw new CliError("::error::Intake control repository must be owner/repository.", 65);
  }
  const controlName = controlRepository.split("/")[1]!;
  if (
    policyRepositoryNames.some(
      (name) => !/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === ".."
    )
  ) {
    throw new CliError("::error::Intake scope contains invalid repository names.", 65);
  }
  return [...new Set([controlName, ...policyRepositoryNames])].join(",");
}

// Manual input only. Authorization still belongs to resolve-github-api-scope.
export function manualSourceRepository(input: string, owner: string): string {
  const name = input.trim();
  const repository = name.includes("/") ? name : `${owner}/${name}`;
  if (!repositoryPattern.test(repository) || !belongsToOwner(repository, owner) ||
      repository.split("/").some((part) => part === "." || part === "..")) {
    throw new CliError("请填写本组织的仓库名或 owner/name，不能填写网址或分支。", 64);
  }
  return repository;
}

async function main(): Promise<void> {
  const [command, first = "", second = ""] = process.argv.slice(2);
  if (command === "manual-source") {
    const repository = manualSourceRepository(process.env.SOURCE_INPUT ?? "", readRepositoryPolicyOwner());
    await appendLines(process.env.GITHUB_OUTPUT, [
      `repository=${repository}`,
      `repository_name=${repository.slice(repository.indexOf("/") + 1)}`,
    ]);
    return;
  }
  const policy = JSON.parse(readRepositoryPolicyText()) as Record<string, RepositoryCapability[]>;

  if (command === "list" && capabilitySet.has(first)) {
    const repositories = repositoriesForCapability(policy, first as RepositoryCapability);
    if (repositories.length === 0) {
      throw new CliError(
        `::error::AW_REPOSITORY_POLICY has no repositories with capability: ${first}.`,
        65
      );
    }
    const controlOwner = (process.env.GITHUB_REPOSITORY ?? "").split("/")[0] ?? "";
    const repositoryNames = repositories.map((repository) => {
      const [owner = "", name = ""] = repository.split("/");
      if (!controlOwner || owner.toLowerCase() !== controlOwner.toLowerCase() || !name) {
        throw new CliError(
          `::error::GitHub App repository scope must stay within ${controlOwner || "the control owner"}.`,
          77
        );
      }
      return name;
    });
    await appendLines(process.env.GITHUB_OUTPUT, [
      `repositories=${JSON.stringify(repositories)}`,
      `repositories_csv=${repositoryNames.join(",")}`,
      `read_repositories_csv=${intakeReadRepositoryNames(process.env.GITHUB_REPOSITORY ?? "", repositoryNames)}`,
      `scan=${shouldRunIntakeCapability(
        policy,
        first as RepositoryCapability,
        process.env.AW_INTAKE_TARGET_REPOSITORY ?? ""
      )}`,
    ]);
    console.log(`Repository policy resolved: ${first} -> ${repositories.length} repositories.`);
    return;
  }

  if (command === "validate" && capabilitySet.has(second)) {
    validateRepositoryCapability(first, policy, second as RepositoryCapability);
    console.log(`Repository policy validated: ${first} -> ${second}.`);
    return;
  }

  throw new CliError(
    "Usage: repository-policy.ts <manual-source | list CAPABILITY | validate REPOSITORY CAPABILITY>",
    64
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
