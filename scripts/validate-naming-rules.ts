import { existsSync } from "node:fs";
import { basename, dirname, extname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { namingPolicy } from "./naming-policy-loader.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  runCommand,
  runText,
} from "./runtime-command.ts";
import { resolveEngineeringDiffBase } from "./source-import-baselines.ts";
import {
  readTrustedChangeSet,
  shouldUseTrustedChangeSet,
  type TrustedChangeSet,
} from "./trusted-change-set.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));

function engineBinary(): string {
  const candidate = join(scriptDir, "../rust-engine/target/debug/aw-engine");
  return existsSync(`${candidate}.exe`) ? `${candidate}.exe` : candidate;
}

// External configuration naming is validated by the Rust engine. The engine
// binary is built from the same checked-out commit in every workflow that runs
// this governance script, so the rule has a single implementation.
async function validateConfigNamesWithEngine(
  base: string,
  head: string,
  trustedChangeSetPath?: string
): Promise<boolean> {
  const env = { ...process.env };
  if (trustedChangeSetPath) env.AW_SHARED_CHANGE_SET = trustedChangeSetPath;
  try {
    const output = await runCommand(
      engineBinary(),
      [
        "validate-config-naming",
        join(scriptDir, "../policies/naming.json"),
        base,
        head,
        process.cwd(),
      ],
      { env }
    );
    process.stdout.write(output);
    return true;
  } catch (error) {
    console.error(commandFailureMessage(error));
    return false;
  }
}

const nativeNames = new Set([
  "README.md",
  "LICENSE",
  "LICENSE.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODEOWNERS",
  "Dockerfile",
  "Makefile",
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "pyproject.toml",
  "requirements.txt",
]);

function isKebab(stem: string, maxSegments: number): boolean {
  const repeat = "{0," + Math.max(0, maxSegments - 1) + "}";
  return new RegExp("^[a-z0-9]+(?:-[a-z0-9]+)" + repeat + "$").test(stem);
}

function isDocument(name: string): boolean {
  return /^[A-Z0-9]+(?:_[A-Z0-9]+)*\.md$/.test(name);
}

async function extensionOnlyScriptRenames(
  base: string,
  head: string
): Promise<ReadonlySet<string>> {
  const changes = await runText("git", ["diff", "--name-status", "--find-renames", base, head]);
  const renames = new Set<string>();
  const removed = new Set<string>();
  const added = new Set<string>();
  for (const line of changes.split(/\r?\n/)) {
    const [status, oldPath, newPath] = line.split("\t");
    if (status?.startsWith("R") && oldPath && newPath) {
      const oldExtension = extname(oldPath).toLowerCase();
      const newExtension = extname(newPath).toLowerCase();
      if (
        [".js", ".mjs"].includes(oldExtension) &&
        newExtension === ".ts" &&
        oldPath.slice(0, -oldExtension.length) === newPath.slice(0, -newExtension.length)
      )
        renames.add(newPath);
    } else if (
      status === "D" &&
      oldPath &&
      [".js", ".mjs"].includes(extname(oldPath).toLowerCase())
    ) {
      removed.add(oldPath);
    } else if (status === "A" && oldPath && extname(oldPath).toLowerCase() === ".ts") {
      added.add(oldPath);
    }
  }
  for (const oldPath of removed) {
    const newPath = oldPath.replace(/\.(?:js|mjs)$/i, ".ts");
    if (added.has(newPath)) renames.add(newPath);
  }
  return renames;
}

export function hasLifecycleFilenameViolation(
  path: string,
  bannedTerms: readonly string[] = ["new", "final", "latest", "temp", "tmp"]
): boolean {
  const name = basename(path);
  const stem = parse(name).name;
  const extension = extname(name).slice(1);
  const isControlSurface =
    path.startsWith(".github/") ||
    path.startsWith("scripts/") ||
    path.startsWith("tools/") ||
    ["sh", "ps1", "yml", "yaml", "ts"].includes(extension);
  const segments = stem.split(/[-_.]+/).filter(Boolean);
  return isControlSurface && bannedTerms.some((term) => segments.includes(term));
}

function newFileSegments(path: string): string[] | null {
  const extension = extname(path).slice(1);
  const controlled =
    path.startsWith(".github/workflows/") ||
    ["sh", "ps1", "py", "rs"].includes(extension) ||
    (extension === "ts" && (path.startsWith("scripts/") || path.startsWith("tests/")));
  if (!controlled) return null;
  let stem = parse(basename(path)).name;
  if (extension === "ts") stem = stem.replace(/\.(?:test|spec)$/, "");
  if (extension === "py" && stem.startsWith("test_")) stem = stem.slice(5);
  if (["__init__", "main", "lib", "build"].includes(stem)) return null;
  if (extension === "rs" && stem === "mod") return null;
  return stem.split(/[-_]+/).filter(Boolean);
}

export function commandFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function validateNames(
  base: string,
  head: string,
  trusted?: TrustedChangeSet,
  trustedChangeSetPath?: string
): Promise<{ failures: number; warnings: number; files: number }> {
  const comparisonBase = await resolveEngineeringDiffBase(base, process.cwd());
  const policy = namingPolicy;
  const maxSegments = policy.file_names.max_kebab_segments;
  const minNewSegments = policy.file_names.min_new_semantic_segments;
  const lifecycleTerms = policy.file_names.lifecycle_banned_terms;
  const genericTerms = new Set(policy.file_names.generic_warning_terms);
  const changedText = trusted
    ? undefined
    : await runText("git", ["diff", "--name-only", "--diff-filter=ACMR", comparisonBase, head]);
  const introducedText = trusted
    ? undefined
    : await runText("git", ["diff", "--name-only", "--diff-filter=ACR", comparisonBase, head]);
  const introducedPaths = new Set(
    trusted?.acr_paths ?? introducedText?.split(/\r?\n/).filter(Boolean) ?? []
  );
  const extensionOnlyRenames = await extensionOnlyScriptRenames(comparisonBase, head);
  const files = trusted?.acmr_paths ?? changedText?.split(/\r?\n/).filter(Boolean) ?? [];
  let failures = 0;
  let warnings = 0;
  console.log(`Checking ${files.length} changed paths`);
  for (const path of files) {
    const name = basename(path);
    const stem = parse(name).name;
    const extension = extname(name).slice(1);
    if (nativeNames.has(name)) continue;
    if (extension === "md" && /^[A-Z0-9_]+\.md$/.test(name)) {
      if (!isDocument(name)) {
        console.log(`::error file=${path}::Governance documents must use UPPER_SNAKE_CASE.md.`);
        failures += 1;
      }
      continue;
    }

    const isWorkflow = path.startsWith(".github/workflows/");
    const isShell = ["sh", "ps1"].includes(extension);
    const isTypeScriptSource =
      extension === "ts" && (path.startsWith("scripts/") || path.startsWith("tests/"));
    const typescriptStem = isTypeScriptSource ? stem.replace(/\.(?:test|spec)$/, "") : stem;
    const extensionOnlyRename = extensionOnlyRenames.has(path);
    if (
      introducedPaths.has(path) &&
      !extensionOnlyRename &&
      (((isWorkflow || isShell) && !isKebab(stem, maxSegments)) ||
        (isTypeScriptSource && !isKebab(typescriptStem, maxSegments)))
    ) {
      console.log(
        `::error file=${path}::Engineering filenames must use policy-defined kebab-case with at most ${maxSegments} segments.`
      );
      failures += 1;
    }
    if (
      introducedPaths.has(path) &&
      !extensionOnlyRename &&
      hasLifecycleFilenameViolation(path, lifecycleTerms)
    ) {
      console.log(
        `::error file=${path}::Engineering control filenames cannot use policy-defined lifecycle labels.`
      );
      failures += 1;
    }
    if (genericTerms.has(stem)) {
      console.log(
        `::warning file=${path}::Filename '${name}' is too broad; name it after its concrete responsibility.`
      );
      warnings += 1;
    }
    if (introducedPaths.has(path) && !extensionOnlyRename) {
      const segments = newFileSegments(path);
      if (segments && segments.length < minNewSegments) {
        console.log(
          `::error file=${path}::New engineering filenames must contain at least ${minNewSegments} semantic segments.`
        );
        failures += 1;
      }
    }
  }
  try {
    await runCommand("python3", [
      join(scriptDir, "validate-source-naming.py"),
      comparisonBase,
      head,
      ...(trusted && trustedChangeSetPath ? [trustedChangeSetPath] : []),
    ]);
  } catch (error) {
    console.error(commandFailureMessage(error));
    failures += 1;
  }
  if (
    !(await validateConfigNamesWithEngine(
      comparisonBase,
      head,
      trusted ? trustedChangeSetPath : undefined
    ))
  ) {
    failures += 1;
  }
  return { failures, warnings, files: files.length };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 2) {
    throw new CliError("Usage: validate-naming-rules.ts <base-sha> <head-sha>", 64);
  }
  const [base = "", head = ""] = args;
  const trustedPath = process.env.AW_CONTEXT_CHANGE_SET;
  const trusted =
    trustedPath && shouldUseTrustedChangeSet(base)
      ? await readTrustedChangeSet(trustedPath)
      : undefined;
  const result = await validateNames(base, head, trusted, trusted ? trustedPath : undefined);
  const policy = namingPolicy;
  await appendLines(process.env.GITHUB_STEP_SUMMARY, [
    "## Naming rules",
    "",
    `- Changed paths: ${result.files}`,
    `- Errors: ${result.failures}`,
    `- Warnings: ${result.warnings}`,
    "",
    `Rule: controlled filenames use kebab-case with at most ${policy.file_names.max_kebab_segments} segments; new source filenames use at least ${policy.file_names.min_new_semantic_segments} semantic segments; external names must identify their owner.`,
  ]);
  if (result.failures > 0) process.exit(1);
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
