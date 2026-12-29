import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireToken } from "./control-token.ts";
import {
  GithubReader,
  getJsonArray,
  getJsonString,
  githubEnvironment,
  isJsonRecord,
} from "./github-api.ts";
import { readRepositoryPolicyText, repositoriesForCapability } from "./repository-policy.ts";
import { isReservedMergeSourceRef } from "./resolve-pr-facts.ts";
import { findDefaultBranch } from "./branch-publication-policy.ts";
import { CliError, handleError, isMain, parseJson, runText } from "./runtime-command.ts";

type Decision = {
  repository: string;
  branch: string;
  result: "deleted" | "kept";
  reason: string;
};

type BranchPruneManifest =
  | { schema_version: "1"; superseded_branches: string[] }
  | { schema_version: "2"; superseded_branches: Array<{ branch: string; head_sha: string }> };

const branchPattern = /^[A-Za-z0-9._/-]+$/;

export function parseBranchPruneManifest(raw: string, defaultBranch: string): BranchPruneManifest {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new CliError("Branch prune manifest must be valid JSON.", 65);
  }
  if (!isJsonRecord(value) ||
      !["1","2"].includes(String(value.schema_version)) ||
      !Array.isArray(value.superseded_branches) ||
      Object.keys(value).sort().join(",") !== "schema_version,superseded_branches") {
    throw new CliError("Branch prune manifest is invalid.", 65);
  }
  const validBranch = (branch: unknown): branch is string =>
    typeof branch === "string" && branchPattern.test(branch) && !isProtectedBranch(branch, defaultBranch);
  const branches = value.superseded_branches;
  if (branches.length === 0) throw new CliError("Branch prune manifest contains no superseded branches.",65);
  if (value.schema_version === "1" && branches.every(validBranch) && new Set(branches).size===branches.length) {
    return { schema_version:"1", superseded_branches:branches };
  }
  if (value.schema_version === "2") {
    const exact: Array<{branch:string;head_sha:string}>=[];
    const seen=new Set<string>();
    for (const entry of branches) {
      if (!isJsonRecord(entry) || Object.keys(entry).sort().join(",")!=="branch,head_sha" ||
          !validBranch(entry.branch) || typeof entry.head_sha!=="string" || !/^[0-9a-f]{40}$/.test(entry.head_sha) ||
          seen.has(entry.branch)) throw new CliError("Branch prune manifest contains invalid exact head approvals.",65);
      seen.add(entry.branch);
      exact.push({branch:entry.branch,head_sha:entry.head_sha});
    }
    return {schema_version:"2",superseded_branches:exact};
  }
  throw new CliError("Branch prune manifest contains invalid superseded branches.",65);
}

/** A v2 approval covers the reviewed branch head only, never later work. */
export function explicitlySupersededHead(manifest: BranchPruneManifest | null, branch: string, head: string): "approved" | "changed" | "absent" {
  if (!manifest) return "absent";
  if (manifest.schema_version==="1") return manifest.superseded_branches.includes(branch)?"approved":"absent";
  const entry=manifest.superseded_branches.find(item=>item.branch===branch);
  return !entry?"absent":entry.head_sha===head?"approved":"changed";
}

export function isProtectedBranch(branch: string, defaultBranch: string): boolean {
  return (
    isReservedMergeSourceRef(branch) || branch === defaultBranch || branch === "aw-state" || branch.startsWith("engine/") || branch.startsWith("legacy/")
  );
}

async function openPullRefs(reader: GithubReader, repository: string): Promise<Set<string>> {
  const refs = new Set<string>();
  for (let page = 1; ; page += 1) {
    const pulls = getJsonArray(
      await reader.get(`repos/${repository}/pulls?state=open&per_page=100&page=${page}`)
    );
    for (const item of pulls) {
      if (!isJsonRecord(item)) continue;
      for (const end of [item.head, item.base]) {
        if (!isJsonRecord(end)) continue;
        const ref = getJsonString(end, "ref");
        if (ref) refs.add(ref);
      }
    }
    if (pulls.length < 100) return refs;
  }
}

export function mergedManagedReceipt(
  value: unknown,
  repository: string,
  branch: string,
  headSha: string
): string | undefined {
  for (const item of getJsonArray(value)) {
    if (!isJsonRecord(item) || !isJsonRecord(item.head) || !isJsonRecord(item.base)) continue;
    const { head, base } = item;
    if (
      !isJsonRecord(head.repo) ||
      !isJsonRecord(base.repo) ||
      getJsonString(head.repo, "full_name") !== repository ||
      getJsonString(base.repo, "full_name") !== repository ||
      getJsonString(head, "ref") !== branch ||
      getJsonString(head, "sha") !== headSha ||
      getJsonString(base, "ref") !== (findDefaultBranch(repository) ?? "") ||
      !getJsonString(item, "merged_at")
    ) {
      continue;
    }
    const mergeSha = getJsonString(item, "merge_commit_sha");
    if (/^[a-f0-9]{40}$/.test(mergeSha)) return mergeSha;
  }
}

async function hasMergedManagedReceipt(
  reader: GithubReader,
  repository: string,
  mirrorPath: string,
  branch: string,
  headSha: string
): Promise<boolean> {
  const owner = repository.split("/")[0];
  const head = encodeURIComponent(`${owner}:${branch}`);
  const managedBranch = findDefaultBranch(repository) ?? "";
  const pulls = await reader.get(
    `repos/${repository}/pulls?state=closed&base=${encodeURIComponent(managedBranch)}&head=${head}&per_page=100`
  );
  const mergeSha = mergedManagedReceipt(pulls, repository, branch, headSha);
  if (!mergeSha) return false;
  try {
    await runText("git", [
      "-C",
      mirrorPath,
      "merge-base",
      "--is-ancestor",
      mergeSha,
      `refs/heads/${managedBranch}`,
    ]);
    return true;
  } catch {
    return false;
  }
}

async function deleteBranchWithLease(
  mirrorPath: string,
  branch: string,
  headSha: string,
  token: string
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  await runText(
    "git",
    [
      "-C",
      mirrorPath,
      "-c",
      "remote.origin.mirror=false",
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "push",
      `--force-with-lease=${ref}:${headSha}`,
      "origin",
      `:${ref}`,
    ],
    { env: { ...githubEnvironment(token), GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 30_000 }
  );
}

async function mergedTreeIsDefault(
  mirrorPath: string,
  defaultBranch: string,
  branch: string
): Promise<boolean> {
  const defaultRef = `refs/heads/${defaultBranch}`;
  const branchRef = `refs/heads/${branch}`;
  const defaultTree = (
    await runText("git", ["-C", mirrorPath, "rev-parse", `${defaultRef}^{tree}`])
  ).trim();

  try {
    const merged =
      (
        await runText(
          "git",
          ["-C", mirrorPath, "merge-tree", "--write-tree", defaultRef, branchRef],
          { timeoutMs: 30_000, maxBuffer: 4 * 1024 * 1024 }
        )
      )
        .trim()
        .split(/\s+/)[0] ?? "";
    return merged === defaultTree;
  } catch {
    return false;
  }
}

async function sourceOwnedSupersededBranches(
  mirrorPath: string,
  defaultBranch: string
): Promise<BranchPruneManifest | null> {
  try {
    const raw = await runText(
      "git",
      ["-C", mirrorPath, "show", `refs/heads/${defaultBranch}:.github/branch-prune.json`],
      { timeoutMs: 10_000, maxBuffer: 1024 * 1024 }
    );
    return parseBranchPruneManifest(raw, defaultBranch);
  } catch (error) {
    if (
      error instanceof CliError &&
      /does not exist|exists on disk|Path .* does not exist/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
}

async function cloneMirror(repository: string, token: string, destination: string): Promise<void> {
  await runText("gh", ["repo", "clone", repository, destination, "--", "--mirror"], {
    env: githubEnvironment(token),
    timeoutMs: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function main(): Promise<void> {
  const token = requireToken("branch");
  const rawPolicy = readRepositoryPolicyText() ?? "";
  const dryRun = process.env.BRANCH_PRUNE_DRY_RUN === "true";
  if (!token || !rawPolicy) {
    throw new CliError("AW_BRANCH_API_TOKEN and AW_REPOSITORY_POLICY are required.", 77);
  }

  const policy = parseJson(rawPolicy, "AW_REPOSITORY_POLICY must be valid JSON.", 65);
  const repositories = repositoriesForCapability(policy, "pr");
  const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
  const root = await mkdtemp(join(tmpdir(), "branch-prune-"));
  const decisions: Decision[] = [];

  try {
    for (const repository of repositories) {
      const repositoryValue = await reader.get(`repos/${repository}`);
      const defaultBranch = getJsonString(repositoryValue, "default_branch");
      if (!defaultBranch) {
        throw new CliError(`Default branch is unavailable: ${repository}.`, 65);
      }

      const branches = getJsonArray(await reader.get(`repos/${repository}/branches?per_page=100`));
      const openRefs = await openPullRefs(reader, repository);
      const managedBranch = findDefaultBranch(repository) ?? "";
      const hasStableBranch = branches.some(
        (item) => isJsonRecord(item) && getJsonString(item, "name") === managedBranch
      );
      const candidates = branches
        .filter(isJsonRecord)
        .filter((item) => item.protected !== true)
        .map((item) => getJsonString(item, "name"))
        .filter((name) => branchPattern.test(name))
        .filter((name) => !isProtectedBranch(name, defaultBranch))
        .filter((name) => !openRefs.has(name));

      if (candidates.length === 0) continue;

      const mirrorPath = join(root, repository.replace("/", "__"));
      await cloneMirror(repository, token, mirrorPath);
      const explicitlySuperseded = await sourceOwnedSupersededBranches(mirrorPath, defaultBranch);

      for (const branch of candidates) {
        const headSha = (
          await runText("git", ["-C", mirrorPath, "rev-parse", `refs/heads/${branch}`])
        ).trim();
        const explicit=explicitlySupersededHead(explicitlySuperseded,branch,headSha);
        if (explicit==="changed") {
          decisions.push({repository,branch,result:"kept",reason:"approved head changed; requires review"});
          continue;
        }
        const isExplicitlySuperseded=explicit==="approved";
        const isSubsumed = isExplicitlySuperseded
          ? false
          : await mergedTreeIsDefault(mirrorPath, defaultBranch, branch);
        const hasManagedReceipt =
          !isExplicitlySuperseded &&
          !isSubsumed &&
          hasStableBranch &&
          (await hasMergedManagedReceipt(reader, repository, mirrorPath, branch, headSha));
        if (!isExplicitlySuperseded && !isSubsumed && !hasManagedReceipt) {
          decisions.push({
            repository,
            branch,
            result: "kept",
            reason: "not subsumed by default branch and no current managed merge receipt",
          });
          continue;
        }

        if (!dryRun) {
          if ((await openPullRefs(reader, repository)).has(branch)) {
            decisions.push({
              repository,
              branch,
              result: "kept",
              reason: "branch is referenced by an open pull request",
            });
            continue;
          }
          await deleteBranchWithLease(mirrorPath, branch, headSha, token);
        }
        decisions.push({
          repository,
          branch,
          result: dryRun ? "kept" : "deleted",
          reason: dryRun
            ? "safe to delete (dry run)"
            : isExplicitlySuperseded
              ? "source-owned manifest marks branch superseded"
              : hasManagedReceipt
                ? "exact head merged into the managed branch"
                : "fully subsumed by default branch",
        });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  console.log(JSON.stringify({ dry_run: dryRun, decisions }, null, 2));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
