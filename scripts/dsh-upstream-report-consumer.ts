import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeGithubContent,
  getJsonArray,
  getJsonNumber,
  getJsonString,
  GithubReader,
  isJsonRecord,
} from "./github-api.ts";
import { createDshStateStore } from "./dsh-upstream-discovery.ts";
import {
  evaluateDshValidationReport,
  readDshValidationPolicy,
  type DshValidationDecision,
  type DshValidationPolicy,
  type DshValidationTier,
} from "./dsh-upstream-validation.ts";
import { recordDshValidationDecision } from "./dsh-upstream-state.ts";
import type { DshCandidateRecord } from "./state-ledger.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/u;
const workflowPath = ".github/workflows/dsh-upstream-validation.yml";
const activeCandidateStatuses = new Set([
  "PR_OPEN",
  "VALIDATING",
  "VALIDATED",
  "REVIEW_REQUIRED",
]);

type EngineLock = { engine: { repository: string; version: string; commit: string; ref?: string } };

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function parseEngineLock(raw: string, repository: string): EngineLock {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new CliError("Delta candidate engine lock is invalid JSON.", 65);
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
    throw new CliError("Delta engine lock does not identify the configured fixed upstream.", 65);
  }
  return value as EngineLock;
}

function parseCandidateLock(raw: string, candidate: DshCandidateRecord): EngineLock {
  const lock = parseEngineLock(raw, candidate.upstream_repository);
  if (
    lock.engine.version !== candidate.version ||
    lock.engine.commit !== candidate.commit_sha ||
    lock.engine.ref !== candidate.tag
  ) {
    throw new CliError("Current DSH PR lock no longer pins the durable candidate identity.", 65);
  }
  return lock;
}

/*
 * Keep this parser separate from parseCandidateLock: the stable base has a
 * different version and SHA by design.
 */
function assertCurrentPullRepository(pull: unknown, repository: string): boolean {
  return (
    isJsonRecord(pull) &&
    isJsonRecord(pull.base) &&
    isJsonRecord(pull.head) &&
    isJsonRecord(pull.base.repo) &&
    isJsonRecord(pull.head.repo) &&
    getJsonString(pull.base.repo, "full_name") === repository &&
    getJsonString(pull.head.repo, "full_name") === repository
  );
}


/**
 * A candidate PR may be consumed while open or after merge. Merged PRs keep
 * their immutable review snapshot and still need the L1-L3 report chain.
 */
export function candidatePullIsConsumable(
  pull: unknown,
  prNumber: number,
  repository: string,
  branch: string,
): pull is Record<string, unknown> {
  if (
    !isJsonRecord(pull) ||
    getJsonNumber(pull, "number") !== prNumber ||
    !isJsonRecord(pull.base) ||
    !isJsonRecord(pull.head) ||
    getJsonString(pull.base, "ref") !== branch ||
    !assertCurrentPullRepository(pull, repository)
  ) {
    return false;
  }
  const state = getJsonString(pull, "state");
  return state === "open" || (state === "closed" && pull.merged === true);
}

async function readTargetFile(
  reader: GithubReader,
  repository: string,
  path: string,
  ref: string,
): Promise<string> {
  const value = await reader.get(
    `repos/${repository}/contents/${path}?ref=${ref}`,
  );
  return decodeGithubContent(value, `Delta ${path} is unavailable at the verified commit.`);
}

export const DSH_VALIDATION_TIERS: readonly DshValidationTier[] = ["L1", "L2", "L3"];

export type DshValidationStage = {
  tier: DshValidationTier;
  expectedName: string;
  expectedArtifact: string;
};

export function expectedRunName(
  candidate: DshCandidateRecord,
  tier: DshValidationTier,
  prNumber: number,
  baseSha: string,
  headSha: string,
): string {
  return `DSH ${candidate.version} ${tier} PR #${prNumber} base-${baseSha} head-${headSha}`;
}

export function artifactName(prNumber: number, headSha: string, tier: DshValidationTier): string {
  return `dsh-validation-${prNumber}-${headSha}-${tier}`;
}

/** Ordered validation stages required by the centrally owned tier policy. */
export function validationStages(
  candidate: DshCandidateRecord,
  prNumber: number,
  baseSha: string,
  headSha: string,
  policy: DshValidationPolicy = readDshValidationPolicy(),
): DshValidationStage[] {
  return DSH_VALIDATION_TIERS.filter((tier) => policy.required_checks_by_tier[tier].length > 0).map((tier) => ({
    tier,
    expectedName: expectedRunName(candidate, tier, prNumber, baseSha, headSha),
    expectedArtifact: artifactName(prNumber, headSha, tier),
  }));
}

export function trustedRunMatches(
  run: unknown,
  expectedName: string,
  repository: string,
  branch: string,
): boolean {
  if (!isJsonRecord(run)) return false;
  const repo = run.repository;
  const runPath = getJsonString(run, "path");
  const expectedPath = [
    workflowPath,
    `${workflowPath}@${branch}`,
    `${workflowPath}@refs/heads/${branch}`,
  ];
  return (
    isJsonRecord(repo) &&
    getJsonString(repo, "full_name") === repository &&
    getJsonNumber(run, "workflow_id") > 0 &&
    getJsonString(run, "event") === "workflow_dispatch" &&
    getJsonString(run, "head_branch") === branch &&
    shaPattern.test(getJsonString(run, "head_sha")) &&
    expectedPath.includes(runPath) &&
    getJsonString(run, "name") === expectedName &&
    getJsonString(run, "display_title") === expectedName &&
    Number.isSafeInteger(getJsonNumber(run, "id")) &&
    getJsonNumber(run, "id") > 0 &&
    Number.isSafeInteger(getJsonNumber(run, "run_attempt")) &&
    getJsonNumber(run, "run_attempt") > 0
  );
}

async function dispatchStage(
  repository: string,
  branch: string,
  candidate: DshCandidateRecord,
  tier: DshValidationTier,
  prNumber: number,
  baseSha: string,
  headSha: string,
): Promise<void> {
  const token = process.env.AW_DSH_TARGET_ACTIONS_TOKEN ?? "";
  if (!token) throw new CliError("DSH validation dispatch requires its scoped Actions token.", 77);
  await runText(
    "gh",
    [
      "api",
      `repos/${repository}/actions/workflows/dsh-upstream-validation.yml/dispatches`,
      "--method",
      "POST",
      "--input",
      "-",
    ],
    {
      env: { ...process.env, GH_TOKEN: token },
      input: JSON.stringify({
        ref: branch,
        inputs: {
          candidate_tag: candidate.tag,
          candidate_version: candidate.version,
          candidate_sha: candidate.commit_sha,
          tier,
          target_branch: branch,
          target_pr_number: String(prNumber),
          target_base_sha: baseSha,
          target_head_sha: headSha,
        },
      }),
      maxBuffer: 64 * 1024,
      timeoutMs: 30_000,
    },
  );
}

export function expectedDigests(input: {
  baselineLock: string;
  candidateLock: string;
  reviewedSurface: string;
  capabilityDecisions: string;
  verifier: string;
  upstreamSurfaceAudit: string;
  capabilityDecisionAudit: string;
  nodeVersion: string;
}): {
  policy: string;
  tests: string;
  environment: string;
} {
  const policy = sha256(JSON.stringify({
    baselineLock: input.baselineLock,
    candidateLock: input.candidateLock,
    reviewedSurface: input.reviewedSurface,
    capabilityDecisions: input.capabilityDecisions,
  }));
  const tests = sha256(JSON.stringify({
    verifier: input.verifier,
    upstreamSurfaceAudit: input.upstreamSurfaceAudit,
    capabilityDecisionAudit: input.capabilityDecisionAudit,
  }));
  const rawNodeVersion = input.nodeVersion.trim();
  const node = rawNodeVersion.startsWith("v") ? rawNodeVersion : `v${rawNodeVersion}`;
  if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(node)) {
    throw new CliError("Trusted Delta Node version file is invalid.", 65);
  }
  return {
    policy,
    tests,
    environment: sha256(JSON.stringify({ platform: "linux", arch: "x64", node })),
  };
}

async function readRunReport(
  reader: GithubReader,
  repository: string,
  runId: number,
  expectedArtifact: string,
): Promise<unknown | null> {
  const inventory = await reader.get(
    `repos/${repository}/actions/artifacts?name=${encodeURIComponent(expectedArtifact)}&per_page=100`,
  );
  const artifacts = getJsonArray(inventory, "artifacts").filter((item) =>
    isJsonRecord(item) &&
    item.name === expectedArtifact &&
    item.expired === false &&
    isJsonRecord(item.workflow_run) &&
    getJsonNumber(item.workflow_run, "id") === runId,
  );
  if (artifacts.length === 0) return null;
  if (artifacts.length !== 1) {
    throw new CliError("Multiple DSH validation artifacts match the same workflow run.", 65);
  }
  const directory = mkdtempSync(join(tmpdir(), "aw-dsh-validation-"));
  try {
    const token = reader.token;
    if (!token) throw new CliError("DSH report download requires the scoped target read token.", 77);
    await runText(
      "gh",
      ["run", "download", String(runId), "--repo", repository, "--name", expectedArtifact, "--dir", directory],
      {
        env: { ...process.env, GH_TOKEN: token },
        maxBuffer: 2 * 1024 * 1024,
        timeoutMs: 60_000,
      },
    );
    const reportPath = join(directory, "report.json");
    if (!existsSync(reportPath)) {
      throw new CliError("Downloaded DSH artifact does not contain report.json.", 65);
    }
    try {
      return JSON.parse(readFileSync(reportPath, "utf8")) as unknown;
    } catch {
      throw new CliError("Downloaded DSH report is invalid JSON.", 65);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function recordDecision(
  candidate: DshCandidateRecord,
  prNumber: number,
  tier: DshValidationTier,
  decision: DshValidationDecision,
  reasons: readonly string[],
): Promise<void> {
  const store = createDshStateStore();
  if (!store) throw new CliError("DSH report consumption requires durable candidate state.", 77);
  await store.update(
    "dsh-upstream",
    (current, now) => {
      if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
      return recordDshValidationDecision(
        current,
        candidate.candidate_key,
        prNumber,
        decision,
        reasons,
        now.toISOString(),
      );
    },
    `Record central DSH ${tier} validation decision`,
  );
}

async function main(): Promise<void> {
  const policy = readDshValidationPolicy();
  const store = createDshStateStore();
  const readToken = process.env.AW_DSH_TARGET_READ_TOKEN ?? "";
  if (!store || !readToken) {
    throw new CliError("DSH report consumption requires durable state and a scoped target read token.", 77);
  }
  const state = await store.read("dsh-upstream");
  const candidate = state
    ? Object.values(state.document.dsh_upstream.candidates).find((item) =>
      activeCandidateStatuses.has(item.status) && item.pr_number !== null,
    )
    : undefined;
  if (!candidate || candidate.pr_number === null) {
    console.log("DSH report consumption skipped: no active candidate PR is recorded.");
    return;
  }
  const repository = policy.target_repository;
  const branch = policy.target_branch;
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", readToken);
  const pull = await reader.get(`repos/${repository}/pulls/${candidate.pr_number}`);
  if (!candidatePullIsConsumable(pull, candidate.pr_number, repository, branch)) {
    console.log(`DSH candidate PR #${candidate.pr_number} is neither open nor merged on the configured target branch; report consumption skipped.`);
    return;
  }
  const headSha = getJsonString(pull.head, "sha");
  const baseSha = getJsonString(pull.base, "sha");
  if (!shaPattern.test(headSha) || !shaPattern.test(baseSha)) {
    throw new CliError("Current DSH candidate PR has an invalid base or head SHA.", 65);
  }
  const stages = validationStages(candidate, candidate.pr_number, baseSha, headSha, policy);
  const runs = await reader.get(
    `repos/${repository}/actions/workflows/dsh-upstream-validation.yml/runs?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=100`,
  );
  const workflowRuns = getJsonArray(runs, "workflow_runs");
  const workflowRef = `${repository}/${workflowPath}@refs/heads/${branch}`;
  for (const stage of stages) {
    const matchingRuns = workflowRuns
      .filter((run) => trustedRunMatches(run, stage.expectedName, repository, branch))
      .sort((left, right) => getJsonNumber(right, "run_number") - getJsonNumber(left, "run_number"));
    const latest = matchingRuns[0];
    if (!latest) {
      if (stage.tier === "L1") {
        const age = Date.now() - Date.parse(candidate.updated_at);
        if (Number.isFinite(age) && age < 10 * 60 * 1000) {
          console.log(`DSH L1 run for PR #${candidate.pr_number} is still propagating; the next scheduled pass will check again.`);
          return;
        }
      }
      await dispatchStage(repository, branch, candidate, stage.tier, candidate.pr_number, baseSha, headSha);
      console.log(`DSH ${stage.tier} validation was dispatched for PR #${candidate.pr_number} at ${headSha}.`);
      return;
    }
    if (getJsonString(latest, "status") !== "completed") {
      console.log(`DSH ${stage.tier} workflow run ${getJsonNumber(latest, "id")} is still running.`);
      return;
    }
    const runId = getJsonNumber(latest, "id");
    const runAttempt = getJsonNumber(latest, "run_attempt");
    const verifierSha = getJsonString(latest, "head_sha");
    if (!shaPattern.test(verifierSha)) throw new CliError("Trusted DSH verifier SHA is invalid.", 65);
    const report = await readRunReport(reader, repository, runId, stage.expectedArtifact);
    if (report === null) {
      await recordDecision(candidate, candidate.pr_number, stage.tier, "REVIEW_REQUIRED", [
        "REPORT_ARTIFACT_MISSING",
      ]);
      console.log(`DSH ${stage.tier} run ${runId} completed without its report artifact; candidate marked for review.`);
      return;
    }

    const [baselineLock, candidateLock, reviewedSurface, capabilityDecisions, verifier, surfaceAudit, decisionAudit, nodeVersion] =
      await Promise.all([
        readTargetFile(reader, repository, "engine/lock.json", baseSha),
        readTargetFile(reader, repository, "engine/lock.json", headSha),
        readTargetFile(reader, repository, "scripts/acceptance/upstream-surface.json", verifierSha),
        readTargetFile(reader, repository, "scripts/acceptance/upstream-decisions.json", verifierSha),
        readTargetFile(reader, repository, "scripts/acceptance/dsh-upstream-candidate-report.mjs", verifierSha),
        readTargetFile(reader, repository, "scripts/acceptance/upstream-surface.mjs", verifierSha),
        readTargetFile(reader, repository, "scripts/acceptance/upstream-decisions.mjs", verifierSha),
        readTargetFile(reader, repository, ".node-version", verifierSha),
      ]);
    const baseline = parseEngineLock(baselineLock, candidate.upstream_repository);
    const candidateLockValue = parseCandidateLock(candidateLock, candidate);
    const digests = expectedDigests({
      baselineLock,
      candidateLock,
      reviewedSurface,
      capabilityDecisions,
      verifier,
      upstreamSurfaceAudit: surfaceAudit,
      capabilityDecisionAudit: decisionAudit,
      nodeVersion: nodeVersion.trim(),
    });
    const evaluation = evaluateDshValidationReport(
      report,
      {
        run_id: String(runId),
        run_attempt: runAttempt,
        pr_number: candidate.pr_number,
        head_sha: headSha,
        base_sha: baseSha,
        expected_candidate_sha: candidate.commit_sha,
        expected_candidate_lock_digest: sha256(candidateLock),
        expected_baseline_commit_sha: baseline.engine.commit,
        expected_baseline_lock_digest: sha256(baselineLock),
        trusted_workflow_ref: workflowRef,
        trusted_verifier_sha: verifierSha,
        expected_policy_digest: digests.policy,
        expected_test_digest: digests.tests,
        expected_environment_digest: digests.environment,
        required_tier: stage.tier,
      },
      policy,
    );
    if (candidateLockValue.engine.commit !== candidate.commit_sha) {
      throw new CliError("Candidate lock changed while its report was being consumed.", 65);
    }
    if (evaluation.decision !== "PASS") {
      const nextStatus = "REVIEW_REQUIRED";
      const nextReason = `${evaluation.decision}: ${evaluation.reasons.join("; ")}`.slice(0, 512);
      if (candidate.status === nextStatus && candidate.reason === nextReason) {
        console.log(`DSH ${stage.tier} central decision for PR #${candidate.pr_number} remains ${evaluation.decision}; no state write needed.`);
        return;
      }
      await recordDecision(candidate, candidate.pr_number, stage.tier, evaluation.decision, evaluation.reasons);
      console.log(
        `DSH ${stage.tier} central decision for PR #${candidate.pr_number}: ${evaluation.decision}${evaluation.reasons.length ? ` (${evaluation.reasons.join("; ")})` : ""}`,
      );
      return;
    }
    if (stage.tier === stages[stages.length - 1]?.tier) {
      if (candidate.status === "VALIDATED" && candidate.reason === null) {
        console.log(`DSH ${stage.tier} central decision for PR #${candidate.pr_number} remains PASS; no state write needed.`);
        return;
      }
      await recordDecision(candidate, candidate.pr_number, stage.tier, "PASS", []);
      console.log(`DSH ${stage.tier} central decision for PR #${candidate.pr_number}: PASS`);
      return;
    }
    console.log(`DSH ${stage.tier} report for PR #${candidate.pr_number} passed; continuing to the next validation tier.`);
  }
}

if (isMain(import.meta.url)) void main().catch(handleError);
