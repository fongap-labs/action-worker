import type { JsonReader } from "./ci-evidence.ts";
import { requireToken } from "./control-token.ts";
import {
  getGithubJsonIfExists,
  getJsonString,
  isJsonRecord,
  statusAwareReader,
} from "./github-api.ts";
import { readRepositoryPolicyText, repositoriesForCapability } from "./repository-policy.ts";
import { appendLines, CliError, handleError, isMain } from "./runtime-command.ts";
import { branchNameForRole } from "./branch-publication-policy.ts";

const shaPattern = /^[0-9a-f]{40}$/;
type Result =
  | { state: "absent" | "moving" | "invalid" | "unavailable" }
  | {
      state: "identical" | "stable-ahead" | "development-ahead" | "diverged";
      ahead: number;
      behind: number;
    };

async function branchSha(reader: JsonReader, repository: string, branch: string): Promise<string> {
  const value = await getGithubJsonIfExists(`repos/${repository}/branches/${branch}`, (path) =>
    reader.get(path)
  );
  if (value === undefined) return "";
  const sha = isJsonRecord(value) ? getJsonString(value.commit, "sha") : "";
  if (!shaPattern.test(sha) || getJsonString(value, "name") !== branch) {
    throw new CliError("Managed branch response is invalid.", 65);
  }
  return sha;
}

/** Report commit ancestry, not semantic changes. Never operate on a moving compare ref. */
export async function inspectBranchDrift(
  reader: JsonReader,
  repository: string,
  stableBranch = branchNameForRole("stable"),
  developmentBranch = branchNameForRole("development")
): Promise<Result> {
  const stable = await branchSha(reader, repository, stableBranch);
  if (!stable) return { state: "invalid" };
  const development = await branchSha(reader, repository, developmentBranch);
  if (!development) return { state: "absent" };
  let ahead = 0;
  let behind = 0;
  if (stable !== development) {
    const compare = await reader.get(`repos/${repository}/compare/${stable}...${development}?per_page=1`);
    if (
      !isJsonRecord(compare) ||
      typeof compare.ahead_by !== "number" ||
      typeof compare.behind_by !== "number" ||
      !Number.isSafeInteger(compare.ahead_by) ||
      !Number.isSafeInteger(compare.behind_by) ||
      compare.ahead_by < 0 ||
      compare.behind_by < 0 ||
      compare.ahead_by + compare.behind_by === 0 ||
      getJsonString(compare.base_commit, "sha") !== stable
    ) {
      return { state: "invalid" };
    }
    ahead = compare.ahead_by;
    behind = compare.behind_by;
    const expected = ahead && behind ? "diverged" : ahead ? "ahead" : "behind";
    if (compare.status !== expected) return { state: "invalid" };
  }
  if (
    (await branchSha(reader, repository, stableBranch)) !== stable ||
    (await branchSha(reader, repository, developmentBranch)) !== development
  ) {
    return { state: "moving" };
  }
  const state =
    ahead && behind
      ? "diverged"
      : ahead
        ? "development-ahead"
        : behind
          ? "stable-ahead"
          : "identical";
  return { state, ahead, behind };
}

/** Never expose private repository identities, commit IDs, or comparison results in public logs. */
export async function summarizeBranchDrift(
  reader: JsonReader,
  repositories: readonly string[]
): Promise<{ lines: string[]; incomplete: number }> {
  const lines = [
    "## Managed branch drift (read-only)",
    "",
    "| Public repository | State | Development ahead | Development behind |",
    "| --- | --- | ---: | ---: |",
  ];
  let nonPublic = 0;
  let incomplete = 0;
  for (const repository of repositories) {
    let isPublic = false;
    try {
      const metadata = await reader.get(`repos/${repository}`);
      if (
        !isJsonRecord(metadata) ||
        metadata.full_name !== repository ||
        typeof metadata.private !== "boolean"
      ) {
        throw new CliError("Managed repository metadata is invalid.", 65);
      }
      isPublic = metadata.private === false;
      const result: Result =
        metadata.default_branch === branchNameForRole("stable")
          ? await inspectBranchDrift(reader, repository)
          : { state: "invalid" };
      if (["invalid", "moving", "unavailable"].includes(result.state)) incomplete += 1;
      if (isPublic) {
        lines.push(
          `| ${repository} | ${result.state} | ${"ahead" in result ? result.ahead : "—"} | ${"behind" in result ? result.behind : "—"} |`
        );
      } else {
        nonPublic += 1;
      }
    } catch {
      incomplete += 1;
      if (isPublic) lines.push(`| ${repository} | unavailable | — | — |`);
      else nonPublic += 1;
    }
  }
  lines.push(
    "",
    `Non-public or unconfirmed repositories (details withheld): ${nonPublic}.`,
    `Incomplete observations: ${incomplete}.`,
    "An absent development branch is valid. Divergence is informational, never transfer authorization.",
    "Counts describe commit ancestry, not patch equivalence. No code, status or ref is written."
  );
  return { lines, incomplete };
}

async function main(): Promise<void> {
  const reader = statusAwareReader(
    process.env.GITHUB_API_URL ?? "https://api.github.com",
    requireToken("control"),
    requireToken("control")
  );
  const repositories = repositoriesForCapability(JSON.parse(readRepositoryPolicyText()), "pr");
  const result = await summarizeBranchDrift(reader, repositories);
  await appendLines(process.env.GITHUB_STEP_SUMMARY, result.lines);
  if (result.incomplete > 0) {
    throw new CliError("Managed branch comparison was incomplete; see the redacted summary.", 75);
  }
}

if (isMain(import.meta.url)) main().catch(handleError);
