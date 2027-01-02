import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isJsonRecord } from "./github-api.ts";
import { assertDshCandidateScope, assertDshRuntimeInputData, readReviewedDshPatchSet } from "./dsh-candidate-scope.ts";
import { resolveDshNpmArtifact } from "./dsh-npm-artifact.ts";
import { isDshProductRelease, isPublishedDshRelease } from "./dsh-upstream-discovery.ts";
import { createGithubContentsTransport, deriveStateLedgerKeyFromStatusKeyring,
  StateLedgerStore, STATE_LEDGER_BRANCH, type StateLedgerDocument, type DshPromotionReceipt } from "./state-ledger.ts";
import { CliError, handleError, isMain, runCommand, runText } from "./runtime-command.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const sha = /^[0-9a-f]{40}$/u;
const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
export function promotionPolicyDigest(): string {
  return digest(JSON.stringify([
    readFileSync(join(root, "policies/dsh-upstream-validation.json"), "utf8"),
    readFileSync(join(root, "contracts/dsh-upstream-validation-report.json"), "utf8"),
  ]));
}
type GateContext = { base: string; head: string; pr: number; baseLock: string; candidateLock: string; policyDigest: string; mode?: string };
export function matchingPromotionReceipt(document: StateLedgerDocument, context: GateContext): DshPromotionReceipt {
  const value: unknown = JSON.parse(context.candidateLock);
  const prior: unknown = JSON.parse(context.baseLock);
  if (!isJsonRecord(value) || !isJsonRecord(value.engine) || !isJsonRecord(value.source) ||
      !isJsonRecord(prior) || !isJsonRecord(prior.engine) || !isJsonRecord(prior.source) ||
      value.engine.repository !== "https://github.com/deepseek-ai/deepseek-harness" ||
      value.source.mode !== "fixed-commit" || typeof value.source.tarball_integrity !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(value.source.tarball_integrity) ||
      value.source.tarball_integrity === prior.source.tarball_integrity) {
    throw new CliError("DSH upgrade must pin a new version and verified artifact digest.", 65);
  }
  const newRelease =
    value.engine.version !== prior.engine.version && value.engine.commit !== prior.engine.commit;
  if (!newRelease) {
    throw new CliError("DSH upgrade must pin a new version and verified artifact digest.", 65);
  }
  const engine = value.engine;
  if (typeof engine.version !== "string" || !isDshProductRelease(engine.version) ||
      engine.ref !== `dsh-v${engine.version}`) {
    throw new CliError("DSH product upgrades require stable or RC releases.", 65);
  }
  const matches = Object.values(document.dsh_upstream.candidates).filter(item =>
    item.target_repository === "fongap-labs/delta" && item.target_branch === "main" &&
    item.upstream_repository === "deepseek-ai/deepseek-harness" &&
    (item.status === "VALIDATED" || (context.pr === 0 && item.status === "MERGED")) && item.reason === null &&
    (context.pr === 0 || item.pr_number === context.pr) &&
    item.tag === engine.ref && item.version === engine.version && item.commit_sha === engine.commit &&
    item.promotion_receipt?.base_sha === context.base &&
    ((context.mode === 'queue' || context.mode === 'branch') || item.promotion_receipt?.head_sha === context.head) &&
    item.promotion_receipt?.base_lock_digest === digest(context.baseLock) &&
    item.promotion_receipt?.candidate_lock_digest === digest(context.candidateLock) &&
    item.promotion_receipt?.policy_digest === context.policyDigest
  );
  if (matches.length !== 1) throw new CliError("DSH upgrade lacks current complete L1-L3 promotion evidence.", 65);
  const candidate = matches[0]!;
  const observed = Object.values(document.dsh_upstream.observed_tags).find(item =>
    item.target_repository === candidate.target_repository && item.target_branch === candidate.target_branch &&
    item.upstream_repository === candidate.upstream_repository && item.tag === candidate.tag
  );
  if (!observed || observed.moved_at !== null || observed.original_commit_sha !== candidate.commit_sha ||
      observed.current_commit_sha !== candidate.commit_sha) {
    throw new CliError("DSH immutable tag observation is missing or moved.", 65);
  }
  return candidate.promotion_receipt!;
}

export type DshArtifactCorrection = { version: string; commit: string; digest: string };

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isJsonRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function lockIdentityWithoutDigest(lock: Record<string, unknown>): string {
  const source = isJsonRecord(lock.source) ? lock.source : {};
  const { tarball_integrity: _digest, ...rest } = source;
  return stableJson({ ...lock, source: rest });
}

export function parseDshArtifactCorrection(baseLock: string, candidateLock: string): DshArtifactCorrection | null {
  let prior: unknown;
  let value: unknown;
  try {
    prior = JSON.parse(baseLock);
    value = JSON.parse(candidateLock);
  } catch {
    throw new CliError("DSH engine lock is invalid JSON.", 65);
  }
  if (!isJsonRecord(prior) || !isJsonRecord(value) || !isJsonRecord(prior.engine) || !isJsonRecord(value.engine) ||
      !isJsonRecord(prior.source) || !isJsonRecord(value.source)) {
    return null;
  }
  const priorDigest = prior.source.tarball_integrity;
  const nextDigest = value.source.tarball_integrity;
  const version = value.engine.version;
  const commit = value.engine.commit;
  if (value.engine.repository !== "https://github.com/deepseek-ai/deepseek-harness" ||
      value.source.mode !== "fixed-commit" ||
      typeof version !== "string" || typeof commit !== "string" || typeof value.engine.ref !== "string" ||
      value.engine.ref !== `dsh-v${version}` || !sha.test(commit) ||
      typeof priorDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(priorDigest) ||
      typeof nextDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(nextDigest) ||
      priorDigest === nextDigest ||
      lockIdentityWithoutDigest(prior) !== lockIdentityWithoutDigest(value)) {
    return null;
  }
  return { version, commit, digest: nextDigest };
}

export async function verifyDshArtifactCorrection(
  correction: DshArtifactCorrection,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const official = await resolveDshNpmArtifact(correction.version, fetchImpl);
  if (official !== correction.digest) {
    throw new CliError("DSH artifact correction does not match the official verified tarball digest.", 65);
  }
}

export async function assertCurrentDshTag(tag: string, shaValue: string): Promise<void> {
  if (!/^dsh-v[0-9A-Za-z.+-]+$/.test(tag) || !sha.test(shaValue)) throw new CliError("Invalid DSH tag identity.", 65);
  const raw = await runText("git", ["ls-remote", "--tags", "https://github.com/deepseek-ai/deepseek-harness.git",
    `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { timeoutMs: 30_000, maxBuffer: 16_384 });
  const direct = raw.split(/\r?\n/).find(line => line.endsWith(`\trefs/tags/${tag}`));
  const peeled = raw.split(/\r?\n/).find(line => line.endsWith(`\trefs/tags/${tag}^{}`));
  if (!direct || (peeled ?? direct).split("\t")[0] !== shaValue) throw new CliError("DSH official tag moved or is unavailable.", 65);
}

async function main(): Promise<void> {
  const [targetRoot = "", base = "", head = "", prRaw = "0", mode = "pr"] = process.argv.slice(2);
  if (!targetRoot || !sha.test(base) || !sha.test(head) || !/^(0|[1-9][0-9]*)$/.test(prRaw)) throw new CliError("DSH gate input invalid.", 65);
  const git = (args: string[]) => runText("git", args, { cwd: targetRoot, timeoutMs: 30_000, maxBuffer: 1024 * 1024 });
  if (!(await git(["diff", "--no-renames", "--name-only", base, head, "--", "engine/lock.json"]))) return;
  const changed = await git(["diff", "--no-renames", "--name-status", base, head, "--"]);
  const changes = changed.trim().split("\n").map(line => { const [status = "", path = ""] = line.split("\t"); return { status, path }; });
  const rawAt = async (ref: string) => (await runCommand("git", ["show", `${ref}:engine/lock.json`], { cwd: targetRoot, timeoutMs: 30_000, maxBuffer: 1024 * 1024 })).toString("utf8");
  const baseLock = await rawAt(base);
  const candidateLock = await rawAt(head);
  const correction = parseDshArtifactCorrection(baseLock, candidateLock);
  if (correction !== null) {
    if (changes.length !== 1 || changes[0]?.status !== "M" || changes[0]?.path !== "engine/lock.json") throw new CliError("DSH artifact correction must change only the lock.", 65);
  } else {
    const baseHasRuntimeInputs = (await git(["ls-tree", base, "--", "engine/runtime-inputs.json"])).trim().length > 0;
    const fileAt = async (ref: string, path: string) => {
        const entry = await git(["ls-tree", ref, "--", path]);
        if (!/^100644 blob [0-9a-f]{40}\t/u.test(entry)) throw new CliError("DSH candidate inputs must be regular data blobs.", 65);
        return (await runCommand("git", ["show", `${ref}:${path}`], { cwd: targetRoot, timeoutMs: 30_000, maxBuffer: 4 * 1024 * 1024 })).toString("utf8");
      };
    const trusted=baseHasRuntimeInputs?await readReviewedDshPatchSet(baseLock,candidateLock,async path=>{
      const entry=await git(["ls-tree",base,"--",path]);
      if(!entry.trim()) return null;
      return fileAt(base,path);
    }):null;
    assertDshCandidateScope(baseLock,candidateLock,changes,baseHasRuntimeInputs,trusted!==null);
    if (changes.length > 1) {
      const files = {...(trusted??{}),...Object.fromEntries(await Promise.all(changes.map(async change => [change.path, await fileAt(head, change.path)] as const)))};
      if(trusted) for(const [path,raw] of Object.entries(trusted)) if(await fileAt(head,path)!==raw) throw new CliError("Reviewed patch was changed.",65);
      await fileAt(base, "engine/lock.json");
      assertDshRuntimeInputData(baseLock, candidateLock,
        await fileAt(base, "engine/runtime-inputs.json"), files["engine/runtime-inputs.json"]!,
        await fileAt(base, "engine/upstream-decisions.json"), files["engine/upstream-decisions.json"]!, files);
    }
  }
  const token = process.env.AW_STATE_READ_TOKEN ?? "";
  const keyring = process.env.AW_STATUS_KEYRING ?? "";
  const namespace = process.env.AW_STATE_NAMESPACE ?? "";
  if (!token || !keyring || namespace !== "fongap-labs/action-worker") throw new CliError("DSH promotion receipt ledger is unavailable.", 77);
  const store = new StateLedgerStore({ key: deriveStateLedgerKeyFromStatusKeyring(keyring), namespace,
    transport: createGithubContentsTransport({ repository: namespace, branch: STATE_LEDGER_BRANCH, readToken: token, writeToken: token, apiUrl: process.env.GITHUB_API_URL }) });
  const state = await store.read("dsh-upstream");
  if (!state) throw new CliError("DSH promotion receipt ledger does not exist.", 65);
  let receipt: DshPromotionReceipt | null = null;
  if (correction !== null) {
    await verifyDshArtifactCorrection(correction);
  } else {
    receipt = matchingPromotionReceipt(state.document, { base, head, pr: Number(prRaw), baseLock, candidateLock, policyDigest: promotionPolicyDigest(), mode });
  }
  const liveTree = await git(["rev-parse", `${head}^{tree}`]);
  if (!["pr", "queue", "branch"].includes(mode)) throw new CliError("DSH gate mode is invalid.", 65);
  if (receipt !== null &&
      ((mode === "pr" && head !== receipt.head_sha) || receipt.head_tree !== liveTree)) {
    throw new CliError("DSH queue tree differs from the validated candidate.", 65);
  }
  const lock = JSON.parse(candidateLock);
  await assertCurrentDshTag(lock.engine.ref, lock.engine.commit);
  if (correction === null && !await isPublishedDshRelease(lock.engine.ref, lock.engine.version)) {
    throw new CliError("DSH official release is unpublished, withdrawn, or channel-mismatched.", 65);
  }
  console.log(correction !== null
    ? "DSH official npm artifact correction, current lock and tag verified."
    : "DSH immutable L1-L3 promotion receipt, current lock, tag and tree verified.");
}

if (isMain(import.meta.url)) void main().catch(handleError);
