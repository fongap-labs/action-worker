import { isDefaultBranch } from "./branch-publication-policy.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { GithubReader, isJsonRecord, getJsonString } from "./github-api.ts";
import { upstreamGitCommitReader } from "./dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "./dsh-upstream-validation.ts";
import { commitTree, isDshHeadRef, parseMirrorSnapshot, type HeadMirrorIdentity } from "./dsh-mirror-identity.ts";
export { parseMirrorSnapshot } from "./dsh-mirror-identity.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const target = "fongap-labs/delta";
const upstream = "deepseek-ai/deepseek-harness";
const workflow = "dsh-engine-mirror.yml";
const shaPattern = /^[0-9a-f]{40}$/u;
const maxAttempts = 3;
type Reader = Pick<GithubReader, "get">;

export function parseDshUpstreamHead(raw: string): HeadMirrorIdentity {
  const lines = raw.trimEnd().split(/\r?\n/u);
  const ref = /^ref: (refs\/heads\/[^\t]+)\tHEAD$/u.exec(lines[0] ?? "")?.[1];
  const sha = /^([0-9a-f]{40})\tHEAD$/u.exec(lines[1] ?? "")?.[1];
  if (lines.length !== 2 || !isDshHeadRef(ref) || !sha || !shaPattern.test(sha)) {
    throw new CliError("Official DSH default HEAD identity is invalid.", 65);
  }
  return { ref, sha };
}

export async function readDshUpstreamHead(): Promise<HeadMirrorIdentity> {
  return parseDshUpstreamHead(await runText("git", ["-c", "credential.helper=", "ls-remote",
    "--symref", `https://github.com/${upstream}.git`, "HEAD"], {
      timeoutMs: 30_000, maxBuffer: 16_384, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }));
}

async function readCurrentMirror(reader: Reader) {
  const ref = await reader.get(`repos/${target}/git/ref/heads/engine/dsh`);
  const head = isJsonRecord(ref) && isJsonRecord(ref.object) ? getJsonString(ref.object, "sha") : "";
  if (!shaPattern.test(head)) throw new CliError("DSH mirror ref is invalid.", 65);
  const snapshot = await reader.get(`repos/${target}/commits/${head}`);
  if (!isJsonRecord(snapshot) || snapshot.sha !== head) throw new CliError("DSH mirror ref moved during verification.", 65);
  return parseMirrorSnapshot(snapshot);
}

function validateHead(candidate: HeadMirrorIdentity) {
  if (!isDshHeadRef(candidate.ref) || !shaPattern.test(candidate.sha)) {
    throw new CliError("DSH mirror HEAD identity is invalid.", 65);
  }
}

type MirrorRun = { id: number; run_attempt: number; status: string; conclusion: string | null;
  event: string; head_branch: string; display_title: string; run_number: number };
const statuses = new Set(["completed", "queued", "in_progress", "waiting", "requested", "pending"]);
function parseRun(entry: unknown): MirrorRun {
  if (!isJsonRecord(entry) || !Number.isSafeInteger(entry.id) || Number(entry.id) <= 0 ||
      !Number.isSafeInteger(entry.run_attempt) || Number(entry.run_attempt) <= 0 ||
      !Number.isSafeInteger(entry.run_number) || Number(entry.run_number) <= 0 ||
      typeof entry.status !== "string" || !statuses.has(entry.status) ||
      (entry.status === "completed" ? typeof entry.conclusion !== "string" : entry.conclusion !== null) ||
      typeof entry.event !== "string" || typeof entry.head_branch !== "string" ||
      typeof entry.display_title !== "string") {
    throw new CliError("DSH mirror run inventory is invalid.", 65);
  }
  return entry as MirrorRun;
}

/** The existing native workflow is the durable attempt record. No new scheduler or retry ledger. */
async function mirrorRuns(reader: Reader): Promise<MirrorRun[]> {
  const rows: MirrorRun[] = [];
  const ids = new Set<number>();
  let total = -1;
  for (let page = 1; page <= 20; page++) {
    const result = await reader.get(`repos/${target}/actions/workflows/${workflow}/runs?per_page=100&page=${page}`);
    if (!isJsonRecord(result) || !Array.isArray(result.workflow_runs) ||
        !Number.isSafeInteger(result.total_count) || Number(result.total_count) < 0 ||
        (total !== -1 && result.total_count !== total)) {
      throw new CliError("DSH mirror workflow run inventory is unavailable or changed.", 65);
    }
    total = Number(result.total_count);
    if (result.workflow_runs.length !== Math.min(100, total - rows.length)) {
      throw new CliError("DSH mirror workflow inventory is incomplete.", 65);
    }
    for (const entry of result.workflow_runs) {
      const run = parseRun(entry);
      if (ids.has(run.id)) throw new CliError("DSH mirror workflow inventory has duplicate runs.", 65);
      ids.add(run.id); rows.push(run);
    }
    if (rows.length === total) return rows;
  }
  throw new CliError("DSH mirror workflow inventory exceeds the verified bound.", 65);
}

const retryableCodes = new Set(["REMOTE_UNAVAILABLE", "UPSTREAM_FETCH_FAILED", "MIRROR_FETCH_FAILED",
  "MIRROR_PUSH_FAILED", "MIRROR_VERIFY_FAILED", "MIRROR_CONFLICT", "UPSTREAM_HEAD_MOVED"]);

export function retryableMirrorFailure(log: string): boolean {
  const codes = [...log.matchAll(/dsh-engine-mirror: (?:BLOCKED|FAIL|WAITING_APPROVAL) ([A-Z_]+):/gu)];
  return codes.length === 1 && retryableCodes.has(codes[0]![1]!);
}

async function priorFailureLog(run: MirrorRun, reader: Reader, actionsToken: string): Promise<string> {
  const response = await reader.get(`repos/${target}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  if (!isJsonRecord(response) || !Array.isArray(response.jobs) ||
      response.total_count !== response.jobs.length) throw new CliError("DSH mirror failure jobs unavailable.", 65);
  const matching = response.jobs.filter(job => isJsonRecord(job) &&
    job.run_id === run.id && job.status === "completed" && job.conclusion === "failure" &&
    job.name === "Synchronize pure engine/dsh mirror");
  if (matching.length !== 1 || !isJsonRecord(matching[0])) throw new CliError("DSH mirror failure requires review.", 65);
  const id = Number(matching[0].id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new CliError("DSH mirror failure job identity is invalid.", 65);
  return await runText("gh", ["api", `repos/${target}/actions/jobs/${id}/logs`], {
    env: { ...process.env, GH_TOKEN: actionsToken }, maxBuffer: 2 * 1024 * 1024, timeoutMs: 30_000,
  });
}

/** Independent HEAD reconciliation. The unchanged downstream writer proves source ancestry
 * and checks the exact upstream ref again before its expected-old-ref update. */
export async function reconcileDshMirror(
  candidate: HeadMirrorIdentity,
  reader: Reader,
  upstreamReader: Reader,
  actionsReader: Reader,
  dispatch: (candidate: HeadMirrorIdentity) => Promise<void>,
  failureLog: (run: MirrorRun) => Promise<string> = async () => "",
): Promise<"NO_CHANGE" | "PENDING" | "DISPATCHED"> {
  validateHead(candidate);
  const sourceTree = commitTree(await upstreamReader.get(`repos/${upstream}/commits/${candidate.sha}`), candidate.sha);
  const current = await readCurrentMirror(reader);
  const priorTree = current.sha === candidate.sha ? sourceTree :
    commitTree(await upstreamReader.get(`repos/${upstream}/commits/${current.sha}`), current.sha);
  if (priorTree !== current.tree) throw new CliError("DSH mirror tree does not match upstream.", 65);
  if ("ref" in current && current.ref === candidate.ref && current.sha === candidate.sha) return "NO_CHANGE";

  const runs = await mirrorRuns(actionsReader);
  if (runs.some(run => run.status !== "completed")) return "PENDING";
  const name = `DSH mirror ${candidate.ref} @ ${candidate.sha}`;
  const same = runs.filter(run => run.event === "workflow_dispatch" && run.head_branch === "main" && run.display_title === name)
    .sort((a, b) => b.run_number - a.run_number);
  if (same.some(run => run.conclusion === "success")) {
    throw new CliError("DSH mirror run reported success but expected source snapshot is absent; review required.", 65);
  }
  if (same.reduce((total, run) => total + run.run_attempt, 0) >= maxAttempts) {
    throw new CliError("DSH mirror retry budget exhausted for the exact upstream HEAD; review required.", 65);
  }
  if (same.length) {
    const last = same[0]!;
    if (last.conclusion !== "timed_out" && last.conclusion !== "cancelled" &&
        !(last.conclusion === "failure" && retryableMirrorFailure(await failureLog(last)))) {
      throw new CliError("DSH mirror prior failure is not a verified retryable failure; review required.", 65);
    }
  }
  await dispatch(candidate);
  return "DISPATCHED";
}

export async function waitForDshMirror(
  candidate: HeadMirrorIdentity,
  reader: Reader,
  upstreamReader: Reader,
  pause: () => Promise<unknown> = () => sleep(15_000),
  maxObservations = 9
): Promise<"SYNCED" | "PENDING"> {
  validateHead(candidate);
  if (!Number.isInteger(maxObservations) || maxObservations < 1 || maxObservations > 9) {
    throw new CliError("DSH mirror observation bound is invalid.", 65);
  }
  const tree = commitTree(await upstreamReader.get(`repos/${upstream}/commits/${candidate.sha}`), candidate.sha);
  for (let index = 0; index < maxObservations; index++) {
    const current = await readCurrentMirror(reader);
    if ("ref" in current && current.ref === candidate.ref && current.sha === candidate.sha) {
      if (current.tree !== tree) throw new CliError("DSH mirror tree does not match upstream.", 65);
      return "SYNCED";
    }
    if (index + 1 < maxObservations) await pause();
  }
  return "PENDING";
}

async function main(): Promise<void> {
  const policy = readDshValidationPolicy();
  if (policy.target_repository !== target || !isDefaultBranch(target, policy.target_branch) ||
      policy.upstream_repository !== upstream || policy.release_tag_prefix !== "dsh-v") {
    throw new CliError("DSH mirror dispatch scope is invalid.", 65);
  }
  const readToken = process.env.AW_DSH_TARGET_READ_TOKEN ?? "";
  const actionsToken = process.env.AW_DSH_TARGET_ACTIONS_TOKEN ?? "";
  if (!readToken || !actionsToken) throw new CliError("DSH mirror dispatch requires existing scoped tokens.", 77);
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const reader = new GithubReader(api, readToken);
  const actionsReader = new GithubReader(api, actionsToken);
  const upstreamReader = upstreamGitCommitReader();
  const candidate = await readDshUpstreamHead();
  const result = await reconcileDshMirror(candidate, reader, upstreamReader, actionsReader, async (identity) => {
    await runText("gh", ["api", `repos/${target}/actions/workflows/${workflow}/dispatches`, "--method", "POST", "--input", "-"], {
      env: { ...process.env, GH_TOKEN: actionsToken },
      input: JSON.stringify({ ref: policy.target_branch, inputs: { candidate_ref: identity.ref, candidate_sha: identity.sha } }),
      maxBuffer: 64 * 1024, timeoutMs: 30_000
    });
  }, run => priorFailureLog(run, actionsReader, actionsToken));
  console.log(`DSH mirror reconciliation: ${result} ${candidate.ref} ${candidate.sha}`);
  if (result !== "NO_CHANGE") {
    const observed = await waitForDshMirror(candidate, reader, upstreamReader);
    console.log(`DSH mirror observation: ${observed} ${candidate.ref} ${candidate.sha}`);
  }
}

if (isMain(import.meta.url)) void main().catch(handleError);
