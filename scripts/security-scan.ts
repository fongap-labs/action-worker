import { isGovernedBranch } from "./branch-publication-policy.ts";
import { GithubHttpError, getJsonString, isJsonRecord } from "./github-api.ts";
import { CliError } from "./runtime-command.ts";

export type SecurityScanManifest = {
  schema_version: "1";
  engine: "codeql";
  runner_profile: string;
  build_mode: "none" | "autobuild";
  languages: string[];
  pull_requests: boolean;
  default_branch: boolean;
};

export type SecurityScanRequest = {
  schema_version: "1";
  request_id: string;
  repository: string;
  source_sha: string;
  pr_number: number;
  target_branch?: string;
};

export type SecurityScanFacts = {
  repository: string;
  source_sha: string;
  pr_number: number;
  config_ref: string;
  ref: string;
  default_branch: string;
  is_private: boolean;
};

type GithubGet = {
  get(path: string): Promise<unknown>;
};

const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const requestPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const shaPattern = /^[0-9a-f]{40}$/;
const runnerPattern = /^[a-z][a-z0-9-]{0,63}$/;
const languages = new Set([
  "actions",
  "c-cpp",
  "csharp",
  "go",
  "java-kotlin",
  "javascript-typescript",
  "python",
  "ruby",
  "rust",
  "swift",
]);
const buildModes = new Set(["none", "autobuild"]);

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((item, index) => item !== wanted[index])) {
    throw new CliError(`${label} keys are invalid.`, 65);
  }
}

export { decodeGithubContent } from "./github-api.ts";

export function parseSecurityScanManifest(value: unknown): SecurityScanManifest {
  if (!isJsonRecord(value)) {
    throw new CliError("Security scan manifest must be an object.", 65);
  }
  exactKeys(
    value,
    [
      "build_mode",
      "default_branch",
      "engine",
      "languages",
      "pull_requests",
      "runner_profile",
      "schema_version",
    ],
    "Security scan manifest"
  );
  if (
    value.schema_version !== "1" ||
    value.engine !== "codeql" ||
    typeof value.runner_profile !== "string" ||
    !runnerPattern.test(value.runner_profile) ||
    typeof value.build_mode !== "string" ||
    !buildModes.has(value.build_mode) ||
    !Array.isArray(value.languages) ||
    value.languages.length < 1 ||
    value.languages.length > 9 ||
    !value.languages.every((item) => typeof item === "string" && languages.has(item)) ||
    new Set(value.languages).size !== value.languages.length ||
    typeof value.pull_requests !== "boolean" ||
    typeof value.default_branch !== "boolean"
  ) {
    throw new CliError("Security scan manifest is invalid.", 65);
  }
  return value as unknown as SecurityScanManifest;
}

export function parseSecurityScanRequest(value: unknown): SecurityScanRequest {
  if (!isJsonRecord(value)) {
    throw new CliError("Security scan request must be an object.", 64);
  }
  const required = ["pr_number", "repository", "request_id", "schema_version", "source_sha"];
  const allowed = [...required, "target_branch"];
  if (
    !required.every((key) => key in value) ||
    !Object.keys(value).every((key) => allowed.includes(key))
  ) {
    throw new CliError("Security scan request keys are invalid.", 64);
  }
  if (
    value.schema_version !== "1" ||
    typeof value.request_id !== "string" ||
    !requestPattern.test(value.request_id) ||
    typeof value.repository !== "string" ||
    !repositoryPattern.test(value.repository) ||
    typeof value.source_sha !== "string" ||
    !shaPattern.test(value.source_sha) ||
    !Number.isInteger(value.pr_number) ||
    Number(value.pr_number) < 0 ||
    (value.target_branch !== undefined &&
      (typeof value.target_branch !== "string" ||
        !/^[A-Za-z0-9._/-]{1,200}$/.test(value.target_branch) ||
        value.target_branch.includes("..")))
  ) {
    throw new CliError("Security scan request is invalid.", 64);
  }
  return value as unknown as SecurityScanRequest;
}

export async function resolveSecurityScanFacts(
  reader: GithubGet,
  request: SecurityScanRequest
): Promise<SecurityScanFacts> {
  const repositoryValue = await reader.get(`repos/${request.repository}`);
  if (!isJsonRecord(repositoryValue)) {
    throw new CliError("GitHub repository response is invalid.", 65);
  }
  const defaultBranch = getJsonString(repositoryValue, "default_branch");
  const isPrivate = repositoryValue.private;
  if (!defaultBranch || typeof isPrivate !== "boolean") {
    throw new CliError("Repository default branch or visibility is unavailable.", 65);
  }

  if (request.pr_number > 0) {
    const pull = await reader.get(`repos/${request.repository}/pulls/${request.pr_number}`);
    if (!isJsonRecord(pull) || !isJsonRecord(pull.head) || !isJsonRecord(pull.base)) {
      throw new CliError("GitHub pull request response is invalid.", 65);
    }
    const headSha = getJsonString(pull.head, "sha");
    const baseSha = getJsonString(pull.base, "sha");
    if (headSha !== request.source_sha) {
      throw new CliError("Security scan request is stale; PR head has moved.", 75);
    }
    if (!shaPattern.test(baseSha)) {
      throw new CliError("Security scan request has an invalid PR base SHA.", 65);
    }
    return {
      repository: request.repository,
      source_sha: request.source_sha,
      pr_number: request.pr_number,
      config_ref: baseSha,
      ref: `refs/pull/${request.pr_number}/head`,
      default_branch: defaultBranch,
      is_private: isPrivate,
    };
  }

  const targetBranch = request.target_branch ?? defaultBranch;
  if (request.target_branch !== undefined && !isGovernedBranch(request.repository, targetBranch)) {
    throw new CliError("Security scan target branch is not governed.", 65);
  }
  const commit = await reader.get(
    `repos/${request.repository}/commits/${encodeURIComponent(targetBranch)}`
  );
  if (!isJsonRecord(commit)) {
    throw new CliError("GitHub branch commit response is invalid.", 65);
  }
  const defaultSha = getJsonString(commit, "sha");
  if (defaultSha !== request.source_sha) {
    throw new CliError("Security scan request is stale; default branch has moved.", 75);
  }
  return {
    repository: request.repository,
    source_sha: request.source_sha,
    pr_number: 0,
    config_ref: request.source_sha,
    ref: `refs/heads/${targetBranch}`,
    default_branch: defaultBranch,
    is_private: isPrivate,
  };
}

export function scanEnabled(manifest: SecurityScanManifest, prNumber: number): boolean {
  return prNumber > 0 ? manifest.pull_requests : manifest.default_branch;
}

/** A conservative absence proof for Python in a source-only scan. Unknown,
 * executable, symlink and submodule entries retain Python coverage. Only a
 * complete immutable Git tree of ordinary files in known other formats can
 * establish the no-Python case. The source manifest itself is never changed. */
export function provenPythonAbsent(tree: unknown, expectedTreeSha: string): boolean {
  if (!shaPattern.test(expectedTreeSha) || !isJsonRecord(tree) ||
      tree.sha !== expectedTreeSha || tree.truncated !== false ||
      !Array.isArray(tree.tree) || tree.tree.length === 0) return false;
  const paths = new Set<string>();
  let blobs = 0;
  for (const item of tree.tree) {
    if (!isJsonRecord(item) || typeof item.path !== "string" || !item.path ||
        paths.has(item.path) || !shaPattern.test(getJsonString(item, "sha"))) return false;
    paths.add(item.path);
    if (item.type === "tree" && item.mode === "040000") continue;
    if (item.type !== "blob" || item.mode !== "100644") return false;
    blobs++;
    const path = item.path;
    if (/^(?:LICENSE|(?:\.github\/)?CODEOWNERS|\.gitattributes|\.gitignore|\.node-version)$/.test(path)) continue;
    // Source-only CodeQL scans recognize these as non-Python formats. Unknown
    // paths, executables, symlinks and incomplete trees still retain coverage.
    if (!/\.(?:md|json|jsonl|mjs|cjs|js|jsx|mts|cts|ts|tsx|cs|css|ps1|yml|yaml|png|svg|ico|patch)$/i.test(path)) return false;
  }
  return blobs > 0;
}

export async function applicableSecurityLanguages(
  reader: GithubGet,
  facts: SecurityScanFacts,
  manifest: SecurityScanManifest
): Promise<{ languages: string[]; skipped: string[]; treeSha: string }> {
  const unchanged = { languages: manifest.languages, skipped: [], treeSha: "" };
  if (manifest.build_mode !== "none" || !manifest.languages.includes("python")) return unchanged;
  // CodeQL lists .py as the supported Python source extension:
  // https://codeql.github.com/docs/codeql-overview/supported-languages-and-frameworks/
  let treeSha = "";
  let tree: unknown;
  try {
    const commit = await reader.get(`repos/${facts.repository}/git/commits/${facts.source_sha}`);
    treeSha = isJsonRecord(commit) && commit.sha === facts.source_sha &&
      isJsonRecord(commit.tree) ? getJsonString(commit.tree, "sha") : "";
    if (!shaPattern.test(treeSha)) return unchanged;
    tree = await reader.get(`repos/${facts.repository}/git/trees/${treeSha}?recursive=1`);
  } catch (error) {
    if (!(error instanceof GithubHttpError)) throw error;
    // Failure to prove absence never reduces configured security coverage.
    console.warn("Source applicability unavailable; retaining all configured security scans.");
    return unchanged;
  }
  if (!provenPythonAbsent(tree, treeSha)) return unchanged;
  const selected = manifest.languages.filter((language) => language !== "python");
  // A Python-only manifest must not turn into an empty success matrix.
  if (selected.length === 0) return unchanged;
  return { languages: selected, skipped: ["python"], treeSha };
}
