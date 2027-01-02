import { isDefaultBranch } from "./branch-publication-policy.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { GithubReader, isJsonRecord, getJsonString } from "./github-api.ts";
import { compareDshVersions, upstreamGitCommitReader } from "./dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "./dsh-upstream-validation.ts";
import { commitTree, parseMirrorSnapshot, type MirrorIdentity } from "./dsh-mirror-identity.ts";
export { parseMirrorSnapshot, type MirrorIdentity } from "./dsh-mirror-identity.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const target = "fongap-labs/delta";
const upstream = "deepseek-ai/deepseek-harness";
const workflow = "dsh-engine-mirror.yml";
const shaPattern = /^[0-9a-f]{40}$/u;
type Reader = Pick<GithubReader, "get">;

async function readCurrentMirror(reader: Reader) {
  const ref = await reader.get(`repos/${target}/git/ref/heads/engine/dsh`);
  const head = isJsonRecord(ref) && isJsonRecord(ref.object) ? getJsonString(ref.object, "sha") : "";
  if (!shaPattern.test(head)) throw new CliError("DSH mirror ref is invalid.", 65);
  const snapshot = await reader.get(`repos/${target}/commits/${head}`);
  if (!isJsonRecord(snapshot) || snapshot.sha !== head) throw new CliError("DSH mirror ref moved during verification.", 65);
  return parseMirrorSnapshot(snapshot);
}

/** Reconcile the target branch with the latest freshly observed official tag. */
export async function reconcileDshMirror(
  candidate: MirrorIdentity,
  reader: Reader,
  upstreamReader: Reader,
  actionsReader: Reader,
  dispatch: (candidate: MirrorIdentity) => Promise<void>
): Promise<"NO_CHANGE" | "PENDING" | "DISPATCHED" | "HEAD_MANAGED"> {
  if (!shaPattern.test(candidate.sha) || candidate.tag !== `dsh-v${candidate.version}`) {
    throw new CliError("DSH mirror candidate identity is invalid.", 65);
  }
  compareDshVersions(candidate.version, candidate.version);
  const sourceTree = commitTree(await upstreamReader.get(`repos/${upstream}/commits/${candidate.sha}`), candidate.sha);
  const current = await readCurrentMirror(reader);
  const priorTree = current.sha === candidate.sha ? sourceTree :
    commitTree(await upstreamReader.get(`repos/${upstream}/commits/${current.sha}`), current.sha);
  if (priorTree !== current.tree) throw new CliError("DSH mirror tree does not match upstream.", 65);
  if ("ref" in current) {
    // A stale legacy dispatch must never replace a verified new-format HEAD snapshot.
    return "HEAD_MANAGED";
  }
  const order = compareDshVersions(current.version, candidate.version);
  if (order > 0 || (order === 0 && current.sha !== candidate.sha)) {
    throw new CliError("DSH mirror candidate would regress or replace an immutable version.", 65);
  }
  if (order === 0) return "NO_CHANGE";
  const runs = await actionsReader.get(`repos/${target}/actions/workflows/${workflow}/runs?per_page=20`);
  if (!isJsonRecord(runs) || !Array.isArray(runs.workflow_runs) ||
      runs.workflow_runs.some((entry) => !isJsonRecord(entry) || typeof entry.status !== "string")) {
    throw new CliError("DSH mirror workflow run inventory is unavailable.", 65);
  }
  if (runs.workflow_runs.some((entry) => isJsonRecord(entry) && entry.status !== "completed")) {
    return "PENDING";
  }
  await dispatch(candidate);
  return "DISPATCHED";
}

/** A dispatch is asynchronous. Observe (never write or dispatch again) until
 * the verified official snapshot is actually visible, before the existing
 * README step reads it. Slow or failed syncs keep the previous state and are
 * picked up by the regular recovery cadence. */
export async function waitForDshMirror(
  candidate: MirrorIdentity,
  reader: Reader,
  upstreamReader: Reader,
  pause: () => Promise<unknown> = () => sleep(15_000),
  maxObservations = 9
): Promise<"SYNCED" | "PENDING"> {
  if (!shaPattern.test(candidate.sha) || candidate.tag !== `dsh-v${candidate.version}` ||
      !Number.isInteger(maxObservations) || maxObservations < 1 || maxObservations > 9) {
    throw new CliError("DSH mirror observation identity or bound is invalid.", 65);
  }
  compareDshVersions(candidate.version, candidate.version);
  const tree = commitTree(await upstreamReader.get(`repos/${upstream}/commits/${candidate.sha}`), candidate.sha);
  for (let index = 0; index < maxObservations; index++) {
    const current = await readCurrentMirror(reader);
    if ("ref" in current) return "PENDING";
    const order = compareDshVersions(current.version, candidate.version);
    if (order > 0 || (order === 0 && current.sha !== candidate.sha)) {
      throw new CliError("DSH mirror observation differs from the immutable candidate.", 65);
    }
    if (order === 0) {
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
  const candidate = { tag: process.env.DSH_MIRROR_TAG ?? "", version: process.env.DSH_MIRROR_VERSION ?? "", sha: process.env.DSH_MIRROR_SHA ?? "" };
  if (!candidate.tag || !candidate.version || !candidate.sha) {
    throw new CliError("DSH mirror has no verified fresh release identity.", 65);
  }
  const readToken = process.env.AW_DSH_TARGET_READ_TOKEN ?? "";
  const actionsToken = process.env.AW_DSH_TARGET_ACTIONS_TOKEN ?? "";
  if (!readToken || !actionsToken) throw new CliError("DSH mirror dispatch requires existing scoped tokens.", 77);
  const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const reader = new GithubReader(api, readToken);
  const upstreamReader = upstreamGitCommitReader();
  const result = await reconcileDshMirror(candidate, reader, upstreamReader, new GithubReader(api, actionsToken), async (identity) => {
    await runText("gh", ["api", `repos/${target}/actions/workflows/${workflow}/dispatches`, "--method", "POST", "--input", "-"], {
      env: { ...process.env, GH_TOKEN: actionsToken },
      input: JSON.stringify({ ref: policy.target_branch, inputs: { candidate_tag: identity.tag, candidate_version: identity.version, candidate_sha: identity.sha } }),
      maxBuffer: 64 * 1024, timeoutMs: 30_000
    });
  });
  console.log(`DSH mirror reconciliation: ${result} ${candidate.tag} ${candidate.sha}`);
  if (result === "DISPATCHED" || result === "PENDING") {
    const observed = await waitForDshMirror(candidate, reader, upstreamReader);
    console.log(`DSH mirror observation: ${observed} ${candidate.tag} ${candidate.sha}`);
  }
}

if (isMain(import.meta.url)) void main().catch(handleError);
