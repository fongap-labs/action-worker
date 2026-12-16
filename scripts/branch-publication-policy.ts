import { readFileSync } from "node:fs";
import type { JsonRecord } from "./github-api.ts";
import { getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { hasRepositoryCapability, readRepositoryPolicyText } from "./repository-policy.ts";
import { CliError } from "./runtime-command.ts";

export function readBranchPolicy(): unknown {
  return JSON.parse(readFileSync(new URL("../policies/rulesets.json", import.meta.url), "utf8"));
}

export const branchRoles = ["stable", "development", "beta"] as const;
export type BranchRole = (typeof branchRoles)[number];

function branchNames(policy: unknown = readBranchPolicy()): Record<BranchRole, string> {
  const source =
    isJsonRecord(policy) && Object.hasOwn(policy, "branch_roles") ? policy : readBranchPolicy();
  const roles = isJsonRecord(source) && isJsonRecord(source.branch_roles) ? source.branch_roles : {};
  const names = {
    stable: getJsonString(roles, "stable"),
    development: getJsonString(roles, "development"),
    beta: getJsonString(roles, "beta"),
  };
  if (
    Object.values(names).some((name) => !/^[A-Za-z0-9._-]+$/.test(name)) ||
    new Set(Object.values(names)).size !== Object.values(names).length
  ) {
    throw new CliError("Managed branch role policy is invalid.", 65);
  }
  return names;
}

export function branchNameForRole(role: BranchRole, policy: unknown = readBranchPolicy()): string {
  return branchNames(policy)[role];
}

export function branchRoleOf(branch: string, policy: unknown = readBranchPolicy()): BranchRole | undefined {
  return (Object.entries(branchNames(policy)) as [BranchRole, string][]).find(
    ([, name]) => name === branch
  )?.[0];
}

export function managedBranchNames(policy: unknown = readBranchPolicy()): string[] {
  return branchRoles.map((role) => branchNameForRole(role, policy));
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

export function isDevEnabled(
  policy: unknown,
  repository: string,
  authorizationPolicy?: unknown
): boolean {
  if (
    !isJsonRecord(policy) ||
    (policy.dev_merge_mode !== "automatic" && policy.dev_merge_mode !== "closed") ||
    Object.hasOwn(policy, "dev_disabled_repositories")
  ) {
    throw new CliError("Invalid development authorization policy.", 65);
  }
  if (!/^fongap-labs\/[A-Za-z0-9_.-]+$/.test(repository)) return false;
  return (
    policy.dev_merge_mode === "automatic" &&
    hasRepositoryCapability(repository, repositoryGrants(authorizationPolicy), "dev")
  );
}

export type MergeQueueRule = { type: "merge_queue"; parameters: Record<string, unknown> };

/** Native queue rule for one managed branch, enabled only by an explicit repository capability. */
export function mergeQueueRule(
  policy: unknown,
  repository: string,
  branch: string,
  authorizationPolicy?: unknown
): MergeQueueRule | undefined {
  if (!isJsonRecord(policy) || policy.merge_queue === undefined) return undefined;
  const queue = policy.merge_queue;
  if (!isJsonRecord(queue) || Object.keys(queue).length !== 1) {
    throw new CliError("The merge queue policy is invalid.", 65);
  }
  const grants = repositoryGrants(authorizationPolicy);
  const isEnabled = isDevEnabled(policy, repository, grants);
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
    throw new CliError("Merge queue policy requires single-PR squash and bounded checks.", 65);
  }
  const has = (capability: "merge-queue" | "dev-merge-queue") =>
    hasRepositoryCapability(repository, grants, capability);
  if (branchRoleOf(branch, policy) === "development") {
    return isEnabled && (has("dev-merge-queue") || has("merge-queue"))
      ? { type: "merge_queue", parameters }
      : undefined;
  }
  // Stable and beta PRs, and authorized transfers into stable, enter a granted queue.
  return has("merge-queue") ? { type: "merge_queue", parameters } : undefined;
}

export function devMergeQueueRule(
  policy: unknown,
  repository: string,
  authorizationPolicy?: unknown
): MergeQueueRule | undefined {
  return mergeQueueRule(
    policy,
    repository,
    branchNameForRole("development", policy),
    authorizationPolicy
  );
}

/**
 * GitHub may answer a missing branch request with the default branch object. Only a
 * matching-named snapshot with a commit identity is the managed development branch;
 * 404 stays absent, while malformed, incomplete or unauthorized responses propagate.
 */
export function existingDevelopmentBranch(
  value: unknown,
  developmentBranch: string = branchNameForRole("development")
): JsonRecord | undefined {
  if (value === undefined) return undefined;
  if (!isJsonRecord(value) || typeof value.name !== "string") {
    throw new CliError("Managed branch snapshot is invalid.", 75);
  }
  if (value.name !== developmentBranch) return undefined;
  const sha = isJsonRecord(value.commit) ? getJsonString(value.commit, "sha") : "";
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new CliError("Managed branch snapshot is invalid.", 75);
  return value;
}

export async function resolveOrdinaryDevelopmentBranch(
  get: (path: string) => Promise<unknown>,
  repository: string,
  policy: unknown,
  authorizationPolicy?: unknown
): Promise<{ branch: string; sha: string; tree: string }> {
  const isEnabled = isDevEnabled(policy, repository, authorizationPolicy);
  const prefix = `repos/${repository}/branches/`;
  const stableBranch = branchNameForRole("stable", policy);
  const developmentBranch = branchNameForRole("development", policy);
  const stable = await get(`${prefix}${stableBranch}`);
  const rawDevelopment = await getGithubJsonIfExists(`${prefix}${developmentBranch}`, get);
  const development = existingDevelopmentBranch(rawDevelopment, developmentBranch);
  function snapshot(value: unknown, branch: string) {
    if (!isJsonRecord(value) || value.name !== branch || !isJsonRecord(value.commit)) {
      throw new CliError("Managed branch snapshot is unavailable.", 75);
    }
    const sha = getJsonString(value.commit, "sha");
    const treeSha = isJsonRecord(value.commit.commit)
      ? getJsonString(value.commit.commit.tree, "sha")
      : "";
    if (!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(treeSha)) {
      throw new CliError("Managed branch snapshot is invalid.", 75);
    }
    return { branch, sha, tree: treeSha };
  }
  const stableSnapshot = snapshot(stable, stableBranch);
  if (development === undefined) return stableSnapshot;
    if (!isEnabled) throw new CliError("Existing development branch is disabled; resolve branch policy first.", 77);
  return snapshot(development, developmentBranch);
}

export async function assertOrdinaryDevelopmentTarget(
  get: (path: string) => Promise<unknown>,
  repository: string,
  targetBranch: string,
  policy: unknown,
  authorizationPolicy?: unknown
): Promise<void> {
  const role = branchRoleOf(targetBranch, policy);
  if (role === "beta") {
    const metadata = await get(`repos/${repository}`);
    const beta = await getGithubJsonIfExists(`repos/${repository}/branches/${targetBranch}`, get);
    if (
      !isJsonRecord(metadata) ||
      metadata.full_name !== repository ||
      metadata.private !== false ||
      !isJsonRecord(beta) ||
      beta.name !== targetBranch ||
      !/^[a-f0-9]{40}$/.test(getJsonString(beta.commit, "sha"))
    ) {
      throw new CliError("Beta CI requires an existing public beta branch.", 75);
    }
    return;
  }
  if (role !== "stable" && role !== "development") {
    throw new CliError("Ordinary PR target branch is invalid.", 65);
  }
  const target = await resolveOrdinaryDevelopmentBranch(
    get,
    repository,
    policy,
    authorizationPolicy
  );
  if (target.branch !== targetBranch) {
    throw new CliError(
      `Ordinary PR must target ${target.branch}; stable requires an authorized development transfer.`,
      77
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
  if ((role === "stable" || role === "beta") &&
      (isPrerelease ? betaVersion : stableVersion).test(normalized)) return;
  throw new CliError(
    "Release version or channel does not match the requested publication.",
    65
  );
}

/** Validate configured route bounds without limiting SemVer numeric field sizes. */
export function assertReleaseRouteVersion(
  repository: string,
  branch: string,
  version: string,
  policy: unknown = readBranchPolicy()
): void {
  const routes = isJsonRecord(policy) && isJsonRecord(policy.release_routes)
    ? policy.release_routes[repository] : undefined;
  if (routes === undefined && repository !== "fongap-labs/delta") {
    if (isJsonRecord(policy) && isJsonRecord(policy.release_routes) &&
        branch === branchNames(policy).beta) {
      throw new CliError("This repository has no configured next release route.", 65);
    }
    return;
  }
  const invalid = () => new CliError("Release route version bounds are not configured or are invalid.", 65);
  if (!isJsonRecord(routes)) throw invalid();
  const names = branchNames(policy);
  const parse = (value: string): bigint[] => {
    if (!stableVersion.test(value)) throw invalid();
    return value.split(".").map((part) => BigInt(part));
  };
  const compare = (a: bigint[], b: bigint[]) => {
    for (let index = 0; index < 3; index += 1) {
      const left = a[index] ?? 0n;
      const right = b[index] ?? 0n;
      if (left !== right) return left < right ? -1 : 1;
    }
    return 0;
  };
  const bounds = (name: string) => {
    const range = routes[name];
    if (!isJsonRecord(range) || Object.keys(range).length !== 2) throw invalid();
    const min = parse(getJsonString(range, "min_inclusive"));
    const max = parse(getJsonString(range, "max_exclusive"));
    if (compare(min, max) >= 0) throw invalid();
    return { min, max };
  };
  const stable = bounds(names.stable);
  const next = bounds(names.beta);
  if (compare(stable.max, next.min) > 0 && compare(next.max, stable.min) > 0) throw invalid();
  const range = branch === names.stable ? stable : branch === names.beta ? next : undefined;
  if (!range) throw invalid();
  const current = parse(version.replace(/^v/, "").split("-beta.")[0] ?? "");
  if (compare(current, range.min) < 0 || compare(current, range.max) >= 0) {
    throw new CliError("Release version is outside the configured route range.", 65);
  }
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
