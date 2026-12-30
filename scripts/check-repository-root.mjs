import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? process.cwd();
const entries = new Map(
  readdirSync(root, { withFileTypes: true }).map((entry) => [entry.name, entry])
);
const errors = [];
const claudeRedirect =
  "本仓库所有开发与协作规则统一以 AGENTS.md 为准，修改任何代码或文档前请先完整阅读 AGENTS.md。";

if (entries.has("AGENT_CONTEXT.md")) {
  errors.push("AGENT_CONTEXT.md is forbidden at the repository root; merge its rules into AGENTS.md.");
}

for (const name of ["AGENTS.md", "CLAUDE.md"]) {
  if (!entries.get(name)?.isFile()) errors.push(`Missing regular root file: ${name}.`);
}

if (entries.get("CLAUDE.md")?.isFile()) {
  const claude = readFileSync(join(root, "CLAUDE.md"), "utf8");
  if (
    claude.trim() !== claudeRedirect &&
    !/\]\((?:\.\/)?AGENTS\.md\)|^\s*@(?:\.\/)?AGENTS\.md\s*$/m.test(claude)
  ) {
    errors.push("CLAUDE.md must point to root AGENTS.md using the approved plain-text redirect, a local Markdown link, or @AGENTS.md.");
  }
}

if (entries.has("pnpm-lock.yaml") && entries.has("package-lock.json")) {
  errors.push("Mixed npm and pnpm lockfiles: keep only the lockfile for the repository's package manager.");
}

if (errors.length) {
  for (const error of errors) console.error(error);
  process.exitCode = 1;
} else {
  console.log("Repository root rules passed.");
}
