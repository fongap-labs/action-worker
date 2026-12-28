import { defaultControlRepository } from "./ci-evidence.ts";
import { isGovernedBranch } from "./branch-publication-policy.ts";
import { getJsonString, GithubReader, isJsonRecord } from "./github-api.ts";
import { readManagedNativeMerge, type NativeMergeScope, type NativeMergeSnapshot } from "./managed-pr-squash.ts";
import { readRepositoryPolicyContext, repositoriesForCapability } from "./repository-policy.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

type Reader = { get(path: string): Promise<unknown> };
type Run = { id: number; attempt: number; status: string; head_sha: string; path: string };
type Native = { scope: NativeMergeScope; snapshot: NativeMergeSnapshot };
const active = ["queued", "in_progress", "pending", "waiting", "requested"] as const;
const sha = /^[a-f0-9]{40}$/;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const maxPages = 10;

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Read only. A zero observation cannot prove a drained organization: external effects,
 * unobserved private work and the next concurrent event remain outside this inventory. */
export async function observeOperationInventory(
  policy: unknown,
  reader: Reader,
  readNative: (scope: NativeMergeScope) => Promise<NativeMergeSnapshot>,
  now = () => new Date().toISOString(),
): Promise<{
  observed_at: string;
  outcome: "OBSERVED_EMPTY" | "ACTIVE" | "BLOCKED";
  active_runs: Run[];
  accepted_native: Native[];
  unresolved: string[];
  skipped_private: number;
  skipped_archived: number;
}> {
  const observed_at = now();
  const active_runs: Run[] = [];
  const accepted_native: Native[] = [];
  const unresolved: string[] = [];
  const runIds = new Set<number>();
  let skipped_private = 0;
  let skipped_archived = 0;
  for (const status of active) {
    try {
      let count: number | undefined;
      let seen = 0;
      let complete = false;
      for (let i = 1; i <= maxPages; i++) {
        const data = await reader.get(`repos/${defaultControlRepository}/actions/runs?status=${status}&per_page=100&page=${i}`);
        if (!isJsonRecord(data) || !Array.isArray(data.workflow_runs) ||
          typeof data.total_count !== "number" || !Number.isSafeInteger(data.total_count) ||
          data.total_count < 0 || data.workflow_runs.length > 100) throw new Error("Invalid run page");
        if (count === undefined) count = data.total_count;
        if (count !== data.total_count) throw new Error("Run list changed");
        for (const item of data.workflow_runs) {
          if (!isJsonRecord(item) || !positive(item.id) || !positive(item.run_attempt) ||
            item.status !== status || runIds.has(item.id) ||
            !sha.test(getJsonString(item, "head_sha")) || !getJsonString(item, "path")) {
            throw new Error("Run identity changed or malformed");
          }
          runIds.add(item.id);
          active_runs.push({ id: item.id, attempt: item.run_attempt, status,
            head_sha: getJsonString(item, "head_sha"), path: getJsonString(item, "path") });
        }
        seen += data.workflow_runs.length;
        if (seen === count) { complete = true; break; }
        if (seen > count || data.workflow_runs.length < 100) break;
      }
      if (!complete) throw new Error("Run list incomplete");
    } catch { unresolved.push(`central:active-runs:${status}`); }
  }
  for (const repository of repositoriesForCapability(policy, "pr")) {
    // Never inspect private PRs, workflows, or job data; visibility must be authoritative.
    try {
      if (!repoPattern.test(repository)) throw new Error("Invalid repository");
      const metadata = await reader.get(`repos/${repository}`);
      if (!isJsonRecord(metadata) || metadata.full_name !== repository ||
        typeof metadata.private !== "boolean" || typeof metadata.archived !== "boolean") {
        throw new Error("Repository visibility unknown");
      }
      if (metadata.private) { skipped_private++; continue; }
      if (metadata.archived) { skipped_archived++; continue; }
      const seen = new Set<number>();
      let complete = false;
      for (let i = 1; i <= maxPages; i++) {
        const page = await reader.get(`repos/${repository}/pulls?state=open&per_page=100&page=${i}`);
        if (!Array.isArray(page) || page.length > 100) throw new Error("Invalid PR page");
        for (const item of page) {
          if (!isJsonRecord(item) || !positive(item.number) || item.state !== "open" ||
            seen.has(item.number) || !isJsonRecord(item.head) || !isJsonRecord(item.base) ||
            !isJsonRecord(item.base.repo) || item.base.repo.full_name !== repository ||
            !sha.test(getJsonString(item.head, "sha")) || !sha.test(getJsonString(item.base, "sha")) ||
            !getJsonString(item, "node_id") || !getJsonString(item.base, "ref")) throw new Error("Invalid PR identity");
          seen.add(item.number);
          const targetBranch = getJsonString(item.base, "ref");
          if (!isGovernedBranch(repository, targetBranch)) {
            unresolved.push(`public-pr-unregistered:${repository}#${item.number}`);
            continue;
          }
          const scope = Object.freeze({ repository, prNumber: item.number,
            nodeId: getJsonString(item, "node_id"), headSha: getJsonString(item.head, "sha"),
            baseSha: getJsonString(item.base, "sha"), targetBranch });
          try {
            const snapshot = await readNative(scope);
            if (snapshot.queueEntryId !== null || snapshot.autoMergeEnabledAt !== null || snapshot.stackAutoMerge) {
              accepted_native.push({ scope, snapshot });
            }
          } catch { unresolved.push(`public-pr-native:${repository}#${item.number}`); }
        }
        if (page.length < 100) { complete = true; break; }
      }
      if (!complete) throw new Error("PR list incomplete");
    } catch { unresolved.push("managed-repository-inventory-incomplete"); }
  }
  return { observed_at, active_runs, accepted_native, unresolved, skipped_private, skipped_archived,
    outcome: unresolved.length ? "BLOCKED" : active_runs.length || accepted_native.length ? "ACTIVE" : "OBSERVED_EMPTY" };
}

async function main(): Promise<void> {
  // Caller provides an already-authorized read credential. There is no mutating
  // transport or deployment, permission or secret configuration in this command.
  const token = process.env.GH_TOKEN ?? "";
  if (!token) throw new CliError("Existing scoped inventory read credential required.", 77);
  delete process.env.GH_TOKEN;
  const policy = readRepositoryPolicyContext().grants;
  const reader = new GithubReader("https://api.github.com", token);
  const snapshot = await observeOperationInventory(policy, reader,
    scope => readManagedNativeMerge(scope, token));
  console.log(JSON.stringify(snapshot, null, 2));
  if (snapshot.outcome !== "OBSERVED_EMPTY") process.exitCode = 75;
}
if (isMain(import.meta.url)) main().catch(handleError);
