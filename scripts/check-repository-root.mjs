import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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
let checkSourceCapacity = false;
let centralAgentsFile = join(dirname(dirname(fileURLToPath(import.meta.url))), "AGENTS.md");
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index];
  if (arg === "--changes") changesFile = process.argv[++index];
  else if (arg === "--source-capacity") checkSourceCapacity = true;
  else if (arg === "--central-agents") centralAgentsFile = process.argv[++index];
  else if (!arg.startsWith("--")) root = arg;
}
root = resolve(root);
const rootReal = realpathSync(root);

const errors = [];
const warnings = [];
// Opted into only by Action Worker's own CI. Measure the committed tree,
// not local caches, build output, or another repository's product assets.
if (checkSourceCapacity) {
  const maxFileBytes = 1024 * 1024;
  const maxTreeBytes = 15 * maxFileBytes;
  try {
    const git = (args) => execFileSync("git", args, {
      cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    });
    if (realpathSync(git(["rev-parse", "--show-toplevel"]).trim()) !== rootReal) {
      throw new Error("Not a repository root");
    }
    let total = 0;
    let count = 0;
    for (const entry of git(["ls-tree", "-rlz", "--full-tree", "HEAD"]).split("\0")) {
      if (!entry) continue;
      const record = /^([0-7]{6}) (blob|commit) [0-9a-f]{40,64} +([0-9]+|-)\t([\s\S]+)$/.exec(entry);
      if (!record) throw new Error("Invalid Git tree entry");
      const [, mode, kind, size, name] = record;
      if (kind === "commit" && mode === "160000" && size === "-") continue;
      const bytes = Number(size);
      if (kind !== "blob" || !Number.isSafeInteger(bytes) || bytes < 0) {
        throw new Error("Invalid Git blob size");
      }
      total += bytes;
      count += 1;
      if (!Number.isSafeInteger(total)) throw new Error("Invalid Git tree total");
      if (bytes > maxFileBytes) {
        errors.push(`SOURCE_FILE_CAPACITY ${JSON.stringify(name)}: ${bytes} > ${maxFileBytes} bytes.`);
      }
    }
    if (total > maxTreeBytes) {
      errors.push(`SOURCE_TREE_CAPACITY: ${total} > ${maxTreeBytes} bytes.`);
    }
    console.log(`Source capacity: ${count} tracked files, ${total}/${maxTreeBytes} bytes; per-file limit ${maxFileBytes} bytes.`);
  } catch {
    errors.push("SOURCE_CAPACITY_READ_ERROR: cannot verify the exact committed Git tree.");
  }
}

const entries = new Map(readdirSync(root, { withFileTypes: true }).map((entry) => [entry.name, entry]));
const claudeRedirect =
  "Read and follow [AGENTS.md](AGENTS.md) as the single source of agent rules; read it in full before modifying any code or document.";

function safeFile(rel) {
  if (isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) return undefined;
  try {
    const path = realpathSync(resolve(root, rel));
    if (!path.startsWith(rootReal + sep) || !lstatSync(path).isFile()) return undefined;
    return path;
  } catch {
    return undefined;
  }
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`GATE_READ_ERROR ${relative(root, path)}: ${error.code ?? "UNKNOWN"}`, { cause: error });
  }
}

function extensionOf(name) {
  const index = name.lastIndexOf(".");
  return index < 0 ? "" : name.slice(index).toLowerCase();
}

if (entries.has("AGENT_CONTEXT.md")) {
  errors.push("AGENT_CONTEXT.md is forbidden at the repository root; merge its rules into AGENTS.md.");
}
if (entries.has("AGENT_POLICY.md") || (entries.get("docs")?.isDirectory() && existsSync(join(root, "docs", "AGENT_POLICY.md")))) {
  errors.push("AGENT_POLICY.md is retired; general rules belong only in root AGENTS.md of action-worker.");
}

for (const name of ["AGENTS.md", "CLAUDE.md"]) {
  if (!entries.get(name)?.isFile()) errors.push(`Missing regular root file: ${name}.`);
}

const isCentral = entries.get("policies")?.isDirectory() && existsSync(join(root, "policies", "gate-contract.json"));
const agentsPath = safeFile("AGENTS.md");
if (agentsPath) {
  const agents = readText(agentsPath).replace(/\r\n/g, "\n").trim();
  if (/[^\x00-\x7F]/.test(agents)) errors.push("AGENTS.md must be English-only.");
  let centralAgents;
  try {
    centralAgents = readFileSync(centralAgentsFile, "utf8").replace(/\r\n/g, "\n").trim();
  } catch (error) {
    errors.push(`GATE_CENTRAL_AGENTS_READ_ERROR: ${error.code ?? "UNKNOWN"}`);
  }
  if (isCentral) {
    if (!/Rust\s*\+\s*TypeScript/i.test(agents)) {
      errors.push("Central AGENTS.md must declare the Rust + TypeScript architecture boundary.");
    }
  } else if (centralAgents !== undefined && agents !== centralAgents) {
    errors.push("AGENTS.md must match central Action Worker AGENTS.md exactly.");
  }
}

const claudePath = safeFile("CLAUDE.md");
if (claudePath) {
  const claude = readText(claudePath);
  if (/[^\x00-\x7F]/.test(claude)) errors.push("CLAUDE.md must be English-only.");
  if (
    claude.trim() !== claudeRedirect &&
    !/\]\((?:\.\/)?AGENTS\.md\)|^\s*@(?:\.\/)?AGENTS\.md\s*$/m.test(claude)
  ) {
    errors.push("CLAUDE.md must point to root AGENTS.md using the approved English redirect, a local Markdown link, or @AGENTS.md.");
  }
}

const projectPolicyPath = safeFile("docs/PROJECT_POLICY.md");
if (!projectPolicyPath) {
  errors.push("Missing regular file: docs/PROJECT_POLICY.md.");
} else {
  const policy = readText(projectPolicyPath);
  if (/[^\x00-\x7F]/.test(policy)) errors.push("docs/PROJECT_POLICY.md must be English-only.");
  if (!/\*\*<span style="color:red">[\s\S]*?CONFLICT[\s\S]*?<\/span>\*\*/.test(policy)) {
    errors.push("docs/PROJECT_POLICY.md must include the bold red conflict/manual-confirmation notice.");
  }
}

const hasNpmLock = entries.has("package-lock.json");
const hasPnpmLock = entries.has("pnpm-lock.yaml");
if (hasNpmLock && hasPnpmLock) {
  errors.push("Mixed npm and pnpm lockfiles: keep only the lockfile for the repository's package manager.");
} else if (entries.get("package.json")?.isFile()) {
  const packagePath = safeFile("package.json");
  const packageManager = packagePath
    ? String(JSON.parse(readText(packagePath)).packageManager ?? "")
    : "";
  if (packageManager.startsWith("pnpm@") && hasNpmLock) {
    errors.push("pnpm repository must not contain package-lock.json.");
  }
  if (packageManager.startsWith("npm@") && hasPnpmLock) {
    errors.push("npm repository must not contain pnpm-lock.yaml.");
  }
}

function walk(dir, onFile) {
  let listed;
  try {
    listed = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    errors.push(`GATE_READ_ERROR ${relative(root, dir)}: ${error.code ?? "UNKNOWN"}`);
    return;
  }
  for (const entry of listed) {
    const path = join(dir, entry.name);
    const rel = relative(root, path).split(sep).join("/");
    try {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name) && !skipDirs.has(rel)) walk(path, onFile);
      } else if (entry.isFile()) {
        onFile(rel, path);
      }
    } catch (error) {
      errors.push(`GATE_READ_ERROR ${rel}: ${error.code ?? "UNKNOWN"}`);
    }
  }
}

function hasPolicyImplicitFalse(yaml) {
  let inPolicy = false;
  for (const line of yaml.replace(/\r\n/g, "\n").split("\n")) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    const body = line.slice(indent);
    if (indent === 0) {
      inPolicy = /^policy:(?:\s*(?:#.*)?)?$/.test(body);
      continue;
    }
    if (inPolicy && indent > 0 && /^allow_implicit_invocation:\s*false(?:\s*(?:#.*)?)?$/.test(body)) {
      return true;
    }
  }
  return false;
}

function checkSkillSpec(rel, path) {
  const content = readText(path);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (!frontmatter || !/^disable-model-invocation:\s*true\s*(?:#.*)?$/m.test(frontmatter)) return;
  const openaiRel = `${dirname(rel)}/agents/openai.yaml`.replace(/^\.\//, "");
  const openaiPath = safeFile(openaiRel);
  if (!openaiPath || !hasPolicyImplicitFalse(readText(openaiPath))) {
    errors.push(`${rel}: disable-model-invocation requires agents/openai.yaml with policy.allow_implicit_invocation: false.`);
  }
}

const inventory = new Map();
const thirdLanguageFiles = [];
const legacySkills = [];
walk(root, (rel, path) => {
  if (rel.endsWith("/SKILL.md") || rel === "SKILL.md") {
    checkSkillSpec(rel, path);
    if (/[^\x00-\x7F]/.test(readText(path))) legacySkills.push(rel);
  }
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
if (legacySkills.length > 0) {
  warnings.push(`WARN: ${legacySkills.length} legacy non-English SKILL.md files remain; migrate to English incrementally.`);
}

function isCoreSource(rel) {
  const parts = rel.split("/");
  if (parts.some((part) => ["dist", "build", "compat", "generated", "fixtures", "tests", "engine"].includes(part))) return false;
  if (parts[parts.length - 1].includes(".config.")) return false;
  return parts[0] === "scripts" || parts.includes("src");
}

function readHeader(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(512);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function hasDeclaredReason(rel, path) {
  const header = readHeader(path);
  const marker = extensionOf(rel) === ".bat" || extensionOf(rel) === ".cmd" ? "::" : "#";
  return new RegExp(`^\\s*${marker}\\s*(reason|why):\\s*\\S+`, "im").test(header);
}

function changedEntries(text) {
  const entries = [];
  if (text.includes("\0")) {
    const tokens = text.split("\0");
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      if (tokens[index] === "A" || tokens[index] === "M") {
        entries.push({ status: tokens[index], path: tokens[index + 1] });
      }
    }
  } else {
    for (const line of text.split(/\r?\n/)) {
      const match = /^([AM])(?:\s+|\t)(.+)$/.exec(line);
      if (match) entries.push({ status: match[1], path: match[2] });
    }
  }
  return entries;
}

if (changesFile) {
  let content;
  try {
    content = readFileSync(changesFile, "utf8");
  } catch (error) {
    errors.push(`GATE_CHANGES_READ_ERROR: ${error.code ?? "UNKNOWN"}`);
    content = "";
  }
  for (const { status, path: raw } of changedEntries(content)) {
    const rel = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (isAbsolute(rel) || rel.split("/").includes("..")) {
      errors.push(`GATE_PATH_OUT_OF_BOUNDS: ${rel}`);
      continue;
    }
    const abs = safeFile(rel);
    if (rel && !abs && existsSync(resolve(root, rel))) {
      errors.push(`GATE_PATH_OUT_OF_BOUNDS: ${rel}`);
      continue;
    }
    const ext = extensionOf(rel);
    if (status === "A" && untypedExtensions.has(ext) && isCoreSource(rel)) {
      errors.push(`${rel}: new untyped JS business file in a core source directory; use TypeScript.`);
    }
    if (status === "A" && thirdLanguageExtensions.has(ext) && !(abs && hasDeclaredReason(rel, abs))) {
      errors.push(`${rel}: new third-language script requires a declared reason header (# reason: ...).`);
    }
    if ((rel === "SKILL.md" || rel.endsWith("/SKILL.md")) && abs && /[^\x00-\x7F]/.test(readText(abs))) {
      errors.push(`${rel}: machine-read SKILL.md must be English-only.`);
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
