import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isJsonRecord } from "./github-api.ts";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export type RealitySnapshot = {
  repositories: string[];
  branches: Record<string, string[]>;
  caller_files: Record<string, string | null>;
};

export type PolicyRealityReport = {
  missing_repositories: string[];
  extra_repositories: string[];
  missing_branches: Array<{ repository: string; branch: string }>;
  missing_caller_files: string[];
  drift: boolean;
};

export function auditPolicyReality(
  declared: RealitySnapshot,
  actual: RealitySnapshot
): PolicyRealityReport {
  const actualRepos = new Set(actual.repositories);
  const declaredRepos = new Set(declared.repositories);
  const missing_repositories = [...declaredRepos].filter((repo) => !actualRepos.has(repo)).sort();
  const extra_repositories = [...actualRepos].filter((repo) => !declaredRepos.has(repo)).sort();
  const missing_branches: Array<{ repository: string; branch: string }> = [];
  for (const [repository, branches] of Object.entries(declared.branches)) {
    const live = new Set(actual.branches[repository] ?? []);
    for (const branch of branches) {
      if (!live.has(branch)) missing_branches.push({ repository, branch });
    }
  }
  missing_branches.sort(
    (left, right) =>
      left.repository.localeCompare(right.repository) ||
      left.branch.localeCompare(right.branch)
  );
  const missing_caller_files = Object.entries(declared.caller_files)
    .filter(([key, sha]) => sha !== null && actual.caller_files[key] !== sha)
    .map(([key]) => key)
    .sort();
  return {
    missing_repositories,
    extra_repositories,
    missing_branches,
    missing_caller_files,
    drift:
      missing_repositories.length > 0 ||
      extra_repositories.length > 0 ||
      missing_branches.length > 0 ||
      missing_caller_files.length > 0,
  };
}

export function declaredRealitySnapshot(root = "."): RealitySnapshot {
  const rulesets = parseJson(
    readFileSync(`${root}/policies/rulesets.json`, "utf8"),
    "Managed branch policy must be valid JSON."
  ) as { repositories: Record<string, { governed_branches?: Record<string, unknown> }> };
  const callers = parseJson(
    readFileSync(`${root}/policies/private-ref-callers.json`, "utf8"),
    "Private ref callers policy must be valid JSON."
  ) as { callers: Array<{ repository: string; path: string; sha256: string }> };
  return {
    repositories: Object.keys(rulesets.repositories).sort(),
    branches: Object.fromEntries(
      Object.entries(rulesets.repositories).map(([repository, value]) => [
        repository,
        Object.keys(value.governed_branches ?? {}).sort(),
      ])
    ),
    caller_files: Object.fromEntries(
      callers.callers.map((caller) => [`${caller.repository}:${caller.path}`, caller.sha256])
    ),
  };
}

export function isNotFoundStderr(stderr: string): boolean {
  return /gh: Not Found \(HTTP 404\)|HTTP 404/.test(stderr);
}

export function callerFileHash(base64Content: string): string {
  return createHash("sha256")
    .update(
      Buffer.from(base64Content.replace(/\s/g, ""), "base64")
        .toString("utf8")
        .replace(/\r\n/g, "\n")
    )
    .digest("hex");
}

type GhExecutor = (args: string[], env: NodeJS.ProcessEnv) => string;

const defaultGhExecutor: GhExecutor = (args, env) =>
  execFileSync("gh", args, { encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 });

export function fetchActualReality(
  token: string,
  apiUrl: string,
  executor: GhExecutor = defaultGhExecutor
): RealitySnapshot {
  if (!token) {
    throw new CliError("GITHUB_TOKEN or GH_TOKEN is required for live policy reality audit.", 77);
  }
  const ghEnv: NodeJS.ProcessEnv = { ...process.env, GH_TOKEN: token };
  if (apiUrl !== "https://api.github.com") {
    const parsed = new URL(apiUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new CliError("GITHUB_API_URL is invalid.", 77);
    }
    ghEnv.GH_HOST = parsed.host;
  }
  const get = (path: string): unknown => {
    const output = executor(["api", "--paginate", path], ghEnv);
    return JSON.parse(output);
  };
  const repositories = get("orgs/fongap-labs/repos?per_page=100");
  if (!Array.isArray(repositories)) {
    throw new CliError("Organization repository inventory is invalid.", 65);
  }
  const names = repositories
    .filter((item): item is { full_name: string } => isJsonRecord(item) && typeof item.full_name === "string")
    .map((item) => item.full_name)
    .sort();
  const branches: Record<string, string[]> = {};
  for (const repository of names) {
    const items = get(`repos/${repository}/branches?per_page=100`);
    branches[repository] = Array.isArray(items)
      ? items
          .filter((item): item is { name: string } => isJsonRecord(item) && typeof item.name === "string")
          .map((item) => item.name)
          .sort()
      : [];
  }
  const rulesets = parseJson(
    readFileSync("policies/rulesets.json", "utf8"),
    "Managed branch policy must be valid JSON."
  ) as { repositories: Record<string, { default_branch?: string }> };
  const caller_files: Record<string, string | null> = {};
  for (const [key] of Object.entries(declaredRealitySnapshot().caller_files)) {
    const [repository = "", ...rest] = key.split(":");
    const path = rest.join(":");
    const ref = rulesets.repositories[repository]?.default_branch ?? "main";
    let body: unknown;
    try {
      body = get(`repos/${repository}/contents/${path}?ref=${encodeURIComponent(ref)}`);
    } catch (error) {
      const stderr =
        error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
      if (!isNotFoundStderr(stderr)) {
        throw error;
      }
      caller_files[key] = null;
      continue;
    }
    caller_files[key] =
      isJsonRecord(body) && typeof body.content === "string"
        ? callerFileHash(body.content)
        : null;
  }
  return { repositories: names, branches, caller_files };
}

async function main(): Promise<void> {
  const snapshotIndex = process.argv.indexOf("--snapshot");
  const declared = declaredRealitySnapshot();
  const actual =
    snapshotIndex !== -1
      ? (parseJson(
          readFileSync(process.argv[snapshotIndex + 1] ?? "", "utf8"),
          "Reality snapshot must be valid JSON."
        ) as RealitySnapshot)
      : fetchActualReality(
          process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "",
          process.env.GITHUB_API_URL ?? "https://api.github.com"
        );
  console.log(JSON.stringify(auditPolicyReality(declared, actual), null, 2));
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
