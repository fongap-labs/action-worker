import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GithubHttpError,
  GithubReader,
  decodeGithubContent,
  isJsonRecord,
} from "./github-api.ts";
import {
  readDshValidationPolicy,
  type DshReleaseChannel,
  type DshValidationPolicy,
} from "./dsh-upstream-validation.ts";
import {
  readRepositoryPolicyText,
  validateRepositoryCapability,
} from "./repository-policy.ts";
import {
  createEmptyLedger,
  createGithubContentsTransport,
  deriveStateLedgerKeyFromStatusKeyring,
  parseStateLedgerKey,
  STATE_LEDGER_BRANCH,
  StateLedgerStore,
} from "./state-ledger.ts";
import {
  dshRejectionsForPolicy,
  dshTagHistoryForPolicy,
  recordDshDiscovery,
} from "./dsh-upstream-state.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/u;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const maxTagRefs = 10_000;

type Semver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

export type DshReleaseTag = {
  tag: string;
  version: string;
  channel: DshReleaseChannel | null;
  commit_sha: string;
};

export type DshCandidateIdentity = {
  target_repository: string;
  target_branch: string;
  upstream_repository: string;
  version: string;
  commit_sha: string;
};

export type DshTagObservation = { tag: string; commit_sha: string; moved_at?: string | null };

export type DshCandidateRejection = DshCandidateIdentity & {
  rejected_at: string;
  reason: string;
};

export type DshCandidateAssessment = DshCandidateIdentity & {
  candidate_key: string;
  tag: string;
  channel: DshReleaseChannel | null;
  status: "CANDIDATE" | "BASELINE" | "NOT_NEWER" | "REJECTED" | "REVIEW_REQUIRED";
  reason: string | null;
  channel_allows_automatic_upgrade: boolean;
};

export type DshBaseline = {
  branch_head_sha: string;
  version: string;
  commit_sha: string;
  lock_digest: string;
};

export type DshDiscoveryResult = {
  schema_version: 1;
  target: { repository: string; branch: string };
  upstream_repository: string;
  baseline: DshBaseline;
  tag_history_available: boolean;
  candidates: DshCandidateAssessment[];
};

function parseSemver(value: string): Semver | undefined {
  const match = semverPattern.exec(value);
  if (!match || match[4]?.split(".").some(part => /^0[0-9]+$/u.test(part))) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^(0|[1-9]\d*)$/u.test(left);
  const rightNumeric = /^(0|[1-9]\d*)$/u.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** SemVer ordering for the official DSH tags we admit; build metadata is ignored. */
export function compareDshVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) throw new CliError("DSH version is not valid SemVer.", 65);
  for (const [leftPart, rightPart] of [
    [a.major, b.major],
    [a.minor, b.minor],
    [a.patch, b.patch],
  ] as const) {
    if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  const common = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < common; index += 1) {
    const compared = compareIdentifier(a.prerelease[index]!, b.prerelease[index]!);
    if (compared !== 0) return compared;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export function classifyDshReleaseChannel(version: string): DshReleaseChannel | null {
  const parsed = parseSemver(version);
  if (!parsed) return null;
  if (parsed.prerelease.length === 0) return "stable";
  const [first, second] = parsed.prerelease;
  if (first === "rc" && (parsed.prerelease.length === 1 ||
      (parsed.prerelease.length === 2 && /^(0|[1-9][0-9]*)$/u.test(second!)))) return "rc";
  if (first === "beta" || first?.startsWith("beta-")) return "beta";
  if (first === "alpha" || first?.startsWith("alpha-")) return "alpha";
  return "other_prerelease";
}

export function isDshProductRelease(version: string): boolean {
  const channel = classifyDshReleaseChannel(version);
  return channel === "stable" || channel === "rc";
}

/** A Git tag is not itself a published release. Use only the public upstream
 * Releases API, never forward an organization credential to the upstream. */
export async function isPublishedDshRelease(tag: string, version: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (tag !== "dsh-v" + version || !isDshProductRelease(version)) return false;
  const response = await fetchImpl(
    `https://api.github.com/repos/deepseek-ai/deepseek-harness/releases/tags/${encodeURIComponent(tag)}`,
    { headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      redirect: "error", signal: AbortSignal.timeout(15_000) },
  );
  if (response.status === 404) return false;
  if (!response.ok) throw new CliError(`DSH official release lookup failed (HTTP ${response.status}).`, 75);
  const release: unknown = await response.json();
  return isJsonRecord(release) && release.tag_name === tag && release.draft === false &&
    release.prerelease === (classifyDshReleaseChannel(version) === "rc") &&
    typeof release.published_at === "string" && Number.isFinite(Date.parse(release.published_at));
}

function identityKey(identity: DshCandidateIdentity): string {
  return [
    identity.target_repository,
    identity.target_branch,
    identity.upstream_repository,
    identity.version,
    identity.commit_sha,
  ].join("\n");
}

function stableCandidateKey(identity: DshCandidateIdentity): string {
  return `dsh-${createHash("sha256").update(identityKey(identity), "utf8").digest("hex")}`;
}

function validatePolicy(policy: DshValidationPolicy): void {
  if (
    !repositoryPattern.test(policy.target_repository) ||
    !repositoryPattern.test(policy.upstream_repository) ||
    !/^[A-Za-z0-9._/-]{1,255}$/u.test(policy.target_branch) ||
    !/^[A-Za-z0-9._/-]{1,100}$/u.test(policy.release_tag_prefix) ||
    policy.baseline_lock_path !== "engine/lock.json"
  ) {
    throw new CliError("DSH upstream discovery policy is invalid.", 65);
  }
}

/** Parse `git ls-remote --tags` output and use peeled commit SHAs for annotated tags. */
export function parseDshTagRefs(output: string, prefix: string): DshReleaseTag[] {
  if (Buffer.byteLength(output, "utf8") > 16 * 1024 * 1024) {
    throw new CliError("DSH upstream tag inventory exceeds the supported size.", 65);
  }
  const lines = output.split(/\r?\n/u).filter(Boolean);
  if (lines.length > maxTagRefs * 2) {
    throw new CliError("DSH upstream tag inventory exceeds the supported count.", 65);
  }
  const refs = new Map<string, { direct?: string; peeled?: string }>();
  for (const line of lines) {
    const match = /^([0-9a-f]{40})\trefs\/tags\/([^\t]+?)(\^\{\})?$/u.exec(line);
    if (!match) throw new CliError("DSH upstream tag inventory is malformed.", 65);
    const [, sha, tag, peeledSuffix] = match;
    if (!tag!.startsWith(prefix)) continue;
    const existing = refs.get(tag!) ?? {};
    const key = peeledSuffix ? "peeled" : "direct";
    if (existing[key] !== undefined && existing[key] !== sha) {
      throw new CliError(`DSH upstream tag inventory contains conflicting refs: ${tag}.`, 65);
    }
    existing[key] = sha;
    refs.set(tag!, existing);
  }
  return [...refs.entries()]
    .map(([tag, ref]) => {
      const version = tag.slice(prefix.length);
      const parsed = parseSemver(version);
      if (!parsed) {
        return { tag, version, channel: null, commit_sha: ref.peeled ?? ref.direct ?? "" };
      }
      const commitSha = ref.peeled ?? ref.direct ?? "";
      if (!shaPattern.test(commitSha)) {
        throw new CliError(`DSH upstream tag has no valid commit: ${tag}.`, 65);
      }
      return { tag, version, channel: classifyDshReleaseChannel(version), commit_sha: commitSha };
    })
    .sort((a, b) => {
      const aVersion = parseSemver(a.version);
      const bVersion = parseSemver(b.version);
      if (aVersion && bVersion) return compareDshVersions(b.version, a.version) || a.tag.localeCompare(b.tag);
      if (aVersion) return -1;
      if (bVersion) return 1;
      return a.tag.localeCompare(b.tag);
    });
}

/** Assess all configured release tags without choosing a highest-version winner. */
export function assessDshCandidates(
  policy: DshValidationPolicy,
  baseline: Pick<DshBaseline, "version" | "commit_sha">,
  tags: readonly DshReleaseTag[],
  previousTags: readonly DshTagObservation[] = [],
  rejectedCandidates: readonly DshCandidateRejection[] = []
): DshCandidateAssessment[] {
  validatePolicy(policy);
  if (!parseSemver(baseline.version) || !shaPattern.test(baseline.commit_sha)) {
    throw new CliError("DSH baseline identity is invalid.", 65);
  }
  const observations = new Map<string, DshTagObservation>();
  for (const item of previousTags) {
    if (
      !item.tag ||
      !shaPattern.test(item.commit_sha) ||
      (item.moved_at !== undefined &&
        item.moved_at !== null &&
        !Number.isFinite(Date.parse(item.moved_at)))
    ) {
      throw new CliError("DSH upstream tag history is invalid.", 65);
    }
    const prior = observations.get(item.tag);
    if (prior && prior.commit_sha !== item.commit_sha) {
      throw new CliError("DSH upstream tag history contains conflicting observations.", 65);
    }
    observations.set(item.tag, item);
  }
  const rejected = new Set(rejectedCandidates.map(identityKey));
  const inputTags = new Set<string>();
  for (const tag of tags) {
    if (inputTags.has(tag.tag)) {
      throw new CliError(`DSH upstream tag inventory contains a duplicate tag: ${tag.tag}.`, 65);
    }
    inputTags.add(tag.tag);
  }
  const candidates = tags.map((tag): DshCandidateAssessment => {
    const identity = {
      target_repository: policy.target_repository,
      target_branch: policy.target_branch,
      upstream_repository: policy.upstream_repository,
      version: tag.version,
      commit_sha: tag.commit_sha,
    };
    const candidateKey = stableCandidateKey(identity);
    if (!tag.channel || tag.channel !== classifyDshReleaseChannel(tag.version) ||
        tag.tag !== policy.release_tag_prefix + tag.version || !shaPattern.test(tag.commit_sha)) {
      return {
        ...identity,
        candidate_key: candidateKey,
        tag: tag.tag,
        channel: null,
        status: "REVIEW_REQUIRED",
        reason: "TAG_VERSION_OR_COMMIT_INVALID",
        channel_allows_automatic_upgrade: false,
      };
    }
    const previouslyObserved = observations.get(tag.tag);
    if (
      previouslyObserved !== undefined &&
      ((previouslyObserved.moved_at ?? null) !== null ||
        previouslyObserved.commit_sha !== tag.commit_sha)
    ) {
      return {
        ...identity,
        candidate_key: candidateKey,
        tag: tag.tag,
        channel: tag.channel,
        status: "REVIEW_REQUIRED",
        reason: "UPSTREAM_TAG_MOVED",
        channel_allows_automatic_upgrade: false,
      };
    }
    if (rejected.has(identityKey(identity))) {
      return {
        ...identity,
        candidate_key: candidateKey,
        tag: tag.tag,
        channel: tag.channel,
        status: "REJECTED",
        reason: "CANDIDATE_REJECTED",
        channel_allows_automatic_upgrade: false,
      };
    }
    const comparison = compareDshVersions(tag.version, baseline.version);
    if (comparison === 0 && tag.commit_sha === baseline.commit_sha) {
      return {
        ...identity,
        candidate_key: candidateKey,
        tag: tag.tag,
        channel: tag.channel,
        status: "BASELINE",
        reason: null,
        channel_allows_automatic_upgrade: false,
      };
    }
    if (comparison <= 0) {
      return {
        ...identity,
        candidate_key: candidateKey,
        tag: tag.tag,
        channel: tag.channel,
        status: "NOT_NEWER",
        reason: null,
        channel_allows_automatic_upgrade: false,
      };
    }
    if (!isDshProductRelease(tag.version) || !policy.candidate_channels.includes(tag.channel)) {
      return {
        ...identity,
        candidate_key: candidateKey,
        tag: tag.tag,
        channel: tag.channel,
        status: "REVIEW_REQUIRED",
        reason: "RELEASE_CHANNEL_NOT_ALLOWED",
        channel_allows_automatic_upgrade: false,
      };
    }
    return {
      ...identity,
      candidate_key: candidateKey,
      tag: tag.tag,
      channel: tag.channel,
      status: "CANDIDATE",
      reason: null,
      channel_allows_automatic_upgrade: policy.automatic_upgrade_channels.includes(tag.channel),
    };
  });
  return candidates.sort((a, b) => {
    const aSemver = parseSemver(a.version);
    const bSemver = parseSemver(b.version);
    if (aSemver && !bSemver) return -1;
    if (!aSemver && bSemver) return 1;
    if (aSemver && bSemver) {
      const compared = compareDshVersions(b.version, a.version);
      if (compared !== 0) return compared;
    }
    return a.tag.localeCompare(b.tag);
  });
}

function parseEngineLock(raw: string, policy: DshValidationPolicy): Pick<DshBaseline, "version" | "commit_sha"> {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new CliError("Delta DSH version lock is invalid JSON.", 65);
  }
  if (
    !isJsonRecord(value) ||
    value.schema_version !== 1 ||
    !isJsonRecord(value.engine) ||
    typeof value.engine.repository !== "string" ||
    !isConfiguredUpstreamUrl(value.engine.repository, policy.upstream_repository) ||
    typeof value.engine.version !== "string" ||
    !parseSemver(value.engine.version) ||
    typeof value.engine.commit !== "string" ||
    !shaPattern.test(value.engine.commit)
  ) {
    throw new CliError("Delta DSH version lock does not identify the configured upstream.", 65);
  }
  return { version: value.engine.version, commit_sha: value.engine.commit };
}

function isConfiguredUpstreamUrl(value: string, repository: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "github.com" &&
      parsed.pathname.replace(/\.git$/u, "").replace(/\/$/u, "") === `/${repository}` &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

async function readDeltaBaseline(
  reader: Pick<GithubReader, "get">,
  policy: DshValidationPolicy
): Promise<DshBaseline> {
  const commit = await reader.get(
    `repos/${policy.target_repository}/commits/${encodeURIComponent(policy.target_branch)}`
  );
  if (!isJsonRecord(commit) || typeof commit.sha !== "string" || !shaPattern.test(commit.sha)) {
    throw new CliError("Delta Custom branch head is unavailable.", 65);
  }
  const path = policy.baseline_lock_path.split("/").map(encodeURIComponent).join("/");
  const content = await reader.get(
    `repos/${policy.target_repository}/contents/${path}?ref=${commit.sha}`
  );
  const raw = decodeGithubContent(content, "Delta DSH version lock is unavailable.");
  const lock = parseEngineLock(raw, policy);
  return {
    branch_head_sha: commit.sha,
    version: lock.version,
    commit_sha: lock.commit_sha,
    lock_digest: `sha256:${createHash("sha256").update(raw, "utf8").digest("hex")}`,
  };
}

async function readUpstreamTags(policy: DshValidationPolicy): Promise<DshReleaseTag[]> {
  const remote = `https://github.com/${policy.upstream_repository}.git`;
  const output = await runText(
    "git",
    ["ls-remote", "--tags", remote],
    { maxBuffer: 16 * 1024 * 1024, timeoutMs: 30_000 }
  );
  return parseDshTagRefs(output, policy.release_tag_prefix);
}

/** Public Git transport for immutable commit/tree proofs. Discovery already
 * observes official tags through Git. Fetch commit metadata only, never check
 * out or execute upstream code, and avoid shared anonymous REST rate limits. */
export function upstreamGitCommitReader(): Pick<GithubReader, "get"> {
  const cache = new Map<string, Promise<unknown>>();
  return {
    async get(path) {
      const match = /^repos\/deepseek-ai\/deepseek-harness\/commits\/([0-9a-f]{40})$/u.exec(path);
      const sha = match?.[1];
      if (!sha) throw new CliError("Unsupported DSH upstream commit proof.", 65);
      let proof = cache.get(sha);
      if (!proof) {
        proof = (async () => {
          const dir = await mkdtemp(join(tmpdir(), "aw-dsh-proof-"));
          try {
            await runText("git", ["init", "--bare", "-q", dir]);
            await runText("git", [`--git-dir=${dir}`, "-c", "credential.helper=", "-c", "protocol.file.allow=never",
              "fetch", "--depth=1", "--filter=tree:0", "--no-tags", "--no-recurse-submodules",
              `https://github.com/deepseek-ai/deepseek-harness.git`, sha], { timeoutMs: 60_000, maxBuffer: 64 * 1024 });
            const fetched = (await runText("git", [`--git-dir=${dir}`, "rev-parse", "FETCH_HEAD^{commit}"])).trim();
            const content = await runText("git", [`--git-dir=${dir}`, "cat-file", "-p", sha]);
            const tree = /^tree ([0-9a-f]{40})\n/u.exec(content)?.[1];
            if (fetched !== sha || !tree) throw new CliError("DSH official Git commit proof is invalid.", 65);
            return { sha, commit: { tree: { sha: tree } } };
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        })();
        cache.set(sha, proof);
      }
      return await proof;
    },
  };
}

export async function discoverDshUpstreamCandidates(
  policy: DshValidationPolicy,
  reader: Pick<GithubReader, "get">,
  dependencies: {
    listTags?: (policy: DshValidationPolicy) => Promise<DshReleaseTag[]>;
    previousTags?: readonly DshTagObservation[];
    rejectedCandidates?: readonly DshCandidateRejection[];
    upstreamReader?: Pick<GithubReader, "get">;
    isPublishedRelease?: typeof isPublishedDshRelease;
  } = {}
): Promise<DshDiscoveryResult> {
  validatePolicy(policy);
  const baseline = await readDeltaBaseline(reader, policy);
  const tags = await (dependencies.listTags ?? readUpstreamTags)(policy);
  const candidates = assessDshCandidates(
    policy,
    baseline,
    tags,
    dependencies.previousTags ?? [],
    dependencies.rejectedCandidates ?? []
  );
  for (const candidate of candidates) {
    if (candidate.status !== "CANDIDATE") continue;
    if (!await (dependencies.isPublishedRelease ?? isPublishedDshRelease)(candidate.tag, candidate.version)) {
      candidate.status = "REVIEW_REQUIRED";
      candidate.reason = "OFFICIAL_RELEASE_NOT_PUBLISHED";
      candidate.channel_allows_automatic_upgrade = false;
      continue;
    }
    let upstreamCommit: unknown;
    try {
      upstreamCommit = await (dependencies.upstreamReader ?? reader).get(
        `repos/${policy.upstream_repository}/commits/${candidate.commit_sha}`
      );
    } catch (error) {
      if (error instanceof GithubHttpError && error.status === 404) {
        candidate.status = "REVIEW_REQUIRED";
        candidate.reason = "UPSTREAM_TAG_NOT_COMMIT";
        candidate.channel_allows_automatic_upgrade = false;
        continue;
      }
      throw error;
    }
    if (
      !isJsonRecord(upstreamCommit) ||
      upstreamCommit.sha !== candidate.commit_sha ||
      !isJsonRecord(upstreamCommit.commit)
    ) {
      candidate.status = "REVIEW_REQUIRED";
      candidate.reason = "UPSTREAM_TAG_NOT_COMMIT";
      candidate.channel_allows_automatic_upgrade = false;
    }
  }
  return {
    schema_version: 1,
    target: { repository: policy.target_repository, branch: policy.target_branch },
    upstream_repository: policy.upstream_repository,
    baseline,
    tag_history_available: dependencies.previousTags !== undefined,
    candidates,
  };
}

export function createDshStateStore(): StateLedgerStore | null {
  const namespace = process.env.AW_STATE_NAMESPACE || process.env.GITHUB_REPOSITORY || "";
  const readToken = process.env.AW_STATE_READ_TOKEN ?? "";
  const writeToken = process.env.AW_STATE_WRITE_TOKEN ?? "";
  const rawKey = process.env.AW_STATE_LEDGER_KEY ?? "";
  const rawKeyring = process.env.AW_STATUS_KEYRING ?? "";
  if (
    !process.env.AW_STATE_NAMESPACE &&
    !readToken &&
    !writeToken &&
    !rawKey &&
    process.env.GITHUB_ACTIONS !== "true"
  ) {
    return null;
  }
  if (!repositoryPattern.test(namespace) || !readToken || !writeToken || (!rawKey && !rawKeyring)) {
    throw new CliError("DSH durable discovery requires state namespace, read/write tokens, and a ledger key.", 77);
  }
  const key = rawKey ? parseStateLedgerKey(rawKey) : deriveStateLedgerKeyFromStatusKeyring(rawKeyring);
  const transport = createGithubContentsTransport({
    repository: namespace,
    branch: process.env.AW_STATE_BRANCH || STATE_LEDGER_BRANCH,
    readToken,
    writeToken,
    apiUrl: process.env.GITHUB_API_URL,
  });
  return new StateLedgerStore({ key, namespace, transport });
}

/** The pure mirror follows official releases, never the product lock or PR acceptance. */
export function selectDshMirrorCandidate(
  policy: DshValidationPolicy,
  candidates: readonly DshCandidateAssessment[]
): DshCandidateAssessment | undefined {
  const newest = candidates
    .filter((item) => item.channel !== null && policy.candidate_channels.includes(item.channel))
    .sort((a, b) => compareDshVersions(b.version, a.version) || a.tag.localeCompare(b.tag))[0];
  if (!newest || newest.tag !== policy.release_tag_prefix + newest.version ||
      !shaPattern.test(newest.commit_sha) || newest.status === "REVIEW_REQUIRED") return undefined;
  return newest;
}

async function main(): Promise<void> {
  const policy = readDshValidationPolicy();
  const accessPolicy = JSON.parse(readRepositoryPolicyText()) as unknown;
  validateRepositoryCapability(policy.target_repository, accessPolicy, "pr");
  const targetToken = process.env.AW_DSH_TARGET_READ_TOKEN ?? process.env.AW_CONTROL_TOKEN ?? "";
  const targetReader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", targetToken);
  const upstreamReader = upstreamGitCommitReader();
  const store = createDshStateStore();
  const shard = "dsh-upstream";
  const initialState = await store?.read(shard);
  const baselineState = initialState?.document ?? createEmptyLedger(shard, new Date().toISOString());
  const result = await discoverDshUpstreamCandidates(policy, targetReader, {
    previousTags: store ? dshTagHistoryForPolicy(baselineState.dsh_upstream, policy) : undefined,
    rejectedCandidates: store ? dshRejectionsForPolicy(baselineState.dsh_upstream, policy) : undefined,
    upstreamReader,
  });
  let stateWrite: "updated" | "unchanged" | "disabled" = "disabled";
  if (store) {
    const next = recordDshDiscovery(baselineState, policy, result.candidates, new Date().toISOString());
    if (next === baselineState) {
      stateWrite = "unchanged";
    } else {
      await store.update(
        shard,
        (current, now) =>
          recordDshDiscovery(
            current ?? createEmptyLedger(shard, now.toISOString()),
            policy,
            result.candidates,
            now.toISOString()
          ),
        "Record DSH upstream discovery"
      );
      stateWrite = "updated";
    }
  }
  result.tag_history_available = store !== null;
  // Only publish the freshly discovered identity after durable tag history succeeds.
  const mirror = store ? selectDshMirrorCandidate(policy, result.candidates) : undefined;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, [
      `mirror_tag=${mirror?.tag ?? ""}`,
      `mirror_version=${mirror?.version ?? ""}`,
      `mirror_sha=${mirror?.commit_sha ?? ""}`,
      "",
    ].join("\n"), "utf8");
  }
  const candidates = result.candidates.filter(
    (candidate) => candidate.status !== "NOT_NEWER" && candidate.status !== "BASELINE"
  );
  console.log(JSON.stringify({ ...result, candidates, durable_state: stateWrite }, null, 2));
  const ready = candidates.filter((candidate) => candidate.status === "CANDIDATE").length;
  const review = candidates.filter((candidate) => candidate.status === "REVIEW_REQUIRED").length;
  console.log(`DSH upstream discovery found ${ready} configured candidate(s) and ${review} review item(s).`);
  if (!store) {
    console.log("DSH durable state is disabled for this local discovery run.");
  }
}

if (isMain(import.meta.url)) void main().catch(handleError);
