import { readFileSync } from "node:fs";
import { getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { hasRepositoryCapability, readRepositoryPolicyText } from "./repository-policy.ts";
import { CliError } from "./runtime-command.ts";

export function readBranchPolicy(): unknown {
  return JSON.parse(readFileSync(new URL("../policies/rulesets.json", import.meta.url), "utf8"));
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
  branch: "main" | "dev" | "next",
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
  if (branch === "dev") {
    return isEnabled && (has("dev-merge-queue") || has("merge-queue"))
      ? { type: "merge_queue", parameters }
      : undefined;
  }
  // Ordinary main and next PRs, and authorized transfers into main, enter a granted queue.
  return has("merge-queue") ? { type: "merge_queue", parameters } : undefined;
}

export function devMergeQueueRule(
  policy: unknown,
  repository: string,
  authorizationPolicy?: unknown
): MergeQueueRule | undefined {
  return mergeQueueRule(policy, repository, "dev", authorizationPolicy);
}

export async function resolveOrdinaryDevelopmentBranch(
  get: (path: string) => Promise<unknown>,
  repository: string,
  policy: unknown,
  authorizationPolicy?: unknown
): Promise<{ branch: "main" | "dev"; sha: string; tree: string }> {
  const isEnabled = isDevEnabled(policy, repository, authorizationPolicy);
  const prefix = `repos/${repository}/branches/`;
  const main = await get(`${prefix}main`);
  const dev = await getGithubJsonIfExists(`${prefix}dev`, get);
  function snapshot(value: unknown, branch: "main" | "dev") {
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
  const stable = snapshot(main, "main");
  if (dev === undefined) return stable;
  if (!isEnabled) throw new CliError("Existing dev is disabled; resolve branch policy first.", 77);
  return snapshot(dev, "dev");
}

export async function assertOrdinaryDevelopmentTarget(
  get: (path: string) => Promise<unknown>,
  repository: string,
  targetBranch: string,
  policy: unknown,
  authorizationPolicy?: unknown
): Promise<void> {
  if (targetBranch === "next") {
    const metadata = await get(`repos/${repository}`);
    const next = await getGithubJsonIfExists(`repos/${repository}/branches/next`, get);
    if (
      !isJsonRecord(metadata) ||
      metadata.full_name !== repository ||
      metadata.private !== false ||
      !isJsonRecord(next) ||
      next.name !== "next" ||
      !/^[a-f0-9]{40}$/.test(getJsonString(next.commit, "sha"))
    ) {
      throw new CliError("Next CI requires an existing public development branch.", 75);
    }
    return;
  }
  if (targetBranch !== "main" && targetBranch !== "dev") {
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
      `Ordinary PR must target ${target.branch}; main requires authorized dev transfer.`,
      77
    );
  }
}

// The three-component build version and legacy four-component artifact version are both supported.
const stableVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?$/;
const betaVersion = /^[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?-beta\.[1-9][0-9]*$/;

export function assertBranchReleaseVersion(
  branch: string,
  version: string,
  isPrerelease: boolean
): void {
  const normalized = version.replace(/^v/, "");
  const isBeta = branch === "dev" || branch === "next";
  if (branch === "main" && !isPrerelease && stableVersion.test(normalized)) return;
  if (isBeta && isPrerelease && betaVersion.test(normalized)) return;
  throw new CliError(
    "Release channel mismatch: main requires stable; dev/next requires Beta and prerelease.",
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
    tag !== `${releaseKey}-v${version}` ||
    !(branch === "dev" || branch === "next" ? betaVersion : stableVersion).test(version)
  ) {
    throw new CliError("Release tag does not match the verified branch and version.", 65);
  }
}

export function assertBranchDeployEnvironment(branch: string, environment: string): void {
  const isBeta = branch === "dev" || branch === "next";
  if ((branch === "main" && environment === "production") || (isBeta && environment === "beta")) {
    return;
  }
  throw new CliError(
    "Deploy channel mismatch: main requires production; dev/next requires beta.",
    65
  );
}

/** Existing privileged paths are main-only until dev execution and credentials are authorized. */
export function assertMainPublicationBranch(branch: string): void {
  if (branch !== "main") {
    throw new CliError("Publication requires the managed main branch; dev is not enabled.", 75);
  }
}

/** Artifact names are scoped to their channel, with the dev prefix reserved. */
export function branchReleaseArtifactName(branch: string, name: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
    name.startsWith("dev-beta-") ||
    name.startsWith("next-beta-")
  ) {
    throw new CliError("Release artifact name is invalid or reserved.", 65);
  }
  const result =
    branch === "dev" ? `dev-beta-${name}` : branch === "next" ? `next-beta-${name}` : name;
  if (branch !== "main" && branch !== "dev" && branch !== "next") {
    throw new CliError("Release artifact channel or name length is invalid.", 65);
  }
  if (result.length > 128) {
    throw new CliError("Release artifact channel or name length is invalid.", 65);
  }
  return result;
}
