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
  isGithubMissing,
} from "./github-api.ts";
import { classifyDshReleaseChannel, createDshStateStore, isDshProductRelease, isPublishedDshRelease } from "./dsh-upstream-discovery.ts";
import {
  evaluateDshValidationReport,
  readDshValidationPolicy,
  type DshValidationDecision,
  type DshValidationPolicy,
  type DshValidationTier,
} from "./dsh-upstream-validation.ts";
import {
  dshCandidateHasPendingValidation,
  recordDshValidationDecision,
} from "./dsh-upstream-state.ts";
import { assertCurrentDshTag, promotionPolicyDigest } from "./dsh-promotion-gate.ts";
import { assertDshCandidateScope, assertDshRuntimeInputData, readReviewedDshPatchSet } from "./dsh-candidate-scope.ts";
import { dshCandidateBranchName, writeGithubApi } from "./dsh-upstream-pr.ts";
import type { DshCandidateRecord, DshPromotionReceipt } from "./state-ledger.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const shaPattern = /^[0-9a-f]{40}$/u;
const workflowPath = ".github/workflows/dsh-upstream-validation.yml";

type EngineLock = { engine: { repository: string; version: string; commit: string; ref?: string }; source: {tarball_integrity?: string} };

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

/** GitHub may report the old merge-base snapshot on an open draft even after
 * the protected target ref advances. Use the separately read ref for a draft,
 * never replace a merged or ready PR's recorded acceptance identity. */
export function candidateVerifierBase(pull: Record<string, unknown>, targetRef: unknown): string {
  const sha=getJsonString(pull.state==="open"&&pull.draft===true?targetRef:pull.base,"sha");
  if(!shaPattern.test(sha)) throw new CliError("Current DSH candidate PR has an invalid base SHA.",65);
  return sha;
}

/** GitHub compare files are relative to the merge base, not necessarily the
 * requested protected base. Matching candidate data alone never proves ancestry. */
export function candidateComparisonIsCurrent(comparison:unknown,base:string):boolean {
  return isJsonRecord(comparison)&&shaPattern.test(base)&&comparison.status==="ahead"&&
    getJsonString(comparison.merge_base_commit,"sha")===base&&
    Number.isSafeInteger(comparison.ahead_by)&&getJsonNumber(comparison,"ahead_by")>0&&
    comparison.behind_by===0;
}

export function candidateDispatchIsCurrent(
  pull:unknown,targetRef:unknown,candidate:DshCandidateRecord,pr:number,base:string,head:string,
):boolean {
  return candidatePullIsConsumable(pull,pr,candidate.target_repository,candidate.target_branch)&&
    pull.state==="open"&&getJsonString(pull.head,"ref")===dshCandidateBranchName(candidate.version,candidate.commit_sha)&&
    getJsonString(pull.head,"sha")===head&&getJsonString(targetRef,"sha")===base&&
    shaPattern.test(head)&&shaPattern.test(base);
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
  tier: DshValidationTier | "PREPARE",
  prNumber: number,
  baseSha: string,
  headSha: string,
): string {
  return `DSH ${candidate.version} ${tier} PR #${prNumber} base-${baseSha} head-${headSha}`;
}

export function artifactName(prNumber: number, headSha: string, tier: DshValidationTier | "PREPARE"): string {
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
  reader:GithubReader,
  repository: string,
  branch: string,
  candidate: DshCandidateRecord,
  tier: DshValidationTier | "PREPARE",
  prNumber: number,
  baseSha: string,
  headSha: string,
): Promise<boolean> {
  // A protected base or candidate head may change while planning the next tier.
  // Never dispatch a live workflow for an obsolete immutable acceptance tuple.
  const [pull,targetRef,comparison]=await Promise.all([
    reader.get(`repos/${repository}/pulls/${prNumber}`),
    reader.get(`repos/${repository}/commits/${encodeURIComponent(branch)}`),
    reader.get(`repos/${repository}/compare/${baseSha}...${headSha}`),
  ]);
  if(!candidateDispatchIsCurrent(pull,targetRef,candidate,prNumber,baseSha,headSha)||
     !candidateComparisonIsCurrent(comparison,baseSha)){
    console.log(`DSH ${tier} dispatch deferred for PR #${prNumber}: candidate or protected base changed.`);
    return false;
  }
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
  return true;
}

export function expectedDigests(input: {
  baselineLock: string;
  candidateLock: string;
  reviewedSurface: string;
  capabilityDecisions: string;
  dshPatchRules: string;
  verifier: string;
  upstreamSurfaceAudit: string;
  capabilityDecisionAudit: string;
  dshRuleEvaluator: string;
  dshPatchPlanner: string;
  dshPatchApplier: string;
  candidatePreparation: string;
  dshRuleTests: string;
  nodeVersion: string;
}): {
  policy: string;
  tests: string;
  environment: string;
} {
  // Match the reviewed verifier's complete digest cohort. In particular,
  // patch rules and their execution/test code are part of the evidence, not
  // optional inputs. Never accept an old or partially populated formula.
  if ([input.baselineLock, input.candidateLock, input.reviewedSurface,
    input.capabilityDecisions, input.dshPatchRules, input.verifier,
    input.upstreamSurfaceAudit, input.capabilityDecisionAudit,
    input.dshRuleEvaluator, input.dshPatchPlanner, input.dshPatchApplier,
    input.candidatePreparation, input.dshRuleTests].some((value) => typeof value !== "string" || value.length === 0)) {
    throw new CliError("Trusted DSH digest inputs are incomplete.", 65);
  }
  const policy = sha256(JSON.stringify({
    baselineLock: input.baselineLock,
    candidateLock: input.candidateLock,
    reviewedSurface: input.reviewedSurface,
    capabilityDecisions: input.capabilityDecisions,
    dshPatchRules: input.dshPatchRules,
  }));
  const tests = sha256(JSON.stringify({
    verifier: input.verifier,
    upstreamSurfaceAudit: input.upstreamSurfaceAudit,
    capabilityDecisionAudit: input.capabilityDecisionAudit,
    dshRuleEvaluator: input.dshRuleEvaluator,
    dshPatchPlanner: input.dshPatchPlanner,
    dshPatchApplier: input.dshPatchApplier,
    candidatePreparation: input.candidatePreparation,
    dshRuleTests: input.dshRuleTests,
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
  promotionReceipt?: DshPromotionReceipt,
): Promise<void> {
  const store = createDshStateStore();
  if (!store) throw new CliError("DSH report consumption requires durable candidate state.", 77);
  await store.update(
    "dsh-upstream",
    (current, now) => {
      if (!current) throw new CliError("DSH durable candidate state disappeared.", 65);
      if (promotionReceipt && !Object.values(current.dsh_upstream.observed_tags).some(item =>
        item.target_repository === candidate.target_repository && item.target_branch === candidate.target_branch &&
        item.upstream_repository === candidate.upstream_repository && item.tag === candidate.tag &&
        item.moved_at === null && item.original_commit_sha === candidate.commit_sha && item.current_commit_sha === candidate.commit_sha)) {
        throw new CliError("DSH durable tag identity changed before promotion.", 65);
      }
      return recordDshValidationDecision(
        current,
        candidate.candidate_key,
        prNumber,
        decision,
        reasons,
        now.toISOString(),
        promotionReceipt,
      );
    },
    `Record central DSH ${tier} validation decision`,
  );
}

/** The candidate preparation workflow is read-only. Only the central writer can append the
 * version-specific data, and its write is a fast-forward from the exact draft head. */
export function preparedCandidateFiles(
  report: unknown,
  identity: { base: string; head: string; version: string; commit: string; runId: number; attempt: number },
  baseLock: string, candidateLock: string, baseInputs: string, baseDecisions: string,
  trusted: Readonly<Record<string,string>> | null = null,
): Record<string, string> {
  if (!isJsonRecord(report) || report.schema_version !== 1 || report.status !== "PASS" ||
      report.base_sha !== identity.base || report.head_sha !== identity.head ||
      report.version !== identity.version || report.commit_sha !== identity.commit ||
      report.run_id !== String(identity.runId) || report.run_attempt !== identity.attempt ||
      !isJsonRecord(report.files)) throw new CliError("Untrusted DSH preparation artifact identity.", 65);
  const files: Record<string, string> = {};
  let bytes = 0;
  for (const [path, value] of Object.entries(report.files)) {
    if (typeof value !== "string" || path === "engine/lock.json") throw new CliError("Invalid DSH prepared data.", 65);
    bytes += Buffer.byteLength(value);
    if (bytes > 8 * 1024 * 1024 || Buffer.byteLength(value) > 4 * 1024 * 1024 || Object.keys(files).length >= 64) {
      throw new CliError("DSH prepared data exceeds bound.", 65);
    }
    Object.defineProperty(files, path, {value, enumerable: true});
  }
  if(trusted) for(const [path,raw] of Object.entries(trusted)) {
    if(files[path]!==raw) throw new CliError("Prepared artifact changed a reviewed base patch.",65);
  }
  const changes = [{path:"engine/lock.json",status:"M"}, ...Object.keys(files).filter(path=>!trusted||!Object.hasOwn(trusted,path)).map(path => ({
    path, status: ["engine/runtime-inputs.json", "engine/upstream-decisions.json"].includes(path) ? "M" : "A",
  }))];
  assertDshCandidateScope(baseLock, candidateLock, changes, true,trusted!==null);
  assertDshRuntimeInputData(baseLock, candidateLock, baseInputs, files["engine/runtime-inputs.json"]!,
    baseDecisions, files["engine/upstream-decisions.json"]!, files);
  return Object.fromEntries(Object.entries(files).filter(([path])=>!trusted||!Object.hasOwn(trusted,path)));
}

/** Only resume a failed, lock-only draft against a reviewed newer verifier.
 * No prepared data, receipt, changed product pin, or unrelated review is carried forward. */
export function canRefreshFailedPreparation(
  candidate: DshCandidateRecord, comparison: unknown, runs: readonly unknown[],
  repository: string, branch: string, pr: number, base: string, head: string,
): string | null {
  if (!isJsonRecord(comparison) || comparison.status !== "diverged" ||
      candidate.pr_number !== pr || candidate.target_repository !== repository ||
      candidate.target_branch !== branch || candidate.promotion_receipt ||
      !(candidate.status === "PR_OPEN" && candidate.reason === null ||
        candidate.status === "REVIEW_REQUIRED" && candidate.reason === "REVIEW_REQUIRED: PREPARATION_FAILED_OR_BASE_CHANGED")) return null;
  const files = getJsonArray(comparison,"files");
  if (files.length !== 1 || getJsonString(files[0],"filename") !== "engine/lock.json" ||
      getJsonString(files[0],"status") !== "modified") return null;
  const oldBase = getJsonString(comparison.merge_base_commit,"sha");
  if (!shaPattern.test(oldBase) || oldBase === base || oldBase === head) return null;
  const expected = expectedRunName(candidate,"PREPARE",pr,oldBase,head);
  const previous = runs.filter(run => trustedRunMatches(run,expected,repository,branch))
    .sort((a,b)=>getJsonNumber(b,"run_number")-getJsonNumber(a,"run_number"))[0];
  return getJsonString(previous,"head_sha") === oldBase &&
    getJsonString(previous,"status") === "completed" &&
    getJsonString(previous,"conclusion") === "failure" ? oldBase : null;
}

/** Recover a prepared candidate only when its own recent L2 run actually failed.
 * A new protected base alone must not authorize retrying a rejected candidate. */
export function failedRuntimeRefreshEvidence(
  candidate: DshCandidateRecord, comparison: unknown, runs: readonly unknown[],
  repository: string, branch: string, pr: number, base: string, head: string, now=Date.now(),
): {oldBase:string; runId:number} | null {
  if (!isJsonRecord(comparison) || comparison.status !== "diverged" ||
      candidate.pr_number !== pr || candidate.target_repository !== repository ||
      candidate.target_branch !== branch || candidate.promotion_receipt ||
      !((candidate.status === "PR_OPEN" || candidate.status === "VALIDATING") && candidate.reason === null ||
        candidate.status === "REVIEW_REQUIRED" && [
          "REVIEW_REQUIRED: REPORT_ARTIFACT_MISSING",
          "BLOCKED: POLICY_DIGEST_MISMATCH; TEST_DIGEST_MISMATCH",
        ].includes(candidate.reason ?? ""))) return null;
  const files=getJsonArray(comparison,"files");
  if(files.length<2 || !files.some(file=>getJsonString(file,"filename")==="engine/lock.json"&&getJsonString(file,"status")==="modified")) return null;
  const oldBase=getJsonString(comparison.merge_base_commit,"sha");
  if(!shaPattern.test(oldBase)||oldBase===base||oldBase===head) return null;
  const previous=runs.filter(run=>trustedRunMatches(run,expectedRunName(candidate,"L2",pr,oldBase,head),repository,branch))
    .sort((a,b)=>getJsonNumber(b,"run_number")-getJsonNumber(a,"run_number"))[0];
  const created=Date.parse(getJsonString(previous,"created_at"));
  if(getJsonString(previous,"head_sha")!==oldBase||getJsonString(previous,"status")!=="completed"||
     !["failure","timed_out"].includes(getJsonString(previous,"conclusion"))||
     !Number.isFinite(created)||created>now||now-created>7*24*60*60*1000) return null;
  return {oldBase,runId:getJsonNumber(previous,"id")};
}

export function missingWindowsRuntimeReport(value:unknown,runId:number,version:string):boolean {
  const jobs=getJsonArray(value,"jobs");
  const find=(name:string) => jobs.filter(job=>getJsonString(job,"name")===name&&
    getJsonNumber(job,"run_id")===runId&&getJsonString(job,"status")==="completed");
  const linux=find(`Validate DSH ${version} L2`),windows=find("Real native Windows acceptance");
  if(linux.length!==1||windows.length!==1||getJsonString(linux[0],"conclusion")!=="success"||
     getJsonString(windows[0],"conclusion")!=="failure") return false;
  return ["Run real product acceptance","Preserve Windows acceptance report"].every(name=>
    getJsonArray(windows[0],"steps").some(step=>getJsonString(step,"name")===name&&getJsonString(step,"conclusion")==="failure"));
}

/** Rebuild a lock-only draft from the actual protected base. Keep old commits as
 * parents, retain failure records, and always re-run preparation and L1-L3. */
async function refreshCandidateBaseline(input:{
  reader:GithubReader;repository:string;branch:string;candidate:DshCandidateRecord;
  pr:number;base:string;head:string;oldBase:string;candidateLock:string;
}):Promise<boolean>{
  const {reader,repository,branch,candidate,pr,base,head,oldBase,candidateLock}=input;
  const candidateBranch=dshCandidateBranchName(candidate.version,candidate.commit_sha);
  const live=await reader.get(`repos/${repository}/pulls/${pr}`);
  if(!candidatePullIsConsumable(live,pr,repository,branch)||live.state!=="open"||live.draft!==true||
     ![oldBase,base].includes(getJsonString(live.base,"sha"))||getJsonString(live.head,"sha")!==head||
     getJsonString(live.head,"ref")!==candidateBranch) return false;
  const liveBase=await reader.get(`repos/${repository}/commits/${encodeURIComponent(branch)}`);
  if(getJsonString(liveBase,"sha")!==base) return false;
  await assertCurrentDshTag(candidate.tag,candidate.commit_sha);
  const baseCommit=await reader.get(`repos/${repository}/git/commits/${base}`);
  const baseTree=getJsonString(isJsonRecord(baseCommit)?baseCommit.tree:null,"sha");
  if(!shaPattern.test(baseTree)) throw new CliError("Refreshed preparation base tree unavailable.",65);
  const tree=await writeGithubApi(`repos/${repository}/git/trees`,{base_tree:baseTree,
    tree:[{path:"engine/lock.json",content:candidateLock,mode:"100644",type:"blob"}]});
  const treeSha=getJsonString(tree,"sha");
  if(!shaPattern.test(treeSha)) throw new CliError("Refreshed preparation tree unavailable.",65);
  const commit=await writeGithubApi(`repos/${repository}/git/commits`,{tree:treeSha,parents:[head,base],
    message:`chore(deps): refresh DSH ${candidate.version} preparation baseline\n\n保留原候选锁与失败记录，接入已验收的基线修复；使用新提交重新验证。`});
  const commitSha=getJsonString(commit,"sha");
  if(!shaPattern.test(commitSha)) throw new CliError("Refreshed preparation commit unavailable.",65);
  const updated=await writeGithubApi(`repos/${repository}/git/refs/heads/${candidateBranch}`,{sha:commitSha,force:false},"PATCH");
  if(getJsonString(isJsonRecord(updated)?updated.object:null,"sha")!==commitSha) throw new CliError("Refreshed preparation head not verified.",65);
  if(await dispatchStage(reader,repository,branch,candidate,"PREPARE",pr,base,commitSha))
    console.log(`DSH candidate PR #${pr} resumed preparation against reviewed base ${base}.`);
  else
    console.log(`DSH candidate PR #${pr} refreshed to reviewed base ${base}; preparation awaits current identity visibility.`);
  return false;
}

async function prepareProductCandidate(input: {
  reader: GithubReader; repository: string; branch: string; candidate: DshCandidateRecord;
  pr: number; base: string; head: string; runs: unknown[];
}): Promise<boolean> {
  const {reader, repository, branch, candidate, pr, base, head, runs} = input;
  let baseInputs: string;
  try {
    baseInputs = await readTargetFile(reader, repository, "engine/runtime-inputs.json", base);
  } catch (error) { if (isGithubMissing(error)) return true; throw error; }
  const comparison = await reader.get(`repos/${repository}/compare/${base}...${head}`);
  const changed = getJsonArray(comparison, "files").map(file => ({
    path: getJsonString(file, "filename"),
    status: ({modified:"M",added:"A"} as Record<string,string>)[getJsonString(file,"status")] ?? "INVALID",
  }));
  const [baseLock,candidateLock] = await Promise.all([
    readTargetFile(reader, repository, "engine/lock.json", base),
    readTargetFile(reader, repository, "engine/lock.json", head),
  ]);
  const oldBase=canRefreshFailedPreparation(candidate,comparison,runs,repository,branch,pr,base,head);
  if(oldBase){
    const oldLock=await readTargetFile(reader,repository,"engine/lock.json",oldBase);
    if(oldLock!==baseLock) {
      console.log(`DSH candidate PR #${pr} requires review: stable product lock changed.`);
      return false;
    }
    const verifier="engine/validation/dsh-candidate-prepare.mjs";
    const [oldVerifier,newVerifier,oldWorkflow,newWorkflow]=await Promise.all([
      readTargetFile(reader,repository,verifier,oldBase),readTargetFile(reader,repository,verifier,base),
      readTargetFile(reader,repository,workflowPath,oldBase),readTargetFile(reader,repository,workflowPath,base),
    ]);
    if(oldVerifier===newVerifier && oldWorkflow===newWorkflow) {
      console.log(`DSH candidate PR #${pr} remains on failed preparation: no reviewed verifier repair.`);
      return false;
    }
    parseCandidateLock(candidateLock,candidate);
    assertDshCandidateScope(baseLock,candidateLock,changed,false);
    return refreshCandidateBaseline({reader,repository,branch,candidate,pr,base,head,oldBase,candidateLock});

  }
  const runtimeFailure=failedRuntimeRefreshEvidence(candidate,comparison,runs,repository,branch,pr,base,head);
  if(runtimeFailure){
    const {oldBase,runId}=runtimeFailure;
    const oldLock=await readTargetFile(reader,repository,"engine/lock.json",oldBase);
    if(oldLock!==baseLock) {
      console.log(`DSH candidate PR #${pr} requires review: stable product lock changed.`);
      return false;
    }
    const verifierPaths=["engine/validation/dsh-candidate-runtime.mjs","scripts/prepare-dsh-runtime.mjs"];
    const changedVerifiers=await Promise.all(verifierPaths.map(async path=>
      await readTargetFile(reader,repository,path,oldBase)!==await readTargetFile(reader,repository,path,base)));
    if(!changedVerifiers.every(Boolean)){
      console.log(`DSH candidate PR #${pr} awaits a reviewed runtime and installer repair.`);
      return false;
    }
    const jobs=await reader.get(`repos/${repository}/actions/runs/${runId}/jobs?per_page=100`);
    if(!missingWindowsRuntimeReport(jobs,runId,candidate.version)||
        await readRunReport(reader,repository,runId,artifactName(pr,head,"L2"))!==null){
      console.log(`DSH candidate PR #${pr} has a product verdict or no matching infrastructure failure; manual review required.`);
      return false;
    }
    // Verify the old prepared cohort before discarding it. No changes besides
    // the actual candidate lock are carried into the new trusted base.
    parseCandidateLock(candidateLock,candidate);
    const trusted=await readReviewedDshPatchSet(oldLock,candidateLock,async path=>{
      try{return await readTargetFile(reader,repository,path,oldBase);}
      catch(error){if(isGithubMissing(error))return null;throw error;}
    });
    assertDshCandidateScope(oldLock,candidateLock,changed,true,trusted!==null);
    const files={...(trusted??{}),...Object.fromEntries(await Promise.all(changed.map(async change=>[
      change.path,await readTargetFile(reader,repository,change.path,head),
    ] as const)))};
    if(trusted)for(const [path,raw] of Object.entries(trusted))if(await readTargetFile(reader,repository,path,head)!==raw)throw new CliError("Reviewed patch changed.",65);
    assertDshRuntimeInputData(oldLock,candidateLock,await readTargetFile(reader,repository,"engine/runtime-inputs.json",oldBase),files["engine/runtime-inputs.json"]!,
      await readTargetFile(reader,repository,"engine/upstream-decisions.json",oldBase),files["engine/upstream-decisions.json"]!,files);
    return refreshCandidateBaseline({reader,repository,branch,candidate,pr,base,head,oldBase,candidateLock});
  }
  if (!candidateComparisonIsCurrent(comparison,base)) {
    console.log(`DSH candidate PR #${pr} does not descend from the protected base; no stale dispatch.`);
    return false;
  }
  let trusted: Record<string,string> | null;
  try {
    trusted=await readReviewedDshPatchSet(baseLock,candidateLock,async path=>{
      try {return await readTargetFile(reader,repository,path,base);}
      catch(error){if(isGithubMissing(error)) return null;throw error;}
    });
  } catch {
    await recordDecision(candidate,pr,"L1","REVIEW_REQUIRED",["TRUSTED_PATCH_REVIEW_INVALID"]);
    return false;
  }
  if (changed.length !== 1 || changed[0]?.path !== "engine/lock.json" || changed[0]?.status !== "M") {
    try {
      assertDshCandidateScope(baseLock,candidateLock,changed,true,trusted!==null);
      const files = {...(trusted??{}),...Object.fromEntries(await Promise.all(changed.map(async change => [
        change.path, await readTargetFile(reader,repository,change.path,head),
      ] as const)))};
      if(trusted) for(const [path,raw] of Object.entries(trusted)) if(await readTargetFile(reader,repository,path,head)!==raw) throw new CliError("Reviewed patch changed.",65);
      assertDshRuntimeInputData(baseLock,candidateLock,baseInputs,files["engine/runtime-inputs.json"]!,
        await readTargetFile(reader,repository,"engine/upstream-decisions.json",base),files["engine/upstream-decisions.json"]!,files);
      return true;
    } catch {
      await recordDecision(candidate,pr,"L1","REVIEW_REQUIRED",["CANDIDATE_INPUT_SCOPE_INVALID"]);
      return false;
    }
  }
  try {
    await readTargetFile(reader, repository, "engine/validation/dsh-candidate-prepare.mjs", base);
    const workflow = await readTargetFile(reader,repository,workflowPath,base);
    if (!workflow.includes("PREPARE")) throw new CliError("Trusted base preparation workflow lacks PREPARE.",65);
  } catch (error) {
    if (!isGithubMissing(error) && !(error instanceof CliError && error.message.includes("lacks PREPARE"))) throw error;
    await recordDecision(candidate,pr,"L1","BLOCKED",["TRUSTED_PRODUCT_PREPARER_UNAVAILABLE"]);
    return false;
  }
  const expected = expectedRunName(candidate,"PREPARE",pr,base,head);
  const run = runs.filter(item => trustedRunMatches(item,expected,repository,branch))
    .sort((a,b)=>getJsonNumber(b,"run_number")-getJsonNumber(a,"run_number"))[0];
  if (!run) {
    if(await dispatchStage(reader,repository,branch,candidate,"PREPARE",pr,base,head))
      console.log(`DSH preparation dispatched for PR #${pr} at ${head}.`);
    return false;
  }
  if (getJsonString(run,"status") !== "completed") return false;
  const id = getJsonNumber(run,"id");
  const attempt = getJsonNumber(run,"run_attempt");
  if (getJsonString(run,"head_sha") !== base || getJsonString(run,"conclusion") !== "success") {
    await recordDecision(candidate,pr,"L1","REVIEW_REQUIRED",["PREPARATION_FAILED_OR_BASE_CHANGED"]);
    return false;
  }
  const report = await readRunReport(reader,repository,id,artifactName(pr,head,"PREPARE"));
  let files: Record<string,string>;
  try {
    files = preparedCandidateFiles(report,{base,head,version:candidate.version,commit:candidate.commit_sha,runId:id,attempt},
      baseLock,candidateLock,baseInputs,await readTargetFile(reader,repository,"engine/upstream-decisions.json",base),trusted);
  } catch {
    await recordDecision(candidate,pr,"L1","REVIEW_REQUIRED",["PREPARATION_ARTIFACT_INVALID"]);
    return false;
  }
  const live = await reader.get(`repos/${repository}/pulls/${pr}`);
  const candidateBranch = dshCandidateBranchName(candidate.version,candidate.commit_sha);
  if (!candidatePullIsConsumable(live,pr,repository,branch) || live.state !== "open" || live.draft !== true ||
      getJsonString(live.base,"sha") !== base || getJsonString(live.head,"sha") !== head ||
      getJsonString(live.head,"ref") !== candidateBranch) return false;
  const liveBase = await reader.get(`repos/${repository}/commits/${encodeURIComponent(branch)}`);
  if (getJsonString(liveBase,"sha") !== base) return false;
  await assertCurrentDshTag(candidate.tag,candidate.commit_sha);
  const headCommit = await reader.get(`repos/${repository}/git/commits/${head}`);
  const headTree = getJsonString(isJsonRecord(headCommit) ? headCommit.tree : null,"sha");
  if (!shaPattern.test(headTree)) throw new CliError("Preparation head tree unavailable.",65);
  const tree = await writeGithubApi(`repos/${repository}/git/trees`,{base_tree:headTree,
    tree:Object.entries(files).map(([path,content])=>({path,content,mode:"100644",type:"blob"}))});
  const treeSha = getJsonString(tree,"sha");
  if (!shaPattern.test(treeSha)) throw new CliError("Prepared tree unavailable.",65);
  const commit = await writeGithubApi(`repos/${repository}/git/commits`,{tree:treeSha,parents:[head],
    message:`chore(deps): prepare DSH ${candidate.version} runtime inputs\n\n由可信基线生成版本专属依赖锁、运行时摘要和补丁；完整 L1-L3 验收前保持草稿。`});
  const commitSha = getJsonString(commit,"sha");
  if (!shaPattern.test(commitSha)) throw new CliError("Prepared commit unavailable.",65);
  const updated = await writeGithubApi(`repos/${repository}/git/refs/heads/${candidateBranch}`,{sha:commitSha,force:false},"PATCH");
  if (getJsonString(isJsonRecord(updated)?updated.object:null,"sha") !== commitSha) throw new CliError("Prepared candidate update not verified.",65);
  console.log(`DSH candidate PR #${pr} prepared; validation will use the exact new head.`);
  return false;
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
    ? Object.values(state.document.dsh_upstream.candidates).find(
      (item) => item.pr_number !== null && dshCandidateHasPendingValidation(item),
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
  if (pull.state === "open" && !isDshProductRelease(candidate.version)) {
    if (candidate.status !== "REVIEW_REQUIRED") {
      await recordDecision(candidate, candidate.pr_number, "L1", "REVIEW_REQUIRED", ["RELEASE_CHANNEL_NOT_ALLOWED"]);
    }
    console.log("DSH candidate release channel is not eligible for product adoption.");
    return;
  }
  if (pull.state === "open" && !await isPublishedDshRelease(candidate.tag, candidate.version)) {
    console.log("DSH candidate is not a currently published official release; validation paused.");
    return;
  }
  const headSha = getJsonString(pull.head, "sha");
  const targetRef = pull.state==="open"&&pull.draft===true
    ? await reader.get(`repos/${repository}/commits/${encodeURIComponent(branch)}`) : null;
  const baseSha = candidateVerifierBase(pull,targetRef);
  if (!shaPattern.test(headSha)) {
    throw new CliError("Current DSH candidate PR has an invalid base or head SHA.", 65);
  }
  const stages = validationStages(candidate, candidate.pr_number, baseSha, headSha, policy);
  const runs = await reader.get(
    `repos/${repository}/actions/workflows/dsh-upstream-validation.yml/runs?event=workflow_dispatch&branch=${encodeURIComponent(branch)}&per_page=100`,
  );
  const workflowRuns = getJsonArray(runs, "workflow_runs");
  if (pull.state === "open" && !await prepareProductCandidate({reader,repository,branch,candidate,pr:candidate.pr_number,base:baseSha,head:headSha,runs:workflowRuns})) return;
  const workflowRef = `${repository}/${workflowPath}@refs/heads/${branch}`;
  const passedRuns: number[] = [];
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
      if(await dispatchStage(reader, repository, branch, candidate, stage.tier, candidate.pr_number, baseSha, headSha))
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
    if (!shaPattern.test(verifierSha) || verifierSha !== baseSha) {
      await recordDecision(candidate, candidate.pr_number, stage.tier, "REVIEW_REQUIRED", ["VERIFIER_BASE_MISMATCH"]);
      return;
    }
    const report = await readRunReport(reader, repository, runId, stage.expectedArtifact);
    if (report === null) {
      await recordDecision(candidate, candidate.pr_number, stage.tier, "REVIEW_REQUIRED", [
        "REPORT_ARTIFACT_MISSING",
      ]);
      console.log(`DSH ${stage.tier} run ${runId} completed without its report artifact; candidate marked for review.`);
      return;
    }

    const [baselineLock, candidateLock, reviewedSurface, capabilityDecisions, verifier, surfaceAudit, decisionAudit,
      dshPatchRules, dshRuleEvaluator, dshPatchPlanner, dshPatchApplier, candidatePreparation, dshRuleTests] =
      await Promise.all([
        readTargetFile(reader, repository, "engine/lock.json", baseSha),
        readTargetFile(reader, repository, "engine/lock.json", headSha),
        readTargetFile(reader, repository, ".github/execution-manifest.json", verifierSha),
        readTargetFile(reader, repository, "engine/upstream-decisions.json", verifierSha),
        readTargetFile(reader, repository, "engine/validation/dsh-candidate-report.mjs", verifierSha),
        readTargetFile(reader, repository, "engine/validation/dsh-candidate-report.spec.mjs", verifierSha),
        readTargetFile(reader, repository, ".github/workflows/dsh-upstream-validation.yml", verifierSha),
        readTargetFile(reader, repository, "engine/dsh-patches/rules.json", verifierSha),
        readTargetFile(reader, repository, "scripts/dsh-patch-rules.mjs", verifierSha),
        readTargetFile(reader, repository, "scripts/check-dsh-patch-upgrade.mjs", verifierSha),
        readTargetFile(reader, repository, "scripts/apply-dsh-patches.mjs", verifierSha),
        readTargetFile(reader, repository, "engine/validation/dsh-candidate-prepare.mjs", verifierSha),
        readTargetFile(reader, repository, "scripts/dsh-patch-rules.test.mjs", verifierSha),
      ]);
    const baseline = parseEngineLock(baselineLock, candidate.upstream_repository);
    const candidateLockValue = parseCandidateLock(candidateLock, candidate);
    const nodeVersion = /node-version:\s*['"]?(\d+\.\d+\.\d+)/.exec(decisionAudit)?.[1];
    if (!nodeVersion) throw new CliError("Trusted candidate Node version unavailable.", 65);
    const digests = expectedDigests({
      baselineLock,
      candidateLock,
      reviewedSurface,
      capabilityDecisions,
      verifier,
      upstreamSurfaceAudit: surfaceAudit,
      capabilityDecisionAudit: decisionAudit,
      dshPatchRules,
      dshRuleEvaluator,
      dshPatchPlanner,
      dshPatchApplier,
      candidatePreparation,
      dshRuleTests,
      nodeVersion,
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
    const reportIdentity = isJsonRecord(report) && report.tier === stage.tier && isJsonRecord(report.candidate) && isJsonRecord(report.upstream) &&
      report.candidate.version === candidate.version && report.candidate.tag === candidate.tag &&
      report.upstream.version === candidate.version && report.upstream.tag === candidate.tag &&
      typeof candidateLockValue.source.tarball_integrity === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(candidateLockValue.source.tarball_integrity) &&
      report.candidate.digest === candidateLockValue.source.tarball_integrity;
    if (evaluation.decision === "PASS" && (!reportIdentity || getJsonString(latest, "conclusion") !== "success")) {
      await recordDecision(candidate, candidate.pr_number, stage.tier, "REVIEW_REQUIRED", ["RUN_OR_ARTIFACT_IDENTITY_INVALID"]);
      return;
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
    passedRuns.push(runId);
    if (stage.tier === stages[stages.length - 1]?.tier) {
      if (passedRuns.length !== 3) throw new CliError("Complete L1-L3 validation required.", 65);
      await assertCurrentDshTag(candidate.tag, candidate.commit_sha);
      if (!await isPublishedDshRelease(candidate.tag, candidate.version)) {
        console.log("DSH official release is no longer published; readiness unchanged.");
        return;
      }
      const live = await reader.get(`repos/${repository}/pulls/${candidate.pr_number}`);
      if (!candidatePullIsConsumable(live, candidate.pr_number, repository, branch) ||
          getJsonString(live.head, "sha") !== headSha || getJsonString(live.base, "sha") !== baseSha ||
          live.state !== "open") {
        console.log("DSH candidate is no longer an open immutable promotion snapshot; no readiness change.");
        return;
      }
      const liveMain = await reader.get(`repos/${repository}/commits/${encodeURIComponent(branch)}`);
      if (getJsonString(liveMain, "sha") !== baseSha) throw new CliError("DSH current target base moved; revalidation required.", 65);
      const commit = await reader.get(`repos/${repository}/commits/${headSha}`);
      const tree = isJsonRecord(commit) && isJsonRecord(commit.commit) ? getJsonString(commit.commit.tree, "sha") : "";
      if (!shaPattern.test(tree) || getJsonString(commit, "sha") !== headSha) throw new CliError("DSH promotion tree unavailable.", 65);
      const receipt: DshPromotionReceipt = {
        base_sha: baseSha, head_sha: headSha, head_tree: tree,
        base_lock_digest: sha256(baselineLock), candidate_lock_digest: sha256(candidateLock),
        policy_digest: promotionPolicyDigest(), run_ids: passedRuns as [number, number, number],
      };
      await recordDecision(candidate, candidate.pr_number, stage.tier, "PASS", [], receipt);
      const channel = classifyDshReleaseChannel(candidate.version);
      if (live.draft === true && channel !== null && isDshProductRelease(candidate.version) &&
          policy.automatic_upgrade_channels.includes(channel)) {
        const token = process.env.AW_DSH_TARGET_WRITE_TOKEN ?? "";
        const id = getJsonString(live, "node_id");
        if (!token || !id) throw new CliError("DSH readiness requires the existing scoped PR writer.", 77);
        const result = JSON.parse(await runText("gh", ["api", "graphql", "--input", "-"], {
          env: { ...process.env, GH_TOKEN: token },
          input: JSON.stringify({ query: "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id isDraft}}}", variables: {id} }),
          timeoutMs: 30_000, maxBuffer: 64 * 1024,
        })) as unknown;
        if (!isJsonRecord(result) || !isJsonRecord(result.data) || !isJsonRecord(result.data.markPullRequestReadyForReview) ||
            !isJsonRecord(result.data.markPullRequestReadyForReview.pullRequest) ||
            result.data.markPullRequestReadyForReview.pullRequest.id !== id ||
            result.data.markPullRequestReadyForReview.pullRequest.isDraft !== false) {
          throw new CliError("DSH readiness transition was not verified.", 65);
        }
      }
      console.log(`DSH L1-L3 validated for PR #${candidate.pr_number}; ordinary security, CI and merge queue still required.`);
      return;
    }
    console.log(`DSH ${stage.tier} report for PR #${candidate.pr_number} passed; continuing to the next validation tier.`);
  }
}

if (isMain(import.meta.url)) void main().catch(handleError);
