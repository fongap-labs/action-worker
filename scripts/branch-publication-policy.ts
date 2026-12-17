import { readFileSync } from "node:fs";
import { getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { hasRepositoryCapability, readRepositoryPolicyText } from "./repository-policy.ts";
import { CliError } from "./runtime-command.ts";

export function readBranchPolicy(): unknown {
  return JSON.parse(readFileSync(new URL("../policies/rulesets.json", import.meta.url), "utf8"));
}

/** Release channel roles are semantic; branch names never select a channel. */
export const releaseRoles = ["stable", "beta"] as const;
export type BranchRole = string;

function branchNames(policy: unknown = readBranchPolicy()): Record<BranchRole, string> {
  const source =
    isJsonRecord(policy) && Object.hasOwn(policy, "branch_roles") ? policy : readBranchPolicy();
  if (!isJsonRecord(source) || !isJsonRecord(source.branch_roles)) {
    throw new CliError("Managed branch role policy is invalid.", 65);
  }
  const entries = Object.entries(source.branch_roles);
  const names: Record<BranchRole, string> = {};
  const seen = new Set<string>();
  for (const [role, value] of entries) {
    if (
      !/^[a-z][a-z0-9_]*$/.test(role) ||
      typeof value !== "string" ||
      !/^[A-Za-z0-9._-]+$/.test(value) ||
      seen.has(value)
    ) {
      throw new CliError("Managed branch role policy is invalid.", 65);
    }
    seen.add(value);
    names[role] = value;
  }
  if (Object.keys(names).length === 0 || !Object.hasOwn(names, "stable")) {
    throw new CliError("Managed branch role policy is invalid.", 65);
  }
  return names;
}

export function branchRolesFor(policy: unknown = readBranchPolicy()): string[] {
  return Object.keys(branchNames(policy));
}

export const branchRoles: readonly string[] = branchRolesFor();

export function isReleaseRole(role: string): boolean {
  return (releaseRoles as readonly string[]).includes(role);
}

export function branchNameForRole(role: string, policy: unknown = readBranchPolicy()): string {
  const names = branchNames(policy);
  if (!Object.hasOwn(names, role)) {
    throw new CliError("Managed branch role policy is invalid.", 65);
  }
  return names[role]!;
}

/**
 * Ordinary pull requests target the stable branch. Only stable and beta roles
 * exist, so managed task and dependency work always resolves to stable here.
 */
export async function resolveOrdinaryTargetBranch(
  get: (path: string) => Promise<unknown>,
  repository: string,
  policy: unknown = readBranchPolicy(),
  _authorizationPolicy?: unknown
): Promise<{ branch: string; sha: string; tree: string }> {
  const branch = branchNameForRole("stable", policy);
  const value = await get(`repos/${repository}/branches/${branch}`);
  if (!isJsonRecord(value) || value.name !== branch || !isJsonRecord(value.commit)) {
    throw new CliError("Managed branch snapshot is unavailable.", 75);
  }
  const sha = getJsonString(value.commit, "sha");
  const tree = isJsonRecord(value.commit.commit)
    ? getJsonString(value.commit.commit.tree, "sha")
    : "";
  if (!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(tree)) {
    throw new CliError("Managed branch snapshot is invalid.", 75);
  }
  return { branch, sha, tree };
}

export function branchRoleOf(branch: string, policy: unknown = readBranchPolicy()): BranchRole | undefined {
  return Object.entries(branchNames(policy)).find(([, name]) => name === branch)?.[0];
}

export function managedBranchNames(policy: unknown = readBranchPolicy()): string[] {
  return Object.values(branchNames(policy));
}

export function isManagedBranch(branch: string, policy: unknown = readBranchPolicy()): boolean {
  return branchRoleOf(branch, policy) !== undefined;
}

export function isStableWorkflowRef(
  env: { GITHUB_REF?: string } = process.env
): boolean {
  return env.GITHUB_REF === `refs/heads/${branchNameForRole("stable")}`;
}

export function branchRulesetName(
  role: BranchRole,
  policy: unknown = readBranchPolicy()
): string {
  const rulesets = isJsonRecord(policy) && Array.isArray(policy.rulesets) ? policy.rulesets : [];
  const rule = rulesets.find((item) => isJsonRecord(item) && item.branch_role === role);
  const name = isJsonRecord(rule) ? getJsonString(rule, "name") : "";
  if (!name) throw new CliError(`Missing ${role} branch ruleset policy.`, 65);
  return name;
}

function repositoryGrants(value?: unknown): unknown {
  if (value !== undefined) return value;
  return JSON.parse(readRepositoryPolicyText()) as unknown;
}

export type MergeQueueRule = { type: "merge_queue"; parameters: Record<string, unknown> };

/** Native queue rule for one managed branch, enabled only by an explicit repository capability. */
export function mergeQueueRule(
  policy: unknown,
  repository: string,
  branch: string,
  authorizationPolicy?: unknown,
  visibility: "public" | "private" | "internal" = "private",
  supported = true
): MergeQueueRule | undefined {
  if (!isJsonRecord(policy) || policy.merge_queue === undefined) return undefined;
  const queue = policy.merge_queue;
  if (!isJsonRecord(queue) || Object.keys(queue).length !== 3) {
    throw new CliError("The merge queue policy is invalid.", 65);
  }
  const grants = repositoryGrants(authorizationPolicy);
  const parameters = queue.parameters;
  if (
    !isJsonRecord(parameters) ||
    Object.keys(parameters).length !== 7 ||
    parameters.grouping_strategy !== "ALLGREEN" ||
    parameters.merge_method !== "SQUASH" ||
    parameters.max_entries_to_build !== 1 ||
    parameters.max_entries_to_merge !== 1 ||
    parameters.min_entries_to_merge !== 1 ||
    parameters.min_entries_to_merge_wait_minutes !== 0 ||
    // Queue CI is found by central intake, so the window must cover one intake cycle plus CI.
    parameters.check_response_timeout_minutes !== 30
  ) {
    throw new CliError("Merge queue policy requires bounded squash checks.", 65);
  }
  const publicParameters = queue.public_parameters;
  const overrides = queue.repository_overrides;
  const sizeKeys = ["max_entries_to_build", "max_entries_to_merge"];
  const validSizes = (value: unknown): value is Record<string, number> =>
    isJsonRecord(value) && Object.keys(value).length > 0 && Object.entries(value).every(
      ([key, size]) => sizeKeys.includes(key) && Number.isInteger(size) && Number(size) >= 1 && Number(size) <= 100
    );
  if (
    !validSizes(publicParameters) || Object.keys(publicParameters).length !== 2 ||
    !isJsonRecord(overrides) || Object.entries(overrides).some(([name, value]) =>
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) || !validSizes(value)
    )
  ) throw new CliError("The merge queue visibility policy is invalid.", 65);
  const override = overrides[repository];
  if (!supported || !branchRoleOf(branch, policy) || !hasRepositoryCapability(repository, grants, "merge-queue")) return undefined;
  if (visibility !== "public" && isJsonRecord(override) && Object.values(override).some((size) => size !== 1)) {
    throw new CliError("Private merge queues require single-PR settings.", 65);
  }
  // Managed branch pull requests enter a queue only by an explicit repository grant.
  return { type: "merge_queue", parameters: {
      ...parameters,
      ...(visibility === "public" ? publicParameters : {}),
      ...(isJsonRecord(override) ? override : {}),
    } };
}

export async function assertOrdinaryTarget(
  get: (path: string) => Promise<unknown>,
  repository: string,
  targetBranch: string,
  policy: unknown,
  _authorizationPolicy?: unknown
): Promise<void> {
  const role = branchRoleOf(targetBranch, policy);
  if (role === undefined) {
    throw new CliError("Ordinary PR target branch is invalid.", 65);
  }
  if (role === "stable") return;
  const metadata = await get(`repos/${repository}`);
  const branch = await getGithubJsonIfExists(`repos/${repository}/branches/${targetBranch}`, get);
  const valid =
    isJsonRecord(metadata) &&
    metadata.full_name === repository &&
    (role !== "beta" || metadata.private === false) &&
    isJsonRecord(branch) &&
    branch.name === targetBranch &&
    /^[a-f0-9]{40}$/.test(getJsonString(branch.commit, "sha"));
  if (!valid) {
    throw new CliError(
      role === "beta"
        ? "Beta CI requires an existing public beta branch."
        : "Managed branch CI requires an existing declared branch.",
      75
    );
  }
}

const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const betaVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$/;

export function assertBranchReleaseVersion(
  branch: string,
  version: string,
  isPrerelease: boolean
): void {
  const normalized = version.replace(/^v/, "");
  const role = branchRoleOf(branch);
  if (role !== undefined && isReleaseRole(role) &&
      (isPrerelease ? betaVersion : stableVersion).test(normalized)) return;
  throw new CliError(
    "Release version or channel does not match the requested publication.",
    65
  );
}

/** Validate the actual Git tag, not just the manifest's claimed version or channel. */
export function assertBranchReleaseTag(
  branch: string,
  releaseKey: string,
  version: string,
  isPrerelease: boolean,
  tag: string
): void {
  assertBranchReleaseVersion(branch, version, isPrerelease);
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(releaseKey) ||
    tag !== `v${version}` ||
    !(isPrerelease ? betaVersion : stableVersion).test(version)
  ) {
    throw new CliError("Release tag does not match the verified branch and version.", 65);
  }
}

export function assertBranchDeployEnvironment(branch: string, environment: string): void {
  const role = branchRoleOf(branch);
  const isBeta = role === "beta";
  if ((role === "stable" && environment === "production") || (isBeta && environment === "beta")) {
    return;
  }
  throw new CliError(
    "Deploy channel mismatch: stable uses production; the beta branch uses beta.",
    65
  );
}

/** Privileged publication paths accept only the centrally configured stable branch. */
export function assertStablePublicationBranch(branch: string): void {
  if (branchRoleOf(branch) !== "stable") {
    throw new CliError("Publication requires the stable branch.", 75);
  }
}

/** Artifact names are scoped to their managed branch channel. */
export function branchReleaseArtifactName(branch: string, name: string): string {
  const role = branchRoleOf(branch);
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
    Object.values(branchNames()).some((managed) => name.startsWith(`${managed}-beta-`))
  ) {
    throw new CliError("Release artifact name is invalid or reserved.", 65);
  }
  if (role !== "stable" && role !== "beta") {
    throw new CliError("Release artifact channel or name length is invalid.", 65);
  }
  const result = role === "stable" ? name : `${branch}-beta-${name}`;
  if (result.length > 128) {
    throw new CliError("Release artifact channel or name length is invalid.", 65);
  }
  return result;
}
