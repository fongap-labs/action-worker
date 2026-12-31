import { readFile } from "node:fs/promises";
import { defaultBranch } from "./branch-publication-policy.ts";
import { CliError, handleError, isMain } from "./runtime-command.ts";

const commonHeading = "## General Rules\n";
const branchHeading = "## Branch Rules\n";
const repositoryHeading = "## Repository Rules\n";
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
  return ["# Central Agent Rules", "## General Rules", commonAgentRules(guide), "## Branch Rules", rules, ""].join(
    "\n\n"
  );
}

export function repositoryAgentRules(guide: string): string | undefined {
  const normalized = guide.replace(/\r\n/g, "\n");
  const branch = normalized.indexOf(branchHeading);
  const repository = normalized.indexOf(repositoryHeading);
  if (!normalized.startsWith("# Agent Guide\n") || branch < 0 || repository <= branch) {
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
  return `# Agent Guide\nCentral rules: https://github.com/fongap-labs/action-worker/blob/${stable}/AGENTS.md\nCentral rules win on conflict. Protected branches require PRs; report verification honestly and never leak credentials.\n\n${projectRules.trim()}\n`;
}

async function main(): Promise<void> {
  const [mode, repository = "", file = ""] = process.argv.slice(2);
  if (mode !== "render" || !repository || !file) {
    throw new CliError("Usage: generate-agent-guide.ts render OWNER/REPO PROJECT_RULES_FILE", 64);
  }
  const guide = await readFile(new URL("../AGENTS.md", import.meta.url), "utf8");
  const source = await readFile(file, "utf8");
  const rules = repositoryAgentRules(source) ?? source;
  process.stdout.write(renderAgentGuide(guide, repository, rules));
}

if (isMain(import.meta.url)) main().catch(handleError);
