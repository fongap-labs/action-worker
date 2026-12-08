import { readFile } from "node:fs/promises";
import { GithubReader, isJsonRecord } from "./github-api.ts";
import {
  discoverOrganizationRepositoryMetadata,
  type OrganizationRepositoryMetadata,
} from "./organization-repository-discovery.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

// Organization discovery is read-only and does not grant repository capabilities.
// AW_REPOSITORY_POLICY and the existing task/deploy policy files remain authoritative.
export type ConfigAuditSummary = {
  schema_version: 1;
  mode: "read-only-source";
  repositories_scanned: number;
  public_repositories: number;
  private_repositories: number;
  source_manifests: number;
  deploy_source_manifests: number;
  declared_deploy_secret_names: number;
  declared_deploy_variable_names: number;
  deploy_policy_status: "not-verified";
  declared_secret_names: number;
  declared_variable_names: number;
  variable_policy_status: "not-defined-by-task-secret-policy";
  policy_excess_names: number;
  invalid_declarations: number;
  credential_type_review_candidates: number;
  storage_presence: "unverified";
  organization_inheritance: "unverified";
  environment_protection: "unverified";
  consumer_behavior: "unverified";
  automatic_writes: false;
};

const repositoryPattern = /^fongap-labs\/[A-Za-z0-9_.-]+$/;
const secretNamePattern = /^[A-Z][A-Z0-9_]*$/;
const declarationPattern =
  /^projects\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/\.(secrets|vars)\.(required|allowed)$/;
const deployDeclarationPattern =
  /^(?:projects\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/|\.github\/)deploy\.(secrets|vars)\.(required|allowed)$/;

export function parseSecretNames(input: string): { names: string[]; invalid: number } {
  const names = new Set<string>();
  let invalid = 0;
  for (const raw of input.split(/\r?\n/)) {
    const name = raw.replace(/#.*/, "").trim();
    if (name === "") continue;
    if (!secretNamePattern.test(name) || /^(AW_|GITHUB_|RUNNER_|ACTIONS_)/.test(name)) {
      invalid++;
      continue;
    }
    if (names.has(name)) invalid++;
    names.add(name);
  }
  return { names: [...names], invalid };
}

export function sourceManifest(
  path: string
): { project: string; dataClass: "secret" | "variable"; kind: string } | null {
  const match = declarationPattern.exec(path);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return {
    project: match[1],
    dataClass: match[2] === "secrets" ? "secret" : "variable",
    kind: match[3],
  };
}

export function deploySourceManifest(
  path: string
): { project: string; dataClass: "secret" | "variable"; kind: string } | null {
  const match = deployDeclarationPattern.exec(path);
  if (!match?.[2] || !match[3]) return null;
  return {
    project: match[1] ?? "__repository__",
    dataClass: match[2] === "secrets" ? "secret" : "variable",
    kind: match[3],
  };
}

export function policyDeclarationCheck(
  declared: readonly string[],
  policy: unknown,
  repository: string,
  project: string
): { excess: number; typeReview: number } {
  const tasks = isJsonRecord(policy) ? policy.tasks : undefined;
  const repoPolicy = isJsonRecord(tasks) ? tasks[repository] : undefined;
  const projectPolicy = isJsonRecord(repoPolicy) ? repoPolicy[project] : undefined;
  const allow = new Set<string>();
  if (isJsonRecord(projectPolicy)) {
    for (const field of ["required", "allowed"]) {
      const values = projectPolicy[field];
      if (Array.isArray(values)) {
        for (const value of values) if (typeof value === "string") allow.add(value);
      }
    }
  }
  const aliases = isJsonRecord(projectPolicy) ? projectPolicy.aliases : undefined;
  let typeReview = 0;
  if (isJsonRecord(aliases)) {
    for (const [name, target] of Object.entries(aliases)) {
      if (/ACCESS_KEY/.test(name) && typeof target === "string" && /API_TOKEN/.test(target)) {
        typeReview++;
      }
    }
  }
  return { excess: declared.filter((name) => !allow.has(name)).length, typeReview };
}

function getText(value: unknown, key: string): string {
  if (!isJsonRecord(value) || typeof value[key] !== "string") {
    throw new CliError("Configuration audit received malformed GitHub metadata.", 65);
  }
  return value[key] as string;
}

function decodeBlob(value: unknown): string {
  if (!isJsonRecord(value) || value.encoding !== "base64") {
    throw new CliError("Configuration audit received an unsupported source file.", 65);
  }
  const contents = getText(value, "content").replace(/\s/g, "");
  // Bound source file size; never write source contents into public logs or artifacts.
  if (contents.length > 131072) {
    throw new CliError("Configuration audit source manifest is too large.", 65);
  }
  return Buffer.from(contents, "base64").toString("utf8");
}

export async function auditSources(
  reader: Pick<GithubReader, "get">,
  repositories: readonly OrganizationRepositoryMetadata[],
  taskPolicy: unknown
): Promise<ConfigAuditSummary> {
  const summary: ConfigAuditSummary = {
    schema_version: 1,
    mode: "read-only-source",
    repositories_scanned: 0,
    public_repositories: 0,
    private_repositories: 0,
    source_manifests: 0,
    deploy_source_manifests: 0,
    declared_deploy_secret_names: 0,
    declared_deploy_variable_names: 0,
    deploy_policy_status: "not-verified",
    declared_secret_names: 0,
    declared_variable_names: 0,
    variable_policy_status: "not-defined-by-task-secret-policy",
    policy_excess_names: 0,
    invalid_declarations: 0,
    credential_type_review_candidates: 0,
    storage_presence: "unverified",
    organization_inheritance: "unverified",
    environment_protection: "unverified",
    consumer_behavior: "unverified",
    automatic_writes: false,
  };
  for (const repository of repositories) {
    const repositoryName = repository.fullName;
    const defaultBranch = repository.defaultBranch;
    if (
      !repositoryPattern.test(repositoryName) ||
      !Number.isSafeInteger(repository.id) ||
      repository.id < 1 ||
      typeof repository.isPrivate !== "boolean" ||
      repository.isArchived ||
      typeof defaultBranch !== "string" ||
      defaultBranch.length === 0
    ) {
      throw new CliError("Configuration audit target is invalid.", 65);
    }
    if (repository.isPrivate) summary.private_repositories++;
    else summary.public_repositories++;

    const commit = await reader.get(
      `repos/${repositoryName}/commits/${encodeURIComponent(defaultBranch)}`
    );
    const sha = getText(commit, "sha");
    const commitDetails = isJsonRecord(commit) ? commit.commit : undefined;
    const treeDetails = isJsonRecord(commitDetails) ? commitDetails.tree : undefined;
    const treeSha = getText(treeDetails, "sha");
    if (!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(treeSha)) {
      throw new CliError("Configuration audit received an invalid source SHA.", 65);
    }
    const tree = await reader.get(`repos/${repositoryName}/git/trees/${treeSha}?recursive=1`);
    if (!isJsonRecord(tree) || tree.truncated !== false || !Array.isArray(tree.tree)) {
      throw new CliError("Configuration audit tree is incomplete.", 65);
    }
    // A source file is pinned by its blob SHA, not by a mutable main branch path.
    const entries = tree.tree as unknown[];
    const projects = new Map<string, Set<string>>();
    const variableProjects = new Map<string, Set<string>>();
    const deploySecretProjects = new Map<string, Set<string>>();
    const deployVariableProjects = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (!isJsonRecord(entry) || entry.type !== "blob") continue;
      const path = getText(entry, "path");
      const manifest = sourceManifest(path);
      const deployment = deploySourceManifest(path);
      if (!manifest && !deployment) continue;
      const declaration = manifest ?? deployment;
      if (!declaration) continue;
      const blobSha = getText(entry, "sha");
      if (!/^[a-f0-9]{40}$/.test(blobSha)) {
        throw new CliError("Configuration audit blob identity is invalid.", 65);
      }
      const value = await reader.get(`repos/${repositoryName}/git/blobs/${blobSha}`);
      const parsed = parseSecretNames(decodeBlob(value));
      const target = deployment
        ? declaration.dataClass === "secret"
          ? deploySecretProjects
          : deployVariableProjects
        : declaration.dataClass === "secret"
          ? projects
          : variableProjects;
      const names = target.get(declaration.project) ?? new Set<string>();
      for (const name of parsed.names) names.add(name);
      target.set(declaration.project, names);
      summary.source_manifests++;
      if (deployment) summary.deploy_source_manifests++;
      summary.invalid_declarations += parsed.invalid;
    }
    for (const names of deploySecretProjects.values()) {
      summary.declared_deploy_secret_names += names.size;
    }
    for (const names of deployVariableProjects.values()) {
      summary.declared_deploy_variable_names += names.size;
    }
    for (const names of variableProjects.values()) {
      summary.declared_variable_names += names.size;
    }
    for (const [project, names] of projects) {
      const checked = policyDeclarationCheck([...names], taskPolicy, repositoryName, project);
      summary.declared_secret_names += names.size;
      summary.policy_excess_names += checked.excess;
      summary.credential_type_review_candidates += checked.typeReview;
    }
    summary.repositories_scanned++;
  }
  return summary;
}

async function main(): Promise<void> {
  const token = process.env.AW_CONFIG_AUDIT_READ_TOKEN;
  if (!token) throw new CliError("An organization metadata audit identity is required.", 77);
  const policy: unknown = JSON.parse(await readFile("policies/task-secrets.json", "utf8"));
  const organization = process.env.GITHUB_REPOSITORY_OWNER ?? "";
  if (!organization) throw new CliError("Organization identity is unavailable.", 77);
  const reader = new GithubReader(process.env.GITHUB_API_URL || "https://api.github.com", token, {
    attemptLimit: 3,
  });
  // All output is aggregate-only. Public control-repository logs must not reveal private config.
  try {
    const discovered = await discoverOrganizationRepositoryMetadata(reader, organization);
    const repositories = discovered.filter(
      (repository) => !repository.isArchived && repository.defaultBranch !== null
    );
    if (repositories.length === 0) {
      throw new CliError("Organization discovery returned no active source repositories.", 77);
    }
    const summary = await auditSources(reader, repositories, policy);
    console.log(
      JSON.stringify(
        {
          ...summary,
          repositories_discovered: discovered.length,
          archived_repositories_skipped: discovered.filter((repository) => repository.isArchived)
            .length,
          repositories_without_default_branch_skipped: discovered.filter(
            (repository) => !repository.isArchived && repository.defaultBranch === null
          ).length,
        },
        null,
        2
      )
    );
  } catch {
    throw new CliError("Read-only configuration audit incomplete; no results published.", 77);
  }
}

if (isMain(import.meta.url)) main().catch(handleError);
