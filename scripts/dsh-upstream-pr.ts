import { resolveDshNpmArtifact } from "./dsh-npm-artifact.ts";
import {
  decodeGithubContent,
  getJsonNumber,
  getJsonString,
  GithubReader,
  isGithubMissing,
  isJsonRecord,
} from "./github-api.ts";
import {
  compareDshVersions,
  createDshStateStore,
} from "./dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "./dsh-upstream-validation.ts";
import {
  dshCandidateHasPendingValidation,
  markDshCandidateMerged,
  markDshCandidatePrOpen,
  rejectDshCandidate,
  supersedeDshCandidate,
} from "./dsh-upstream-state.ts";
import type {
  DshCandidateRecord,
  StateLedgerDocument,
} from "./state-ledger.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/u;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

type EngineLock = {
  schema_version: 1;
  engine: Record<string, unknown> & {
    repository: string;
    version: string;
    commit: string;
  };
  source: Record<string, unknown> & { mode: "fixed-commit" };
  [key: string]: unknown;
};

function parseEngineLock(raw: string, repository: string): EngineLock {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new CliError("Delta DSH engine lock is invalid JSON.", 65);
  }
  if (
    !isJsonRecord(value) ||
    value.schema_version !== 1 ||
    !isJsonRecord(value.engine) ||
    value.engine.repository !== `https://github.com/${repository}` ||
    typeof value.engine.version !== "string" ||
    typeof value.engine.commit !== "string" ||
    !shaPattern.test(value.engine.commit) ||
    !isJsonRecord(value.source) ||
    value.source.mode !== "fixed-commit"
  ) {
    throw new CliError("Delta DSH engine lock does not identify the configured fixed upstream.", 65);
  }
  return value as EngineLock;
}

const DSH_CANDIDATE_BRANCH_PREFIX = "automation/dsh-upgrade-";

export function isDshCandidateBranchName(ref: string): boolean {
  return ref.startsWith(DSH_CANDIDATE_BRANCH_PREFIX) &&
    /^[A-Za-z0-9._-]{1,128}-[0-9a-f]{12}$/u.test(ref.slice(DSH_CANDIDATE_BRANCH_PREFIX.length));
}

export function dshCandidateBranchName(version: string, commitSha: string): string {
  if (
    !version ||
    version.length > 128 ||
    /[\r\n\0]/u.test(version) ||
    !shaPattern.test(commitSha)
  ) {
    throw new CliError("DSH candidate branch identity is invalid.", 65);
  }
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/gu, "-");
  return `${DSH_CANDIDATE_BRANCH_PREFIX}${safeVersion}-${commitSha.slice(0, 12)}`;
}

export function prepareDshCandidateEngineLock(
  raw: string,
  candidate: Pick<DshCandidateRecord, "version" | "tag" | "commit_sha">,
  upstreamRepository: string,
  tagPrefix: string,
  selectedAt: string,
  tarballDigest: string,
): string {
  const lock = parseEngineLock(raw, upstreamRepository);
  if (
    !/^sha256:[0-9a-f]{64}$/.test(tarballDigest) || tarballDigest === lock.source.tarball_integrity ||
    !shaPattern.test(candidate.commit_sha) ||
    candidate.tag !== `${tagPrefix}${candidate.version}` ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(selectedAt) ||
    new Date(`${selectedAt}T00:00:00Z`).toISOString().slice(0, 10) !== selectedAt
  ) {
    throw new CliError("DSH candidate does not identify a valid release tag and commit.", 65);
  }
  return `${JSON.stringify(
    {
      ...lock,
      source: { ...lock.source, tarball_integrity: tarballDigest },
      engine: {
        ...lock.engine,
        ref: candidate.tag,
        commit: candidate.commit_sha,
        version: candidate.version,
        selected_at: selectedAt,
        selection: `Candidate DSH ${candidate.tag} resolved to immutable commit ${candidate.commit_sha}; validation and review are required before merge.`,
      },
    },
    null,
    2,
  )}\n`;
}

export { resolveDshNpmArtifact };
export function selectDshCandidateForPr(
  document: StateLedgerDocument,
): DshCandidateRecord | null {
  if (
    Object.values(document.dsh_upstream.candidates).some(
      dshCandidateHasPendingValidation,
    )
  ) {
    return null;
  }
  return Object.values(document.dsh_upstream.candidates)
    .filter((candidate) => candidate.status === "DISCOVERED" && candidate.reason === null)
    .sort((left, right) => {
      const compared = compareDshVersions(right.version, left.version);
      return compared || left.commit_sha.localeCompare(right.commit_sha);
    })[0] ?? null;
}

/** A failed draft remains visible for human review but must not block a later release forever.
 * Never supersede a running or validated candidate, or a review caused by a moved tag. */
export function newerCandidateAfterReview(document: StateLedgerDocument): { review: DshCandidateRecord; newer: DshCandidateRecord } | null {
  const active = Object.values(document.dsh_upstream.candidates).filter(dshCandidateHasPendingValidation);
  if (active.length !== 1) return null;
  const review = active[0]!;
  if (review.status !== "REVIEW_REQUIRED" || !review.reason || review.reason === "UPSTREAM_TAG_MOVED" ||
      review.promotion_receipt || review.pr_number === null) return null;
  const newer = Object.values(document.dsh_upstream.candidates)
    .filter(item => item.status === "DISCOVERED" && item.reason === null &&
      item.target_repository === review.target_repository && item.target_branch === review.target_branch &&
      item.upstream_repository === review.upstream_repository &&
      compareDshVersions(item.version, review.version) > 0)
    .sort((left,right)=>compareDshVersions(right.version,left.version))[0];
  return newer ? {review,newer} : null;
}

/** Release the automation slot of an already-adopted historical candidate whose
 * report is missing. This is not validation or promotion of the old candidate.
 * The newer release still needs its own complete L1-L3 evidence. */
export function retireMergedMissingReportReview(
  document: StateLedgerDocument,
  expected: { review: DshCandidateRecord; newer: DshCandidateRecord },
  pull: unknown,
  baseline: EngineLock,
  now: string,
): StateLedgerDocument {
  const live = newerCandidateAfterReview(document);
  if (!live || live.review.candidate_key !== expected.review.candidate_key ||
      live.newer.candidate_key !== expected.newer.candidate_key ||
      live.review.reason !== "REVIEW_REQUIRED: REPORT_ARTIFACT_MISSING" ||
      live.review.pr_number !== expected.review.pr_number ||
      !isJsonRecord(pull) || pull.state !== "closed" || pull.merged !== true ||
      pull.number !== live.review.pr_number || !isJsonRecord(pull.base) ||
      pull.base.ref !== live.review.target_branch || !isJsonRecord(pull.base.repo) ||
      pull.base.repo.full_name !== live.review.target_repository ||
      baseline.engine.repository !== `https://github.com/${live.review.upstream_repository}` ||
      baseline.engine.version !== live.review.version ||
      baseline.engine.commit !== live.review.commit_sha ||
      baseline.engine.ref !== live.review.tag) return document;
  // A moved tag must never be silently superseded, even if the currently pinned
  // commit is still the old one. Preserve the historical failure in the reason.
  if (Object.values(document.dsh_upstream.observed_tags).some(tag =>
    tag.target_repository === live.review.target_repository &&
    tag.target_branch === live.review.target_branch &&
    tag.upstream_repository === live.review.upstream_repository &&
    tag.tag === live.review.tag && (tag.moved_at !== null ||
      tag.current_commit_sha !== live.review.commit_sha ||
      tag.original_commit_sha !== live.review.commit_sha))) return document;
  return supersedeDshCandidate(document, live.review.candidate_key,
    `HISTORICAL_MERGED_REVIEW: ${live.review.reason}; newer release ${live.newer.version} requires independent validation`,
    now);
}

function objectSha(value: unknown, description: string): string {
  if (!isJsonRecord(value) || !isJsonRecord(value.object)) {
    throw new CliError(`GitHub ${description} response is invalid.`, 65);
  }
  const sha = getJsonString(value.object, "sha");
  if (!shaPattern.test(sha)) throw new CliError(`GitHub ${description} SHA is invalid.`, 65);
  return sha;
}

function readPullNumber(value: unknown): number {
  const number = getJsonNumber(value, "number");
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new CliError("GitHub DSH pull request response is invalid.", 65);
  }
  return number;
}

export async function writeGithubApi(path: string, payload: Record<string, unknown>, method: "POST" | "PATCH" = "POST"): Promise<unknown> {
  const token = process.env.AW_DSH_TARGET_WRITE_TOKEN ?? "";
  if (!token) throw new CliError("DSH candidate PR creation requires its scoped target token.", 77);
  const output = await runText(
    "gh",
    ["api", path, "--method", method, "--input", "-"],
    {
      env: { ...process.env, GH_TOKEN: token },
      input: JSON.stringify(payload),
      maxBuffer: 2 * 1024 * 1024,
      timeoutMs: 30_000,
    },
  );
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new CliError("GitHub DSH candidate write returned invalid JSON.", 65);
  }
}

async function dispatchCandidateValidation(input: {
  repository: string;
  branch: string;
  candidate: DshCandidateRecord;
  prNumber: number;
  baseSha: string;
  headSha: string;
  tier: "PREPARE" | "L1";
}): Promise<void> {
  const token = process.env.AW_DSH_TARGET_ACTIONS_TOKEN ?? "";
  if (!token) {
    throw new CliError("DSH candidate validation dispatch requires its scoped Actions token.", 77);
  }
  if (!shaPattern.test(input.baseSha) || !shaPattern.test(input.headSha)) {
    throw new CliError("DSH candidate validation target identity is invalid.", 65);
  }
  await runText(
    "gh",
    [
      "api",
      `repos/${input.repository}/actions/workflows/dsh-upstream-validation.yml/dispatches`,
      "--method",
      "POST",
      "--input",
      "-",
    ],
    {
      env: { ...process.env, GH_TOKEN: token },
      input: JSON.stringify({
        ref: input.branch,
        inputs: {
          candidate_tag: input.candidate.tag,
          candidate_version: input.candidate.version,
          candidate_sha: input.candidate.commit_sha,
          tier: input.tier,
          target_branch: input.branch,
          target_pr_number: String(input.prNumber),
          target_base_sha: input.baseSha,
          target_head_sha: input.headSha,
        },
      }),
      maxBuffer: 64 * 1024,
      timeoutMs: 30_000,
    },
  );
}

async function targetLockAt(
  reader: GithubReader,
  repository: string,
  commitSha: string,
): Promise<string> {
  const value = await reader.get(
    `repos/${repository}/contents/engine/lock.json?ref=${commitSha}`,
  );
  return decodeGithubContent(value, "Delta engine lock is unavailable.");
}

async function commitCandidateBranch(
  reader: GithubReader,
  repository: string,
  branch: string,
  baseSha: string,
  candidateLock: string,
  candidate: DshCandidateRecord,
  upstreamRepository: string,
): Promise<string> {
  const refPath = `repos/${repository}/git/ref/heads/${branch}`;
  try {
    const existingSha = objectSha(await reader.get(refPath), "candidate branch");
    const comparison = await reader.get(
      `repos/${repository}/compare/${baseSha}...${existingSha}`,
    );
    const changedFiles = isJsonRecord(comparison) && Array.isArray(comparison.files)
      ? comparison.files
      : [];
    if (
      !isJsonRecord(comparison) ||
      getJsonNumber(comparison, "ahead_by") !== 1 ||
      getJsonNumber(comparison, "behind_by") !== 0 ||
      changedFiles.length !== 1 ||
      !isJsonRecord(changedFiles[0]) ||
      getJsonString(changedFiles[0], "filename") !== "engine/lock.json"
    ) {
      throw new CliError("Existing DSH candidate branch contains unexpected commits or files.", 65);
    }
    const existingLock = parseEngineLock(
      await targetLockAt(reader, repository, existingSha),
      upstreamRepository,
    );
    const expectedLock = parseEngineLock(candidateLock, upstreamRepository);
    if (
      existingLock.engine.version !== candidate.version ||
      existingLock.engine.commit !== candidate.commit_sha ||
      existingLock.engine.ref !== candidate.tag ||
      expectedLock.engine.commit !== existingLock.engine.commit ||
      expectedLock.source.tarball_integrity !== existingLock.source.tarball_integrity
    ) {
      throw new CliError("Existing DSH candidate branch has a different lock; automatic update is blocked.", 65);
    }
    return existingSha;
  } catch (error) {
    if (!isGithubMissing(error)) throw error;
  }

  const baseCommit = await reader.get(`repos/${repository}/git/commits/${baseSha}`);
  const baseTreeSha = getJsonString(
    isJsonRecord(baseCommit) && isJsonRecord(baseCommit.tree) ? baseCommit.tree : null,
    "sha",
  );
  if (!shaPattern.test(baseTreeSha)) throw new CliError("Delta target base tree SHA is invalid.", 65);
  const tree = await writeGithubApi(`repos/${repository}/git/trees`, {
    base_tree: baseTreeSha,
    tree: [
      {
        path: "engine/lock.json",
        mode: "100644",
        type: "blob",
        content: candidateLock,
      },
    ],
  });
  const treeSha = getJsonString(tree, "sha");
  if (!shaPattern.test(treeSha)) throw new CliError("Created DSH candidate tree SHA is invalid.", 65);
  const commit = await writeGithubApi(`repos/${repository}/git/commits`, {
    message: `chore(deps): propose DSH ${candidate.version}\n\n候选锁定指向 ${candidate.tag} 与 ${candidate.commit_sha}；通过验证和审核前不得合并。`,
    tree: treeSha,
    parents: [baseSha],
  });
  const commitSha = getJsonString(commit, "sha");
  if (!shaPattern.test(commitSha)) throw new CliError("Created DSH candidate commit SHA is invalid.", 65);
  const ref = await writeGithubApi(`repos/${repository}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: commitSha,
  });
  if (objectSha(ref, "created candidate branch") !== commitSha) {
    throw new CliError("GitHub created an unexpected DSH candidate branch head.", 65);
  }
  return commitSha;
}

async function assertPullChangesOnlyEngineLock(
  reader: GithubReader,
  repository: string,
  prNumber: number,
): Promise<void> {
  const files = await reader.get(
    `repos/${repository}/pulls/${prNumber}/files?per_page=100`,
  );
  if (
    !Array.isArray(files) ||
    files.length !== 1 ||
    !isJsonRecord(files[0]) ||
    getJsonString(files[0], "filename") !== "engine/lock.json"
  ) {
    throw new CliError("Existing DSH candidate PR contains changes beyond the authoritative engine lock.", 65);
  }
}

type CandidatePullIdentity = Pick<DshCandidateRecord, "version" | "tag" | "commit_sha">;

function pullRequestBody(candidate: CandidatePullIdentity, baseline: EngineLock): string {
  return [
    "由 Action Worker 根据 DSH 上游 release tag 自动生成的候选锁定 PR。",
    "",
    `- 上游 tag：${candidate.tag}`,
    `- 上游版本：${candidate.version}`,
    `- 上游 commit：${candidate.commit_sha}`,
    `- 当前稳定基线：${baseline.engine.version} (${baseline.engine.commit})`,
    "- 初始草稿仅修改权威运行时锁 engine/lock.json；产品基线具备准备能力时，由可信基线生成版本专属依赖锁、运行时摘要与补丁。不得改变既有裁剪、安全策略或产品源码。",
    "- 只有完整 L1-L3 受信验收通过后才自动进入普通安全、CI 与合并队列；未通过仍保留人工审核。",
  ].join("\n");
}

/** Draft candidates cannot be auto-merged before L1-L3 validation completes. */
export function buildDshCandidatePullRequest(
  candidate: CandidatePullIdentity,
  baseline: EngineLock,
  branch: string,
  targetBranch: string,
): Record<string, unknown> {
  return {
    title: `chore(deps): propose DSH ${candidate.version}`,
    head: branch,
    base: targetBranch,
    body: pullRequestBody(candidate, baseline),
    draft: true,
  };
}

/** Post-merge validation is still required until the durable candidate is VALIDATED. */
export function mergedCandidateRequiresValidation(
  candidate: Pick<DshCandidateRecord, "status" | "promotion_receipt">,
): boolean {
  return candidate.status !== "VALIDATED" || !candidate.promotion_receipt;
}

async function recordPullRequest(
  store: NonNullable<ReturnType<typeof createDshStateStore>>,
  candidateKey: string,
  prNumber: number,
): Promise<void> {
  await store.update(
    "dsh-upstream",
    (current, now) => {
      if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
      return markDshCandidatePrOpen(current, candidateKey, prNumber, now.toISOString());
    },
    "Record DSH candidate pull request",
  );
}

async function reconcileClosedCandidate(
  store: NonNullable<ReturnType<typeof createDshStateStore>>,
  reader: GithubReader,
  repository: string,
  candidate: DshCandidateRecord,
): Promise<void> {
  if (candidate.pr_number === null) return;
  let pull: unknown;
  try {
    pull = await reader.get(`repos/${repository}/pulls/${candidate.pr_number}`);
  } catch (error) {
    if (!isGithubMissing(error)) throw error;
    pull = null;
  }
  if (isJsonRecord(pull) && pull.state === "open") {
    console.log(`DSH candidate PR #${candidate.pr_number} remains active; no competing candidate is opened.`);
    return;
  }
  if (isJsonRecord(pull) && pull.merged === true) {
    if (mergedCandidateRequiresValidation(candidate)) {
      console.log(
        `DSH candidate PR #${candidate.pr_number} was merged before validation completed; retaining ${candidate.status} for report consumption.`,
      );
      return;
    }
    await store.update(
      "dsh-upstream",
      (current, now) => {
        if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
        return markDshCandidateMerged(
          current,
          candidate.candidate_key,
          candidate.pr_number!,
          now.toISOString(),
        );
      },
      "Record merged DSH candidate pull request",
    );
    console.log(`DSH candidate PR #${candidate.pr_number} is merged; discovery will reconcile the new baseline next cycle.`);
    return;
  }
  await store.update(
    "dsh-upstream",
    (current, now) => {
      if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
      return rejectDshCandidate(
        current,
        candidate.candidate_key,
        "CANDIDATE_PR_CLOSED_WITHOUT_MERGE",
        now.toISOString(),
      );
    },
    "Reject closed DSH candidate pull request",
  );
  console.log(`DSH candidate PR #${candidate.pr_number} was closed without merge and is recorded as rejected.`);
}

async function recordDiscoveredCandidatePrClosure(
  store: NonNullable<ReturnType<typeof createDshStateStore>>,
  candidate: DshCandidateRecord,
  prNumber: number,
  merged: boolean,
): Promise<void> {
  await store.update(
    "dsh-upstream",
    (current, now) => {
      if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
      return merged
        ? markDshCandidateMerged(current, candidate.candidate_key, prNumber, now.toISOString())
        : rejectDshCandidate(
          current,
          candidate.candidate_key,
          "CANDIDATE_PR_CLOSED_WITHOUT_MERGE",
          now.toISOString(),
        );
    },
    merged ? "Record merged DSH candidate pull request" : "Reject closed DSH candidate pull request",
  );
  console.log(
    merged
      ? `DSH candidate PR #${prNumber} was already merged and is recorded in durable state.`
      : `DSH candidate PR #${prNumber} was already closed without merge and is recorded as rejected.`,
  );
}

async function main(): Promise<void> {
  const policy = readDshValidationPolicy();
  if (!repositoryPattern.test(policy.target_repository)) {
    throw new CliError("DSH target repository policy is invalid.", 65);
  }
  const readToken = process.env.AW_DSH_TARGET_READ_TOKEN ?? "";
  if (!readToken) throw new CliError("DSH candidate PR creation requires a scoped target read token.", 77);
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", readToken);
  const store = createDshStateStore();
  if (!store) throw new CliError("DSH candidate PR creation requires durable discovery state.", 77);
  let current = await store.read("dsh-upstream");
  if (!current) {
    console.log("DSH candidate PR creation skipped: no durable discovery state exists.");
    return;
  }
  const replacement = newerCandidateAfterReview(current.document);
  if (replacement) {
    const pull = await reader.get(`repos/${policy.target_repository}/pulls/${replacement.review.pr_number}`);
    // An old merged PR with a lost report cannot monopolize the slot forever.
    // Read the exact currently adopted engine lock; never synthesize its receipt.
    if (replacement.review.reason === "REVIEW_REQUIRED: REPORT_ARTIFACT_MISSING" &&
        isJsonRecord(pull) && pull.state === "closed" && pull.merged === true) {
      const commit = await reader.get(
        `repos/${policy.target_repository}/commits/${encodeURIComponent(policy.target_branch)}`,
      );
      const sha = getJsonString(commit, "sha");
      if (!shaPattern.test(sha)) throw new CliError("Target branch head SHA is invalid.", 65);
      const baseline = parseEngineLock(await targetLockAt(reader, policy.target_repository, sha), policy.upstream_repository);
      if (retireMergedMissingReportReview(current.document, replacement, pull, baseline, new Date().toISOString()) !== current.document) {
        await store.update("dsh-upstream", (document, now) => {
          if (!document) throw new CliError("DSH durable candidate state disappeared.", 65);
          return retireMergedMissingReportReview(document, replacement, pull, baseline, now.toISOString());
        }, "Retire historical merged DSH review with missing report");
        console.log(`DSH historical merged PR #${replacement.review.pr_number} has no report; failure retained, rechecking eligibility in this recovery.`);
        current = await store.read("dsh-upstream");
        if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
      }
    }
    // Preserve the previous draft and require an actual open draft before retiring its automated slot.
    if (isJsonRecord(pull) && pull.state === "open" && pull.draft === true) {
      await store.update("dsh-upstream", (document, now) => {
        if (!document) throw new CliError("DSH durable candidate state disappeared.",65);
        const live = newerCandidateAfterReview(document);
        if (live?.review.candidate_key !== replacement.review.candidate_key || live.newer.candidate_key !== replacement.newer.candidate_key) return document;
        return supersedeDshCandidate(document,live.review.candidate_key,`NEWER_RELEASE_AVAILABLE: ${live.newer.version}; failed draft retained for review`,now.toISOString());
      }, "Retire failed candidate automation slot");
      console.log(`DSH failed draft #${replacement.review.pr_number} retained; rechecking eligibility in this recovery.`);
      current = await store.read("dsh-upstream");
      if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
    }
  }
  const active = Object.values(current.document.dsh_upstream.candidates).find(
    dshCandidateHasPendingValidation,
  );
  if (active) {
    await reconcileClosedCandidate(store, reader, policy.target_repository, active);
    return;
  }
  const candidate = selectDshCandidateForPr(current.document);
  if (!candidate) {
    console.log("DSH candidate PR creation skipped: no eligible undispatched candidate exists.");
    return;
  }

  const baseCommit = await reader.get(
    `repos/${policy.target_repository}/commits/${encodeURIComponent(policy.target_branch)}`,
  );
  const baseSha = getJsonString(baseCommit, "sha");
  if (!shaPattern.test(baseSha)) throw new CliError("Delta Custom branch head SHA is invalid.", 65);
  const baseRaw = await targetLockAt(reader, policy.target_repository, baseSha);
  const baseline = parseEngineLock(baseRaw, policy.upstream_repository);
  const order = compareDshVersions(candidate.version, baseline.engine.version);
  if (order < 0) {
    await store.update(
      "dsh-upstream",
      (document, now) => {
        if (!document) throw new CliError("DSH durable candidate state disappeared.", 65);
        return supersedeDshCandidate(
          document,
          candidate.candidate_key,
          "TARGET_BASELINE_ADVANCED",
          now.toISOString(),
        );
      },
      "Supersede stale DSH candidate",
    );
    console.log(`DSH candidate ${candidate.version} is no longer newer than the current baseline; no PR opened.`);
    return;
  }
  if (order === 0 && candidate.commit_sha === baseline.engine.commit) {
    await store.update(
      "dsh-upstream",
      (document, now) => {
        if (!document) throw new CliError("DSH durable candidate state disappeared.", 65);
        return supersedeDshCandidate(
          document,
          candidate.candidate_key,
          "CANDIDATE_ALREADY_BASELINE",
          now.toISOString(),
        );
      },
      "Supersede already-applied DSH candidate",
    );
    console.log(`DSH candidate ${candidate.version} is already the current baseline; no PR opened.`);
    return;
  }
  if (order === 0) {
    throw new CliError("DSH candidate reuses the baseline version with a different commit; review is required.", 65);
  }
  const candidateLock = prepareDshCandidateEngineLock(
    baseRaw,
    candidate,
    policy.upstream_repository,
    policy.release_tag_prefix,
    new Date().toISOString().slice(0, 10),
    await resolveDshNpmArtifact(candidate.version),
  );
  const branch = dshCandidateBranchName(candidate.version, candidate.commit_sha);
  const pulls = await reader.get(
    `repos/${policy.target_repository}/pulls?state=all&base=${encodeURIComponent(policy.target_branch)}&head=${encodeURIComponent(`${policy.target_repository.split("/")[0]}:${branch}`)}&per_page=100`,
  );
  if (!Array.isArray(pulls)) throw new CliError("GitHub DSH pull request inventory is invalid.", 65);
  const matchingPulls = pulls.filter((pull) => isJsonRecord(pull) && getJsonNumber(pull, "number") > 0);
  const openPulls = matchingPulls.filter((pull) => isJsonRecord(pull) && pull.state === "open");
  if (openPulls.length > 1) {
    throw new CliError("Multiple open DSH candidate pull requests exist for the same immutable candidate.", 65);
  }
  const existingPull = openPulls[0] ?? matchingPulls.sort((left, right) =>
    getJsonNumber(right, "number") - getJsonNumber(left, "number"),
  )[0];
  let prNumber: number;
  let prHeadSha: string;
  if (existingPull) {
    prNumber = readPullNumber(existingPull);
    if (isJsonRecord(existingPull) && existingPull.state !== "open") {
      await recordDiscoveredCandidatePrClosure(
        store,
        candidate,
        prNumber,
        existingPull.merged === true,
      );
      return;
    }
    const headSha = getJsonString(
      isJsonRecord(existingPull) && isJsonRecord(existingPull.head) ? existingPull.head : null,
      "sha",
    );
    if (!shaPattern.test(headSha)) throw new CliError("Existing DSH candidate PR head SHA is invalid.", 65);
    const lock = parseEngineLock(
      await targetLockAt(reader, policy.target_repository, headSha),
      policy.upstream_repository,
    );
    if (lock.engine.version !== candidate.version || lock.engine.commit !== candidate.commit_sha || lock.source.tarball_integrity !== parseEngineLock(candidateLock, policy.upstream_repository).source.tarball_integrity) {
      throw new CliError("Existing DSH candidate PR no longer pins the discovered candidate.", 65);
    }
    await assertPullChangesOnlyEngineLock(reader, policy.target_repository, prNumber);
    prHeadSha = headSha;
  } else {
    const headSha = await commitCandidateBranch(
      reader,
      policy.target_repository,
      branch,
      baseSha,
      candidateLock,
      candidate,
      policy.upstream_repository,
    );
    const created = await writeGithubApi(
      `repos/${policy.target_repository}/pulls`,
      buildDshCandidatePullRequest(candidate, baseline, branch, policy.target_branch),
    );
    prNumber = readPullNumber(created);
    const createdHeadSha = getJsonString(
      isJsonRecord(created) && isJsonRecord(created.head) ? created.head : null,
      "sha",
    );
    if (createdHeadSha !== headSha) {
      throw new CliError("Created DSH candidate PR head does not match the generated commit.", 65);
    }
    prHeadSha = createdHeadSha;
  }
  await recordPullRequest(store, candidate.candidate_key, prNumber);
  let tier: "PREPARE" | "L1" = "L1";
  try {
    await reader.get(`repos/${policy.target_repository}/contents/engine/runtime-inputs.json?ref=${baseSha}`);
    tier = "PREPARE";
  } catch (error) { if (!isGithubMissing(error)) throw error; }
  if (tier === "PREPARE") {
    // The consumer checks trusted base capability before dispatch and recovers from failures.
    console.log(`DSH candidate PR #${prNumber} recorded; awaiting version-specific input preparation.`);
    return;
  }
  await dispatchCandidateValidation({
    repository: policy.target_repository,
    branch: policy.target_branch,
    candidate,
    prNumber,
    baseSha,
    headSha: prHeadSha,
    tier,
  });
  console.log(`DSH candidate PR #${prNumber} recorded and L1 validation dispatched for ${candidate.tag}@${candidate.commit_sha}; merge remains gated.`);
}

if (isMain(import.meta.url)) void main().catch(handleError);
