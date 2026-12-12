import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isJsonRecord } from "./github-api.ts";
import type { SharedChangeSet } from "./prepare-change-set.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  readJson,
  runText,
} from "./runtime-command.ts";

type ContextResult = {
  changed_files: string[];
  acmr_paths: string[];
  acr_paths: string[];
  project_types: string[];
  change_areas: string[];
  changelog_changed: boolean;
  declared_impacts: string[];
  risk: "low" | "medium" | "high";
};

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function stringList(value: unknown, key: string): string[] {
  if (
    !isJsonRecord(value) ||
    !Array.isArray(value[key]) ||
    !value[key].every((item) => typeof item === "string")
  ) {
    throw new CliError(`ERROR: invalid context policy field: ${key}.`, 65);
  }
  return value[key];
}

export type ChangeStatus = "A" | "C" | "D" | "M" | "R" | "T";
export type ChangeEntry = { path: string; status: ChangeStatus };

export function parseChangeSet(raw: string): ChangeEntry[] {
  const fields = raw.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries: ChangeEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const status = fields[index] ?? "";
    const path = fields[index + 1] ?? "";
    if (!["A", "C", "D", "M", "R", "T"].includes(status) || !path) continue;
    entries.push({ path, status: status as ChangeStatus });
  }
  return entries;
}

export function pathsForStatuses(
  entries: readonly ChangeEntry[],
  statuses: readonly ChangeStatus[]
): string[] {
  return entries.filter((entry) => statuses.includes(entry.status)).map((entry) => entry.path);
}

export async function listChangeSet(
  base: string,
  head: string,
  root: string
): Promise<ChangeEntry[]> {
  const raw = await runText(
    "git",
    ["diff", "--no-ext-diff", "--no-renames", "--name-status", "-z", base, head, "--"],
    { cwd: root }
  );
  return parseChangeSet(raw);
}

export async function listChangedFiles(
  base: string,
  head: string,
  root: string
): Promise<string[]> {
  return (await listChangeSet(base, head, root)).map((entry) => entry.path);
}

export function projectTypeForPath(path: string): string | null {
  const name = path.split("/").at(-1) ?? path;
  const lower = path.toLowerCase();

  if (lower.startsWith(".github/workflows/")) return "github-automation";
  if (["Cargo.toml", "Cargo.lock"].includes(name) || lower.endsWith(".rs")) return "rust";
  if (
    [
      "pyproject.toml",
      "requirements.txt",
      "uv.lock",
      "poetry.lock",
      "Pipfile",
      "Pipfile.lock",
    ].includes(name) ||
    /^requirements(?:-[a-z0-9-]+)?\.lock$/.test(name) ||
    lower.endsWith(".py")
  ) {
    return "python";
  }
  if (
    [
      "package.json",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lock",
      "bun.lockb",
    ].includes(name) ||
    lower.endsWith(".ts") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs")
  )
    return "node";
  if (["go.mod", "go.sum"].includes(name) || lower.endsWith(".go")) return "go";
  if (name === "Dockerfile" || /(^|\/)(?:docker-compose|compose)\.ya?ml$/.test(path))
    return "container";
  return null;
}

export function changeAreaForPath(
  path: string,
  workflowPrefixes: readonly string[],
  changelogFile: string
): string {
  if (workflowPrefixes.some((prefix) => path.startsWith(prefix))) {
    return "workflow";
  }
  if (path.startsWith("scripts/") || path.endsWith(".sh")) {
    return "script";
  }
  if (/^(?:tests?|.*(?:_test|\.test)\.)/.test(path)) {
    return "test";
  }
  if (/(^|\/)(?:Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/.test(path)) {
    return "container";
  }
  const basename = path.split("/").at(-1)?.toUpperCase();
  if (basename === "AGENTS.MD" || basename === "CODEOWNERS" || basename === "SECURITY.MD") {
    return "workflow";
  }
  if (/\.(?:png|jpe?g|gif|webp|avif|bmp|ico|tiff?|woff2?|ttf|otf)$/i.test(path)) {
    return "static-assets";
  }
  if (
    path === changelogFile ||
    /\.(?:md|mdx|rst|adoc)$/i.test(path) ||
    (path.startsWith("docs/") && /\.(?:txt|pdf)$/i.test(path))
  ) {
    return "documentation";
  }
  return "source";
}

export async function detectContext(
  base: string,
  head: string,
  root: string,
  policyDir: string,
  sharedChangeSet?: SharedChangeSet
): Promise<ContextResult> {
  const workflow = await readJson(join(policyDir, "workflow.json"));
  const security = await readJson(join(policyDir, "security.json"));
  const release = await readJson(join(policyDir, "release.json"));
  if (
    !isJsonRecord(release) ||
    typeof release.changelog_file !== "string" ||
    !isJsonRecord(release.impact_patterns)
  ) {
    throw new CliError("ERROR: invalid release context policy.", 65);
  }
  const prefixes = stringList(workflow, "path_prefixes");
  const terms = stringList(security, "path_terms").map((term) => term.toLowerCase());
  let changedFiles: string[];
  let acmrPaths: string[];
  let acrPaths: string[];
  if (sharedChangeSet) {
    changedFiles = sharedChangeSet.changed_files;
    acmrPaths = sharedChangeSet.acmr_paths;
    acrPaths = sharedChangeSet.acr_paths;
  } else {
    const changeSet = await listChangeSet(base, head, root);
    changedFiles = changeSet.map((entry) => entry.path);
    acmrPaths = pathsForStatuses(changeSet, ["A", "C", "M", "R"]);
    acrPaths = pathsForStatuses(changeSet, ["A", "C", "R"]);
  }
  const areas = new Set<string>();
  const impacts = new Set<string>();

  for (const path of changedFiles) {
    areas.add(changeAreaForPath(path, prefixes, release.changelog_file));
    const lowerPath = path.toLowerCase();
    if (terms.some((term) => lowerPath.includes(term))) {
      areas.add("security");
    }
  }

  const projects = new Set<string>();
  for (const path of changedFiles) {
    const project = projectTypeForPath(path);
    if (project) {
      projects.add(project);
    }
  }

  // Documentation/configuration-only changes have no source-path signal.
  // Fall back to repository-root manifests so downstream planning still has
  // a useful project context without overriding monorepo changes.
  if (projects.size === 0) {
    const projectChecks: Array<[string, string]> = [
      ["package.json", "node"],
      ["Cargo.toml", "rust"],
      ["pyproject.toml", "python"],
      ["requirements.txt", "python"],
      ["go.mod", "go"],
      ["Dockerfile", "container"],
      [".github/workflows", "github-automation"],
    ];
    for (const [path, project] of projectChecks) {
      if (await pathExists(join(root, path))) {
        projects.add(project);
      }
    }
  }

  // Impact declarations come from lines newly added to CHANGELOG.md.
  const hasChangelog = changedFiles.includes(release.changelog_file);
  const sources: string[] = [];
  if (hasChangelog) {
    const diff = await runText(
      "git",
      ["diff", "--unified=0", base, head, "--", release.changelog_file],
      { cwd: root }
    );
    sources.push(
      diff
        .split(/\r?\n/)
        .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
        .map((line) => line.slice(1))
        .join("\n")
    );
  }
  const additions = sources.join("\n").toLowerCase();
  for (const category of [
    "breaking",
    "security",
    "migration",
    "api",
    "deployment",
    "performance",
    "compatibility",
    "release",
  ]) {
    const patterns = release.impact_patterns[category];
    if (
      Array.isArray(patterns) &&
      patterns.some(
        (pattern) => typeof pattern === "string" && additions.includes(pattern.toLowerCase())
      )
    ) {
      impacts.add(category);
    }
  }

  const highSignals =
    ["security"].some((value) => areas.has(value)) ||
    ["security", "breaking", "migration", "deployment"].some((value) => impacts.has(value));
  const mediumSignals =
    ["source", "workflow", "script", "container", "release"].some((value) => areas.has(value)) ||
    ["api", "performance", "compatibility", "release"].some((value) => impacts.has(value));
  return {
    changed_files: changedFiles,
    acmr_paths: acmrPaths,
    acr_paths: acrPaths,
    project_types: [...projects].sort(),
    change_areas: [...areas].sort(),
    changelog_changed: hasChangelog,
    declared_impacts: [...impacts].sort(),
    risk: highSignals ? "high" : mediumSignals ? "medium" : "low",
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 4) {
    throw new CliError(
      "Usage: detect-pr-context.ts <base-sha> <head-sha> <repo-root> <policy-dir>",
      64
    );
  }
  const [base = "", head = "", root = "", policyDir = ""] = args;
  try {
    const detected = await detectContext(base, head, root, policyDir);
    const changeText = process.env.CHANGE_RECORD_JSON;
    const output = changeText
      ? { ...detected, change_record: JSON.parse(changeText) as unknown }
      : detected;
    const json = JSON.stringify(output);
    if (process.env.GITHUB_OUTPUT) {
      await writeFile("/tmp/pr-context.json", `${json}\n`, "utf8");
      await appendLines(process.env.GITHUB_OUTPUT, [`json=${json}`]);
    }
    console.log(json);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new CliError(`::error::Missing context input: ${error.message}`, 65);
    }
    throw error;
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
