import { type GithubReader, getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

const pageSize = 100;
const maximumPages = 20;
const organizationPattern = /^[A-Za-z0-9_.-]+$/;
const repositoryNamePattern = /^[A-Za-z0-9_.-]+$/;

type Reader = Pick<GithubReader, "get">;

export type OrganizationRepositoryMetadata = {
  id: number;
  fullName: string;
  isPrivate: boolean;
  isFork?: boolean;
  visibility?: string;
  isArchived: boolean;
  defaultBranch: string | null;
};

function parseRepository(value: unknown, organization: string): OrganizationRepositoryMetadata {
  if (!isJsonRecord(value)) {
    throw new CliError("Organization repository metadata is invalid.", 65);
  }

  const id = value.id;
  const fullName = getJsonString(value, "full_name");
  const [owner, repositoryName, ...extra] = fullName.split("/");
  const defaultBranch = value.default_branch;
  if (
    !Number.isSafeInteger(id) ||
    (id as number) < 1 ||
    !owner ||
    owner.toLowerCase() !== organization.toLowerCase() ||
    !repositoryName ||
    !repositoryNamePattern.test(repositoryName) ||
    extra.length > 0 ||
    typeof value.private !== "boolean" ||
    typeof value.archived !== "boolean" ||
    (defaultBranch !== null && (typeof defaultBranch !== "string" || defaultBranch.length === 0))
  ) {
    throw new CliError("Organization repository metadata is invalid.", 65);
  }

  return {
    id: id as number,
    fullName,
    isPrivate: value.private,
    ...(typeof value.fork === "boolean" ? { isFork: value.fork } : {}),
    ...(typeof value.visibility === "string" ? { visibility: value.visibility } : {}),
    isArchived: value.archived,
    defaultBranch: typeof defaultBranch === "string" ? defaultBranch : null,
  };
}

/** Reads repository identity and lifecycle metadata only; it does not grant capabilities. */
export async function discoverOrganizationRepositoryMetadata(
  reader: Reader,
  organization: string
): Promise<OrganizationRepositoryMetadata[]> {
  if (!organizationPattern.test(organization)) {
    throw new CliError("Organization name is invalid.", 64);
  }

  const repositories: OrganizationRepositoryMetadata[] = [];
  const repositoryIds = new Set<number>();
  const repositoryNames = new Set<string>();

  for (let page = 1; page <= maximumPages; page += 1) {
    const response = await reader.get(
      `orgs/${organization}/repos?per_page=${pageSize}&page=${page}&type=all`
    );
    if (!Array.isArray(response) || response.length > pageSize) {
      throw new CliError("Organization repository discovery returned an invalid page.", 65);
    }

    for (const value of response) {
      const repository = parseRepository(value, organization);
      const normalizedName = repository.fullName.toLowerCase();
      if (repositoryIds.has(repository.id) || repositoryNames.has(normalizedName)) {
        throw new CliError("Organization repository discovery returned duplicate identities.", 65);
      }
      repositoryIds.add(repository.id);
      repositoryNames.add(normalizedName);
      repositories.push(repository);
    }

    if (response.length < pageSize) {
      return repositories.sort((left, right) => {
        const leftName = left.fullName.toLowerCase();
        const rightName = right.fullName.toLowerCase();
        return leftName < rightName ? -1 : leftName > rightName ? 1 : 0;
      });
    }
  }

  throw new CliError("Organization repository discovery exceeded the approved page limit.", 77);
}
