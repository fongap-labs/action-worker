import { readFileSync } from "node:fs";
import { getGithubJsonIfExists, getJsonString, isJsonRecord } from "./github-api.ts";
import { hasRepositoryCapability, readRepositoryPolicyText } from "./repository-policy.ts";
import { CliError } from "./runtime-command.ts";

export function readBranchPolicy(): unknown {
  return JSON.parse(readFileSync(new URL("../policies/rulesets.json", import.meta.url), "utf8"));
}

/** Release channels are capabilities of a governed branch, never branch identities. */
export const releaseChannels = ["stable", "beta"] as const;
export type ReleaseChannel = (typeof releaseChannels)[number];

export type GovernedBranch = {
  repository: string;
  branch: string;
  releaseKey: string;
  defaultBranch: string;
  lineId: string;
  releaseId: string;
  channels: ReleaseChannel[];
  ciOnly?: boolean;
  isDefault: boolean;
  rulesetName: string;
  rulesetTemplate: string;
  /** Explicit reviewed bootstrap: keep the native queue even before one is live. */
  mergeQueue: boolean;
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const branchPattern = /^(?!.*\.\.)(?!.*(?:\.lock|\.)(?:\/|$))[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
export function isSafeBranchName(value: string): boolean {
  return value.length <= 255 && value === value.trim() && branchPattern.test(value);
}
const identityPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function invalid(message = "Managed branch policy is invalid."): never {
  throw new CliError(message, 65);
}

function text(value: unknown, field: string, pattern: RegExp, allowEmpty = false): string {
  if (
    typeof value !== "string" ||
    !(allowEmpty && value.length === 0) && !pattern.test(value)
  ) {
    invalid(`Managed branch policy is invalid: ${field}.`);
  }
  return value;
}

/** Line identity defaults to the branch name at enrollment, then stays frozen in policy. */
function derivedLineId(branch: string): string {
  const value = branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return value === "" ? "line" : value;
}

function parseChannels(value: unknown, field: string): ReleaseChannel[] {
  if (!Array.isArray(value)) {
    invalid(`Managed branch policy is invalid: ${field}.`);
  }
  const channels: ReleaseChannel[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !(releaseChannels as readonly string[]).includes(item) ||
      channels.includes(item as ReleaseChannel)
    ) {
      invalid(`Managed branch policy is invalid: ${field}.`);
    }
    channels.push(item as ReleaseChannel);
  }
  return channels;
}

type RepositoryBranchPolicy = {
  releaseKey: string;
  defaultBranch: string;
  branches: Map<string, GovernedBranch>;
};

function parseBranchPolicy(policy: unknown): Map<string, RepositoryBranchPolicy> {
  if (!isJsonRecord(policy) || policy.schema_version !== 2 || !isJsonRecord(policy.repositories)) {
    invalid();
  }
  const repositories = new Map<string, RepositoryBranchPolicy>();
  for (const [repository, value] of Object.entries(policy.repositories)) {
    if (!repositoryPattern.test(repository) || !isJsonRecord(value)) invalid();
    const releaseKey = text(value.release_key, `${repository}.release_key`, identityPattern, true);
    const defaultBranch = text(
      value.default_branch,
      `${repository}.default_branch`,
      branchPattern
    );
    if (!isSafeBranchName(defaultBranch)) invalid();
    if (!isJsonRecord(value.governed_branches) || Object.keys(value.governed_branches).length === 0) {
      invalid();
    }
    const branches = new Map<string, GovernedBranch>();
    const lineIds = new Set<string>();
    const releaseIds = new Set<string>();
    for (const [branch, entry] of Object.entries(value.governed_branches)) {
      if (!isSafeBranchName(branch) || !isJsonRecord(entry)) invalid();
      const lineId =
        entry.line_id === undefined
          ? derivedLineId(branch)
          : text(entry.line_id, `${repository}.${branch}.line_id`, identityPattern);
      const releaseId = text(
        entry.release_id,
        `${repository}.${branch}.release_id`,
        identityPattern,
        true
      );
      const channels = parseChannels(entry.channels, `${repository}.${branch}.channels`);
      if (entry.ci_only !== undefined && typeof entry.ci_only !== "boolean") invalid();
      const ciOnly = entry.ci_only === true;
      if (
        ciOnly
          ? channels.length !== 0 || branch === defaultBranch || releaseId !== "" || entry.merge_queue === true
          : channels.length === 0
      ) invalid();
      if (!isJsonRecord(entry.ruleset)) invalid();
      const rulesetName = text(
        entry.ruleset.name,
        `${repository}.${branch}.ruleset.name`,
        /^.+$/
      );
      const rulesetTemplate = text(
        entry.ruleset.template,
        `${repository}.${branch}.ruleset.template`,
        identityPattern
      );
      if (entry.merge_queue !== undefined && typeof entry.merge_queue !== "boolean") {
        invalid();
      }
      const mergeQueue = entry.merge_queue === true;
      const isDefault = branch === defaultBranch;
      // Release identity is frozen per governed line and never depends on which
      // branch happens to be the repository default. Switching the default branch
      // must not rename an existing tag or artifact namespace.
      const releaseIdentityValid =
        releaseId === "" ||
        (releaseKey !== "" &&
          (releaseId === releaseKey || releaseId === `${releaseKey}-${lineId}`));
      if (
        lineIds.has(lineId) ||
        !releaseIdentityValid ||
        (releaseId !== "" && releaseIds.has(releaseId))
      ) {
        invalid();
      }
      lineIds.add(lineId);
      if (releaseId !== "") releaseIds.add(releaseId);
      branches.set(branch, {
        repository,
        branch,
        releaseKey,
        defaultBranch,
        lineId,
        releaseId,
        channels,
        ciOnly,
        isDefault,
        rulesetName,
        rulesetTemplate,
        mergeQueue,
      });
    }
    if (!branches.has(defaultBranch)) invalid();
    repositories.set(repository, { releaseKey, defaultBranch, branches });
  }
  return repositories;
}

/** Every governed branch record across every declared repository. */
export function governedBranches(policy: unknown = readBranchPolicy()): GovernedBranch[] {
  return [...parseBranchPolicy(policy).values()].flatMap((repository) => [
    ...repository.branches.values(),
  ]);
}

/** GitHub repository names are case-insensitive. */
function repositoryRecord(
  policy: Map<string, RepositoryBranchPolicy>,
  repository: string
): RepositoryBranchPolicy | undefined {
  return (
    policy.get(repository) ??
    [...policy.entries()].find(
      ([name]) => name.toLowerCase() === repository.toLowerCase()
    )?.[1]
  );
}

export function repositoryBranches(
  repository: string,
  policy: unknown = readBranchPolicy()
): GovernedBranch[] {
  const record = repositoryRecord(parseBranchPolicy(policy), repository);
  if (!record) return [];
  return [...record.branches.values()];
}

export function governedBranch(
  repository: string,
  branch: string,
  policy: unknown = readBranchPolicy()
): GovernedBranch | undefined {
  return repositoryRecord(parseBranchPolicy(policy), repository)?.branches.get(branch);
}

export function isGovernedBranch(
  repository: string,
  branch: string,
  policy: unknown = readBranchPolicy()
): boolean {
  return governedBranch(repository, branch, policy) !== undefined;
}

/** Repository default branch. It is always one of its governed branches. */
export function defaultBranch(repository: string, policy: unknown = readBranchPolicy()): string {
  const record = repositoryRecord(parseBranchPolicy(policy), repository);
  if (!record) invalid(`Repository has no governed branch policy: ${repository}.`);
  return record.defaultBranch;
}

export function isDefaultBranch(
  repository: string,
  branch: string,
  policy: unknown = readBranchPolicy()
): boolean {
  const record = governedBranch(repository, branch, policy);
  return record !== undefined && record.isDefault;
}

/** Non-throwing default branch lookup for callers that must fail closed. */
export function findDefaultBranch(
  repository: string,
  policy: unknown = readBranchPolicy()
): string | undefined {
  return repositoryRecord(parseBranchPolicy(policy), repository)?.defaultBranch;
}

/** Union of every governed branch name; used where no repository is known yet. */
export function governedBranchNames(policy: unknown = readBranchPolicy()): string[] {
  return [...new Set(governedBranches(policy).map((record) => record.branch))];
}

export function isGovernedBranchName(
  branch: string,
  policy: unknown = readBranchPolicy()
): boolean {
  return governedBranchNames(policy).includes(branch);
}

/** CI-only branch records are explicitly excluded from native queue execution. */
export function isQueueBranch(
  repository: string, branch: string, policy: unknown = readBranchPolicy()
): boolean {
  const record = governedBranch(repository, branch, policy);
  return record !== undefined && !record.ciOnly;
}

/** Non-default public PR CI uses the existing branch-scoped path, not publication grants. */
export function supportsNonDefaultPrCi(
  repository: string,
  branch: string,
  policy: unknown = readBranchPolicy()
): boolean {
  const record = governedBranch(repository, branch, policy);
  return record !== undefined && !record.isDefault &&
    (record.ciOnly || record.channels.includes("beta"));
}

export function supportsChannel(
  repository: string,
  branch: string,
  channel: ReleaseChannel,
  policy: unknown = readBranchPolicy()
): boolean {
  return governedBranch(repository, branch, policy)?.channels.includes(channel) ?? false;
}

/** Tag prefix of a line: product release id plus the frozen line segment when non-default. */
export function releaseTag(record: GovernedBranch, version: string): string {
  const normalized = version.replace(/^v/, "");
  return record.releaseId === "" ? `v${normalized}` : `${record.releaseId}-v${normalized}`;
}

const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const betaVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-beta\.[1-9][0-9]*$/;

/** The branch must declare the channel implied by the version, and the version must be valid. */
export function assertReleaseVersion(
  repository: string,
  branch: string,
  version: string,
  isPrerelease: boolean,
  policy: unknown = readBranchPolicy()
): void {
  const record = governedBranch(repository, branch, policy);
  const channel: ReleaseChannel = isPrerelease ? "beta" : "stable";
  const normalized = version.replace(/^v/, "");
  if (
    record !== undefined &&
    record.channels.includes(channel) &&
    (isPrerelease ? betaVersion : stableVersion).test(normalized)
  ) {
    return;
  }
  invalid(
    isPrerelease
      ? "Release version or channel does not match the requested publication. Specify a source branch that declares the beta channel."
      : "Release version or channel does not match the requested publication."
  );
}

/** Validate the actual Git tag, not just the manifest's claimed version or channel. */
export function assertReleaseTag(
  repository: string,
  branch: string,
  releaseKey: string,
  version: string,
  isPrerelease: boolean,
  tag: string,
  policy: unknown = readBranchPolicy()
): void {
  assertReleaseVersion(repository, branch, version, isPrerelease, policy);
  const record = governedBranch(repository, branch, policy);
  const keyOk =
    releaseKey !== "" &&
    releaseKey.split("-").every(
      (part) => part.length > 0 && /^[a-z0-9]+$/.test(part)
    );
  if (record === undefined || !keyOk || tag !== releaseTag(record, version)) {
    invalid("Release tag does not match the verified branch and version.");
  }
}

/** Deploy environments are channel capabilities, not branch names. */
export function assertDeployEnvironment(
  repository: string,
  branch: string,
  environment: string,
  policy: unknown = readBranchPolicy()
): void {
  const channel: ReleaseChannel | undefined =
    environment === "production" ? "stable" : environment === "beta" ? "beta" : undefined;
  if (
    channel !== undefined &&
    supportsChannel(repository, branch, channel, policy)
  ) {
    return;
  }
  invalid("Deploy channel mismatch: stable uses production; beta uses beta.");
}

/**
 * The live repository default branch must be one of its governed branches.
 * The declarative branch record does not need to change when GitHub switches
 * the default branch between governed candidate branches.
 */
export function assertDefaultPublicationBranch(
  repository: string,
  branch: string,
  policy: unknown = readBranchPolicy()
): void {
  const record = governedBranch(repository, branch, policy);
  if (!record || record.ciOnly) {
    throw new CliError("Publication requires a governed repository default branch.", 75);
  }
}

/**
 * A branch keeps the unprefixed stable artifact namespace only when it owns the
 * repository's frozen unprefixed release identity. Repositories that have not
 * declared per-line release identities retain the historical default-branch
 * behavior until they opt into line identities.
 */
export function usesPlainStableNamespace(
  record: GovernedBranch,
  policy: unknown = readBranchPolicy()
): boolean {
  const branches = repositoryBranches(record.repository, policy);
  if (branches.some((item) => item.releaseId !== "")) {
    return record.releaseKey !== "" && record.releaseId === record.releaseKey;
  }
  return record.isDefault;
}

/** Workflow refs restricted to the default branch of the running repository. */
export function isDefaultWorkflowRef(
  env: { GITHUB_REF?: string; GITHUB_REPOSITORY?: string } = process.env,
  policy: unknown = readBranchPolicy()
): boolean {
  const repository = env.GITHUB_REPOSITORY ?? "";
  if (!repositoryPattern.test(repository)) return false;
  let expected: string;
  try {
    expected = defaultBranch(repository, policy);
  } catch {
    return false;
  }
  return env.GITHUB_REF === `refs/heads/${expected}`;
}

/** Ordinary pull requests target the live repository default branch. */
export async function resolveOrdinaryTargetBranch(
  get: (path: string) => Promise<unknown>,
  repository: string,
  policy: unknown = readBranchPolicy()
): Promise<{ branch: string; sha: string; tree: string }> {
  const metadata = await get(`repos/${repository}`);
  const branch = isJsonRecord(metadata) ? getJsonString(metadata, "default_branch") : "";
  if (
    !isJsonRecord(metadata) ||
    metadata.full_name !== repository ||
    branch === "" ||
    !isGovernedBranch(repository, branch, policy) ||
    governedBranch(repository, branch, policy)?.ciOnly
  ) {
    throw new CliError("Managed repository default branch is not governed.", 75);
  }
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

/** Whether a branch is the live GitHub default branch (semantics that truly require it). */
export async function isLiveDefaultBranch(
  get: (path: string) => Promise<unknown>,
  repository: string,
  branch: string
): Promise<boolean> {
  const metadata = await get(`repos/${repository}`);
  return (
    isJsonRecord(metadata) &&
    metadata.full_name === repository &&
    getJsonString(metadata, "default_branch") === branch
  );
}

function repositoryGrants(value?: unknown): unknown {
  if (value !== undefined) return value;
  return JSON.parse(readRepositoryPolicyText()) as unknown;
}

export type MergeQueueRule = { type: "merge_queue"; parameters: Record<string, unknown> };

/** Native queue rule for one governed branch, enabled only by an explicit repository capability. */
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
    isJsonRecord(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(
      ([key, size]) =>
        sizeKeys.includes(key) &&
        Number.isInteger(size) &&
        Number(size) >= 1 &&
        Number(size) <= 100
    );
  if (
    !validSizes(publicParameters) ||
    Object.keys(publicParameters).length !== 2 ||
    !isJsonRecord(overrides) ||
    Object.entries(overrides).some(
      ([name, value]) =>
        !repositoryPattern.test(name) || !validSizes(value)
    )
  ) {
    throw new CliError("The merge queue visibility policy is invalid.", 65);
  }
  const override = overrides[repository];
  if (
    !supported ||
    !isGovernedBranch(repository, branch, policy) ||
    governedBranch(repository, branch, policy)?.ciOnly ||
    !hasRepositoryCapability(repository, grants, "merge-queue")
  ) {
    return undefined;
  }
  if (
    visibility !== "public" &&
    isJsonRecord(override) &&
    Object.values(override).some((size) => size !== 1)
  ) {
    throw new CliError("Private merge queues require single-PR settings.", 65);
  }
  // Governed branch pull requests enter a queue only by an explicit repository grant.
  return {
    type: "merge_queue",
    parameters: {
      ...parameters,
      ...(visibility === "public" ? publicParameters : {}),
      ...(isJsonRecord(override) ? override : {}),
    },
  };
}

/** A target branch is ordinary when it is governed by its own repository. */
export async function assertOrdinaryTarget(
  get: (path: string) => Promise<unknown>,
  repository: string,
  targetBranch: string,
  policy: unknown = readBranchPolicy()
): Promise<void> {
  const record = governedBranch(repository, targetBranch, policy);
  if (record === undefined) {
    throw new CliError("Ordinary PR target branch is invalid.", 65);
  }
  if (record.isDefault) return;
  const metadata = await get(`repos/${repository}`);
  const branch = await getGithubJsonIfExists(
    `repos/${repository}/branches/${targetBranch}`,
    get
  );
  const valid =
    isJsonRecord(metadata) &&
    metadata.full_name === repository &&
    (record.channels.includes("stable") || metadata.private === false) &&
    isJsonRecord(branch) &&
    branch.name === targetBranch &&
    /^[a-f0-9]{40}$/.test(getJsonString(branch.commit, "sha"));
  if (!valid) {
    throw new CliError(
      record.channels.includes("stable")
        ? "Managed branch CI requires an existing governed branch."
        : "Beta-only CI requires an existing public governed branch.",
      75
    );
  }
}

/** Artifact names are scoped to their governed line and channel. */
export function releaseArtifactName(
  record: GovernedBranch,
  channel: ReleaseChannel,
  name: string,
  policy: unknown = readBranchPolicy()
): string {
  const reserved = governedBranches(policy).flatMap((item) =>
    item.channels.map((itemChannel) => `${item.lineId}-${itemChannel}-`)
  );
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
    reserved.some((prefix) => name.startsWith(prefix))
  ) {
    throw new CliError("Release artifact name is invalid or reserved.", 65);
  }
  if (!record.channels.includes(channel)) {
    throw new CliError("Release artifact channel or name length is invalid.", 65);
  }
  const result =
    channel === "stable" && usesPlainStableNamespace(record, policy)
      ? name
      : `${record.lineId}-${channel}-${name}`;
  if (result.length > 128) {
    throw new CliError("Release artifact channel or name length is invalid.", 65);
  }
  return result;
}
