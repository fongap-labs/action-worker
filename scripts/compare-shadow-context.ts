import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { CliError, handleError, isMain, parseJson } from "./runtime-command.ts";

export type ShadowComparison = {
  context_count: number;
  rust_count: number;
  missing: string[];
  extra: string[];
  is_match: boolean;
};

export function compareContextPaths(
  contextPaths: readonly string[],
  rustPaths: readonly string[]
): ShadowComparison {
  const context = new Set(contextPaths);
  const rust = new Set(rustPaths);
  const missing = [...context].filter((path) => !rust.has(path)).sort();
  const extra = [...rust].filter((path) => !context.has(path)).sort();
  return {
    context_count: context.size,
    rust_count: rust.size,
    missing,
    extra,
    is_match: missing.length === 0 && extra.length === 0,
  };
}

function main(): void {
  const [base = "", head = "", root = "", contextPath = "", binary = ""] = process.argv.slice(2);
  if (!base || !head || !root || !contextPath || !binary) {
    throw new CliError(
      "Usage: compare-shadow-context.ts <base> <head> <root> <context-file> <binary>",
      64
    );
  }
  const run = spawnSync(binary, ["changed-files", base, head, root], { encoding: "utf8" });
  if (run.status !== 0) {
    throw new CliError(`Shadow engine failed: ${run.stderr.trim()}`, 65);
  }
  const result: unknown = parseJson(run.stdout, "Shadow engine output is not valid JSON.", 65);
  if (
    typeof result !== "object" ||
    result === null ||
    !("entries" in result) ||
    !Array.isArray(result.entries)
  ) {
    throw new CliError("Shadow engine output is missing entries.", 65);
  }
  const rustPaths = result.entries.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || !("path" in entry)) {
      throw new CliError("Shadow engine entry is invalid.", 65);
    }
    return String((entry as { path: unknown }).path);
  });
  const context: unknown = parseJson(
    readFileSync(contextPath, "utf8"),
    "PR context is not valid JSON.",
    65
  );
  if (
    typeof context !== "object" ||
    context === null ||
    !("changed_files" in context) ||
    !Array.isArray(context.changed_files) ||
    !context.changed_files.every((path: unknown) => typeof path === "string")
  ) {
    throw new CliError("PR context is missing changed files.", 65);
  }
  const comparison = compareContextPaths(context.changed_files as string[], rustPaths);
  console.log(JSON.stringify(comparison));
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    handleError(error);
  }
}
