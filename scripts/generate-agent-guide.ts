import { readFile } from "node:fs/promises";
import { defaultBranch } from "./branch-publication-policy.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const commonHeading = "## 通用规则\n";
const branchHeading = "## 分支规则\n";
const repositoryHeading = "## 仓库规则\n";
const repositoryPattern = /^fongap-labs\/[A-Za-z0-9_.-]+$/;

export function commonAgentRules(guide: string): string {
  const normalized = guide.replace(/\r\n/g, "\n");
  const common = normalized.indexOf(commonHeading);
  const branch = normalized.indexOf(branchHeading);
  const repository = normalized.indexOf(repositoryHeading);
  if (common < 0 || branch <= common || repository <= branch) {
    throw new CliError("Central agent guide sections are invalid.", 65);
  }
  const rules = normalized.slice(common + commonHeading.length, branch).trim();
  if (!rules) throw new CliError("Central common agent rules are empty.", 65);
  return rules;
}

export function centralAgentRules(guide: string): string {
  const normalized = guide.replace(/\r\n/g, "\n");
  const branch = normalized.indexOf(branchHeading);
  const repository = normalized.indexOf(repositoryHeading);
  if (branch < 0 || repository <= branch) {
    throw new CliError("Central branch rules are invalid.", 65);
  }
  const rules = normalized.slice(branch + branchHeading.length, repository).trim();
  if (!rules) throw new CliError("Central branch rules are empty.", 65);
  return ["# 中央智能体规范", "## 通用规则", commonAgentRules(guide), "## 分支规则", rules, ""].join(
    "\n\n"
  );
}

export function repositoryAgentRules(guide: string): string | undefined {
  const normalized = guide.replace(/\r\n/g, "\n");
  const branch = normalized.indexOf(branchHeading);
  const repository = normalized.indexOf(repositoryHeading);
  if (!normalized.startsWith("# 智能体指南\n") || branch < 0 || repository <= branch) {
    return undefined;
  }
  return normalized.slice(repository + repositoryHeading.length).trim() || undefined;
}

export function renderAgentGuide(
  centralGuide: string,
  repository: string,
  projectRules: string
): string {
  if (!repositoryPattern.test(repository) || !projectRules.trim()) {
    throw new CliError("Repository identity and project rules are required.", 65);
  }
  commonAgentRules(centralGuide);
  const stable = defaultBranch("fongap-labs/action-worker");
  return `# 智能体指南\n请先阅读中央规范：https://github.com/fongap-labs/action-worker/blob/${stable}/docs/AGENT_POLICY.md\n冲突以中央规范为准。保护分支走 PR；验证后如实报告，禁止泄露凭据。\n\n${projectRules.trim()}\n`;
}

async function main(): Promise<void> {
  const [mode, repository = "", file = ""] = process.argv.slice(2);
  if (mode !== "render" || !repository || !file) {
    throw new CliError("Usage: generate-agent-guide.ts render OWNER/REPO PROJECT_RULES_FILE", 64);
  }
  const guide = await readFile(new URL("../docs/AGENT_POLICY.md", import.meta.url), "utf8");
  const source = await readFile(file, "utf8");
  const rules = repositoryAgentRules(source) ?? source;
  process.stdout.write(renderAgentGuide(guide, repository, rules));
}

if (isMain(import.meta.url)) main().catch(handleError);
