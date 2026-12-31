import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

const skipDirs = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  ".wrangler-dry-run",
  "engine/dsh",
]);
const untypedExtensions = new Set([".js", ".mjs", ".cjs"]);
const thirdLanguageExtensions = new Set([".sh", ".py", ".ps1", ".rb", ".bat", ".cmd"]);
const typedExtensions = new Set([".ts", ".mts", ".cts", ".rs"]);

let root = process.cwd();
let changesFile;
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index];
  if (arg === "--changes") changesFile = process.argv[++index];
  else if (!arg.startsWith("--")) root = arg;
}

const errors = [];
const warnings = [];
const entries = new Map(readdirSync(root, { withFileTypes: true }).map((entry) => [entry.name, entry]));
const claudeRedirect =
  "本仓库所有开发与协作规则统一以 AGENTS.md 为准，修改任何代码或文档前请先完整阅读 AGENTS.md。";

if (entries.has("AGENT_CONTEXT.md")) {
  errors.push("AGENT_CONTEXT.md is forbidden at the repository root; merge its rules into AGENTS.md.");
}

for (const name of ["AGENTS.md", "CLAUDE.md"]) {
  if (!entries.get(name)?.isFile()) errors.push(`Missing regular root file: ${name}.`);
}

if (entries.get("AGENTS.md")?.isFile()) {
  const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
  if (!/Rust\s*\+\s*TypeScript/i.test(agents)) {
    errors.push("AGENTS.md must declare the Rust + TypeScript architecture boundary.");
  }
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

const hasNpmLock = entries.has("package-lock.json");
const hasPnpmLock = entries.has("pnpm-lock.yaml");
if (hasNpmLock && hasPnpmLock) {
  errors.push("Mixed npm and pnpm lockfiles: keep only the lockfile for the repository's package manager.");
} else if (entries.get("package.json")?.isFile()) {
  const packageManager = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")).packageManager ?? "");
  if (String(packageManager).startsWith("pnpm@") && hasNpmLock) {
    errors.push("pnpm repository must not contain package-lock.json.");
  }
  if (String(packageManager).startsWith("npm@") && hasPnpmLock) {
    errors.push("npm repository must not contain pnpm-lock.yaml.");
  }
}

function walk(dir, onFile) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const rel = relative(root, path).split(sep).join("/");
      if (!skipDirs.has(entry.name) && !skipDirs.has(rel)) walk(path, onFile);
    } else if (entry.isFile()) {
      onFile(relative(root, path).split(sep).join("/"), path);
    }
  }
}

function extensionOf(name) {
  const index = name.lastIndexOf(".");
  return index < 0 ? "" : name.slice(index).toLowerCase();
}

function checkSkillSpec(rel, path) {
  const content = readFileSync(path, "utf8");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (!frontmatter || !/^disable-model-invocation:\s*true\s*$/m.test(frontmatter)) return;
  const openaiYaml = join(path.slice(0, -"SKILL.md".length), "agents", "openai.yaml");
  const policy = existsSync(openaiYaml) ? readFileSync(openaiYaml, "utf8") : "";
  if (!/^\s*policy:\s*[\s\S]*?allow_implicit_invocation:\s*false\s*$/m.test(policy)) {
    errors.push(`${rel}: disable-model-invocation requires agents/openai.yaml with policy.allow_implicit_invocation: false.`);
  }
}

const inventory = new Map();
const thirdLanguageFiles = [];
walk(root, (rel, path) => {
  if (rel.endsWith("/SKILL.md") || rel === "SKILL.md") checkSkillSpec(rel, path);
  const ext = extensionOf(rel);
  if (untypedExtensions.has(ext) || typedExtensions.has(ext)) {
    const top = rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : "(root)";
    const bucket = inventory.get(top) ?? { js: 0, typed: 0 };
    if (untypedExtensions.has(ext)) bucket.js += 1;
    else bucket.typed += 1;
    inventory.set(top, bucket);
  }
  if (thirdLanguageExtensions.has(ext)) thirdLanguageFiles.push(rel);
});

for (const [dir, counts] of inventory) {
  if (counts.js > 0 && counts.typed > 0) {
    warnings.push(`WARN: legacy JS/TS mix in ${dir}/ (${counts.js} untyped, ${counts.typed} typed); migrate incrementally.`);
  }
}
if (thirdLanguageFiles.length > 0) {
  warnings.push(`WARN: ${thirdLanguageFiles.length} legacy OS-specific scripts remain; consolidate into cross-platform Node/TS or a thin OS adapter.`);
}

function isCoreSource(rel) {
  const parts = rel.split("/");
  if (parts.some((part) => ["dist", "build", "compat", "generated", "fixtures", "tests", "engine"].includes(part))) return false;
  if (parts[parts.length - 1].includes(".config.")) return false;
  return parts[0] === "scripts" || parts.includes("src");
}

function hasDeclaredReason(rel, path) {
  const header = readFileSync(path, "utf8").slice(0, 512);
  const marker = extensionOf(rel) === ".bat" || extensionOf(rel) === ".cmd" ? "::" : "#";
  return new RegExp(`^\\s*${marker}\\s*(reason|why):\\s*\\S+`, "im").test(header);
}

if (changesFile) {
  for (const line of readFileSync(changesFile, "utf8").split(/\r?\n/)) {
    const match = /^A(?:\s+|\t)(.+)$/.exec(line);
    if (!match) continue;
    const rel = match[1].replace(/\\/g, "/").replace(/^\.\//, "");
    const abs = join(root, rel);
    const ext = extensionOf(rel);
    if (untypedExtensions.has(ext) && isCoreSource(rel)) {
      errors.push(`${rel}: new untyped JS business file in a core source directory; use TypeScript.`);
    }
    if (thirdLanguageExtensions.has(ext) && !(existsSync(abs) && hasDeclaredReason(rel, abs))) {
      errors.push(`${rel}: new third-language script requires a declared reason header (# reason: ...).`);
    }
  }
}

for (const warning of warnings) console.warn(warning);
if (errors.length) {
  for (const error of errors) console.error(error);
  process.exitCode = 1;
} else {
  console.log("Repository root rules passed.");
}
