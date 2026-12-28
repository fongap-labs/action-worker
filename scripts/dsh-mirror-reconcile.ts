import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDefaultBranch } from "./branch-publication-policy.ts";
import { sleep } from "./lib/promise-delay-runtime.ts";
import { GithubReader, isJsonRecord, getJsonString } from "./github-api.ts";
import { compareDshVersions } from "./dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "./dsh-upstream-validation.ts";
import { CliError, handleError, isMain, runText } from "./runtime-command.ts";

const target = "fongap-labs/delta";
const upstream = "deepseek-ai/deepseek-harness";
const workflow = "dsh-engine-mirror.yml";
const shaPattern = /^[0-9a-f]{40}$/u;
export type MirrorIdentity = { tag: string; version: string; sha: string };
type Reader = Pick<GithubReader, "get">;

function commitTree(value: unknown, sha: string): string {
  if (!isJsonRecord(value) || value.sha !== sha || !isJsonRecord(value.commit)) {
    throw new CliError("DSH source commit identity is unavailable.", 65);
  }
  const tree = isJsonRecord(value.commit.tree) ? getJsonString(value.commit.tree, "sha") : "";
  if (!shaPattern.test(tree)) throw new CliError("DSH commit tree is invalid.", 65);
  return tree;
}

export function parseMirrorSnapshot(value: unknown): MirrorIdentity & { tree: string } {
  if (!isJsonRecord(value) || !Array.isArray(value.parents) || value.parents.length !== 0 ||
      !isJsonRecord(value.commit)) throw new CliError("DSH mirror is not a parentless snapshot.", 65);
  const head = getJsonString(value, "sha");
  const tree = commitTree(value, head);
  const message = getJsonString(value.commit, "message").trim().split(/\r?\n/u);
  const expected = ["Delta DSH engine snapshot", "", "Snapshot-Format: delta-dsh-engine-v1", `Upstream-Repository: ${upstream}`];
  if (message.length !== 8 || expected.some((item, index) => item !== message[index])) {
    throw new CliError("DSH mirror source mapping is invalid.", 65);
  }
  const version = message[5]!.startsWith("Upstream-Version: ") ? message[5]!.slice(18) : "";
  const tag = message[4]!.startsWith("Upstream-Tag: ") ? message[4]!.slice(14) : "";
  const sha = message[6]!.startsWith("Upstream-Commit: ") ? message[6]!.slice(17) : "";
  if (tag !== `dsh-v${version}` || !shaPattern.test(sha) || message[7] !== `Upstream-Tree: ${tree}`) {
    throw new CliError("DSH mirror source mapping differs from its actual tree.", 65);
  }
  compareDshVersions(version, version);
  return { tag, version, sha, tree };
}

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
): Promise<"NO_CHANGE" | "PENDING" | "DISPATCHED"> {
  if (!shaPattern.test(candidate.sha) || candidate.tag !== `dsh-v${candidate.version}`) {
    throw new CliError("DSH mirror candidate identity is invalid.", 65);
  }
  compareDshVersions(candidate.version, candidate.version);
  const sourceTree = commitTree(await upstreamReader.get(`repos/${upstream}/commits/${candidate.sha}`), candidate.sha);
  const current = await readCurrentMirror(reader);
  const priorTree = current.sha === candidate.sha ? sourceTree :
    commitTree(await upstreamReader.get(`repos/${upstream}/commits/${current.sha}`), current.sha);
  if (priorTree !== current.tree) throw new CliError("DSH mirror tree does not match upstream.", 65);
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

/** Public Git transport for immutable commit/tree proofs. Discovery already
 * observes official tags through Git. Fetch commit metadata only, never check
 * out or execute upstream code, and avoid shared anonymous REST rate limits. */
export function upstreamGitCommitReader(): Reader {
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
              `https://github.com/${upstream}.git`, sha], { timeoutMs: 60_000, maxBuffer: 64 * 1024 });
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
  if (result !== "NO_CHANGE") {
    const observed = await waitForDshMirror(candidate, reader, upstreamReader);
    console.log(`DSH mirror observation: ${observed} ${candidate.tag} ${candidate.sha}`);
  }
}

if (isMain(import.meta.url)) void main().catch(handleError);
