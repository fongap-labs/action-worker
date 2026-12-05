/**
 * Dynamic repository discovery via GitHub API and repository capability variables.
 * Replaces hardcoded grants in policies/repository-access.json.
 */

import { getGithubJson, getJsonString, isJsonRecord } from "./github-api.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";

export type RepositoryCapability = {
  pr?: boolean;
  task?: boolean;
  "release-source"?: boolean;
  "release-target"?: boolean;
  deploy?: boolean;
};

export type DiscoveredRepository = {
  id: number;
  full_name: string;
  visibility: "public" | "private";
  archived: boolean;
  default_branch: string;
  capabilities: RepositoryCapability;
};

export async function discoverOrganizationRepositories(
  organization: string,
  token: string
): Promise<DiscoveredRepository[]> {
  const repos: DiscoveredRepository[] = [];
  let page = 1;
  const perPage = 100;

  while (true) {
    const data = await getGithubJson(
      `orgs/${organization}/repos?per_page=${perPage}&page=${page}&type=all`,
      token
    );
    if (!Array.isArray(data) || data.length === 0) break;

    for (const repo of data) {
      if (!isJsonRecord(repo)) continue;
      const fullName = getJsonString(repo, "full_name");
      const id = repo.id;
      const visibility = repo.private === true ? "private" : "public";
      const archived = repo.archived === true;
      const defaultBranch = getJsonString(repo, "default_branch");
      if (!fullName || typeof id !== "number" || !defaultBranch) continue;
      if (archived) continue;
      const capabilities = await discoverRepositoryCapabilities(fullName, token);
      repos.push({
        id,
        full_name: fullName,
        visibility,
        archived,
        default_branch: defaultBranch,
        capabilities,
      });
    }

    if (data.length < perPage) break;
    page++;
  }
  return repos;
}

export async function discoverRepositoryCapabilities(
  repository: string,
  token: string
): Promise<RepositoryCapability> {
  try {
    const data = await getGithubJson(`repos/${repository}/actions/variables`, token);
    if (!isJsonRecord(data) || !Array.isArray(data.variables)) return {};
    const caps: RepositoryCapability = {};
    for (const v of data.variables) {
      if (!isJsonRecord(v)) continue;
      const name = getJsonString(v, "name");
      const value = getJsonString(v, "value");
      if (value === "true") {
        if (name === "AW_CAP_PR") caps.pr = true;
        if (name === "AW_CAP_TASK") caps.task = true;
        if (name === "AW_CAP_RELEASE_SOURCE") caps["release-source"] = true;
        if (name === "AW_CAP_RELEASE_TARGET") caps["release-target"] = true;
        if (name === "AW_CAP_DEPLOY") caps.deploy = true;
      }
    }
    return caps;
  } catch {
    return {};
  }
}

export function repositoriesWithCapability(
  repos: DiscoveredRepository[],
  capability: keyof RepositoryCapability
): DiscoveredRepository[] {
  return repos.filter((r) => r.capabilities[capability] === true);
}

export function resolveRepositoryNames(repos: DiscoveredRepository[]): string[] {
  return repos
    .map((r) => r.full_name.split("/")[1]!)
    .filter(Boolean)
    .sort();
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const organization = process.env.GITHUB_REPOSITORY_OWNER ?? "";
  const token = process.env.GH_TOKEN ?? process.env.AW_CONTROL_TOKEN ?? "";
  if (!organization || !token) {
    throw new CliError("::error::GITHUB_REPOSITORY_OWNER and GH_TOKEN are required.", 64);
  }

  if (command === "list") {
    const capability = args[0] as keyof RepositoryCapability | undefined;
    const repos = await discoverOrganizationRepositories(organization, token);
    const filtered = capability ? repositoriesWithCapability(repos, capability) : repos;
    const names = resolveRepositoryNames(filtered);
    await appendLines(process.env.GITHUB_OUTPUT, [
      `repositories=${JSON.stringify(filtered.map((r) => r.full_name))}`,
      `repositories_csv=${names.join(",")}`,
      `count=${filtered.length}`,
    ]);
    console.log(
      `Discovered ${filtered.length} repositories${capability ? ` with capability ${capability}` : ""}.`
    );
    return;
  }

  if (command === "validate") {
    const repository = args[0];
    const capability = args[1] as keyof RepositoryCapability | undefined;
    if (!repository) {
      throw new CliError("::error::Repository is required for validation.", 64);
    }
    const repos = await discoverOrganizationRepositories(organization, token);
    const repo = repos.find((r) => r.full_name === repository);
    if (!repo) {
      throw new CliError(`::error::Repository not found or not managed: ${repository}.`, 77);
    }
    if (capability && !repo.capabilities[capability]) {
      throw new CliError(
        `::error::Repository does not have capability ${capability}: ${repository}.`,
        77
      );
    }
    console.log(
      `Repository validated: ${repository}${capability ? ` with capability ${capability}` : ""}.`
    );
    return;
  }

  throw new CliError(
    "Usage: governance-discovery-engine.ts <list [CAPABILITY] | validate REPOSITORY [CAPABILITY]>",
    64
  );
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
