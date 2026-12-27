import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isJsonRecord } from "./github-api.ts";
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
  const artifactCorrection =
    value.engine.repository === prior.engine.repository &&
    value.engine.ref === prior.engine.ref &&
    value.engine.version === prior.engine.version &&
    value.engine.commit === prior.engine.commit &&
    value.source.mode === prior.source.mode;
  if (!newRelease && !artifactCorrection) {
    throw new CliError("DSH upgrade must pin a new version and verified artifact digest.", 65);
  }
  const engine = value.engine;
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
  const changed = await git(["diff", "--no-renames", "--name-only", base, head, "--"]);
  if (changed.trim() !== "engine/lock.json") throw new CliError("DSH upgrade PR must change only the authoritative lock.", 65);
  const rawAt = async (ref: string) => (await runCommand("git", ["show", `${ref}:engine/lock.json`], { cwd: targetRoot, timeoutMs: 30_000, maxBuffer: 1024 * 1024 })).toString("utf8");
  const baseLock = await rawAt(base);
  const candidateLock = await rawAt(head);
  const token = process.env.AW_STATE_READ_TOKEN ?? "";
  const keyring = process.env.AW_STATUS_KEYRING ?? "";
  const namespace = process.env.AW_STATE_NAMESPACE ?? "";
  if (!token || !keyring || namespace !== "fongap-labs/action-worker") throw new CliError("DSH promotion receipt ledger is unavailable.", 77);
  const store = new StateLedgerStore({ key: deriveStateLedgerKeyFromStatusKeyring(keyring), namespace,
    transport: createGithubContentsTransport({ repository: namespace, branch: STATE_LEDGER_BRANCH, readToken: token, writeToken: token, apiUrl: process.env.GITHUB_API_URL }) });
  const state = await store.read("dsh-upstream");
  if (!state) throw new CliError("DSH promotion receipt ledger does not exist.", 65);
  const receipt = matchingPromotionReceipt(state.document, { base, head, pr: Number(prRaw), baseLock, candidateLock, policyDigest: promotionPolicyDigest(), mode });
  const liveTree = await git(["rev-parse", `${head}^{tree}`]);
  const receiptTree = receipt.head_tree;
  if (!["pr", "queue", "branch"].includes(mode) || (mode === "pr" && head !== receipt.head_sha) || (head !== receipt.head_sha && receiptTree !== liveTree)) throw new CliError("DSH queue tree differs from the validated candidate.", 65);
  const lock = JSON.parse(candidateLock);
  await assertCurrentDshTag(lock.engine.ref, lock.engine.commit);
  console.log("DSH immutable L1-L3 promotion receipt, current lock, tag and tree verified.");
}

if (isMain(import.meta.url)) void main().catch(handleError);
