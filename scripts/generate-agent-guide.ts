import { readFile } from "node:fs/promises";
import { isDevEnabled, readBranchPolicy } from "./branch-publication-policy.ts";
import {
  decodeGithubContent,
  GithubReader,
  getGithubJsonIfExists,
  getJsonString,
  isJsonRecord,
} from "./github-api.ts";
import { hasRepositoryCapability, readRepositoryPolicyText } from "./repository-policy.ts";
import {
  appendLines,
  CliError,
  handleError,
  isMain,
  runCommand,
  runText,
} from "./runtime-command.ts";
import { type InventoryRepo, readInstallationInventory } from "./security-coverage-audit.ts";

const commonHeading = "## 通用规则\n";
const branchHeading = "## 分支规则\n";
const repositoryHeading = "## 仓库规则\n";
const agentGuideHeading = "# 智能体指南";
const repositoryPattern = /^fongap-labs\/[A-Za-z0-9_.-]+$/;
const shaPattern = /^[a-f0-9]{40}$/;

export function commonAgentRules(guide: string): string {
  const normalized = guide.replace(/\r\n/g, "\n");
  const common = normalized.indexOf(commonHeading);
  const branch = normalized.indexOf(branchHeading);
  const repository = normalized.indexOf(repositoryHeading);
  if (
    common < 0 ||
    branch <= common ||
    repository <= branch ||
    normalized.indexOf(commonHeading, common + commonHeading.length) >= 0 ||
    normalized.indexOf(branchHeading, branch + branchHeading.length) >= 0 ||
    normalized.indexOf(repositoryHeading, repository + repositoryHeading.length) >= 0
  ) {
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
  return [
    "# 中央智能体规范",
    "## 通用规则",
    commonAgentRules(guide),
    "## 分支规则",
    rules,
    "",
  ].join("\n\n");
}

export function repositoryAgentRules(guide: string): string | undefined {
  const normalized = guide.replace(/\r\n/g, "\n");
  const common = normalized.indexOf(commonHeading);
  const branch = normalized.indexOf(branchHeading);
  const repository = normalized.indexOf(repositoryHeading);
  if (
    !normalized.startsWith("# 智能体指南\n") ||
    common < 0 ||
    branch <= common ||
    repository <= branch ||
    normalized.indexOf(repositoryHeading, repository + repositoryHeading.length) >= 0
  ) {
    return undefined;
  }
  return normalized.slice(repository + repositoryHeading.length).trim() || undefined;
}

export function agentGuideCharacterCount(guide: string): number {
  return Array.from(guide).length;
}

const agentGuideCharacterLimit = 300;
const downstreamAgentGuide =
  "# 智能体指南\n" +
  "请先阅读中央规范：https://github.com/fongap-labs/action-worker/blob/main/docs/AGENT_POLICY.md\n" +
  "再阅读本仓库 AGENT_CONTEXT.md；冲突以中央规范为准。保护分支走 PR；接口、注释及日志用英文，维护文档用简体中文；验证后如实报告，禁止泄露凭据。\n";

export function renderAgentGuide(
  centralGuide: string,
  repository: string,
  projectRules: string,
  policy: unknown
): string {
  if (!repositoryPattern.test(repository) || !projectRules.trim()) {
    throw new CliError("Repository identity and explicit project rules are required.", 65);
  }
  commonAgentRules(centralGuide);
  isDevEnabled(policy, repository);
  if (agentGuideCharacterCount(downstreamAgentGuide) > agentGuideCharacterLimit) {
    throw new CliError("Generated AGENTS.md exceeds the character limit.", 65);
  }
  return downstreamAgentGuide;
}

export function assertGeneratedAgentGuide(
  guide: string,
  centralGuide: string,
  repository: string,
  policy: unknown
): void {
  if (
    agentGuideCharacterCount(guide) > agentGuideCharacterLimit ||
    guide !== renderAgentGuide(centralGuide, repository, "AGENT_CONTEXT.md", policy)
  ) {
    throw new CliError("AGENTS.md must be the compact centrally generated entrypoint.", 65);
  }
}

export async function validateAgentGuideChange(
  repository: string,
  base: string,
  head: string,
  root: string,
  centralGuide: string,
  policy: unknown
): Promise<void> {
  if (!repositoryPattern.test(repository) || !shaPattern.test(base) || !shaPattern.test(head)) {
    throw new CliError("Invalid agent guide change identity.", 65);
  }
  if (repository === "fongap-labs/action-worker") return;
  const changed = await runText(
    "git",
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--name-only",
      base,
      head,
      "--",
      "AGENTS.md",
    ],
    { cwd: root }
  );
  if (!changed) return;
  const entry = await runText("git", ["ls-tree", head, "--", "AGENTS.md"], { cwd: root });
  if (!/^100644 blob [a-f0-9]{40}\tAGENTS\.md$/.test(entry)) {
    throw new CliError("AGENTS.md must remain a regular tracked file.", 65);
  }
  const guide = (await runCommand("git", ["show", head + ":AGENTS.md"], { cwd: root })).toString(
    "utf8"
  );
  assertGeneratedAgentGuide(guide, centralGuide, repository, policy);
  const contextEntry = await runText("git", ["ls-tree", head, "--", "AGENT_CONTEXT.md"], {
    cwd: root,
  });
  if (!/^100644 blob [a-f0-9]{40}\tAGENT_CONTEXT\.md$/.test(contextEntry)) {
    throw new CliError("AGENT_CONTEXT.md must preserve repository-specific rules.", 65);
  }
  const context = (
    await runCommand("git", ["show", head + ":AGENT_CONTEXT.md"], { cwd: root })
  ).toString("utf8");
  if (!context.trim()) throw new CliError("AGENT_CONTEXT.md cannot be empty.", 65);
}

type AuditState = "current" | "drifted" | "migration" | "missing" | "absent" | "incomplete";

export async function auditAgentGuides(
  reader: Pick<GithubReader, "get">,
  inventory: readonly InventoryRepo[],
  controlRepository: string,
  centralGuide: string,
  branchPolicy: unknown,
  accessPolicy: unknown
): Promise<Record<AuditState, number>> {
  const counts = { current: 0, drifted: 0, migration: 0, missing: 0, absent: 0, incomplete: 0 };
  for (const item of inventory) {
    const repository = item.full_name;
    if (
      item.archived ||
      item.disabled ||
      repository === controlRepository ||
      !repositoryPattern.test(repository) ||
      !hasRepositoryCapability(repository, accessPolicy, "pr")
    ) {
      continue;
    }
    if (item.default_branch !== "main") {
      counts.incomplete++;
      continue;
    }
    for (const branch of ["main", "dev", "next"]) {
      let state: AuditState = "incomplete";
      try {
        const prefix = "repos/" + repository;
        const path = prefix + "/branches/" + branch;
        const snapshot = await getGithubJsonIfExists(path, (key) => reader.get(key));
        if (snapshot === undefined && branch !== "main") {
          counts.absent++;
          continue;
        }
        const sha = isJsonRecord(snapshot) ? getJsonString(snapshot.commit, "sha") : "";
        if (!shaPattern.test(sha)) throw new Error("Invalid branch identity.");
        const tree = await reader.get(prefix + "/git/trees/" + sha);
        if (!isJsonRecord(tree) || tree.truncated !== false || !Array.isArray(tree.tree)) {
          throw new Error("Incomplete root tree.");
        }
        const entry = tree.tree.find((value) => isJsonRecord(value) && value.path === "AGENTS.md");
        const contextEntry = tree.tree.find(
          (value) => isJsonRecord(value) && value.path === "AGENT_CONTEXT.md"
        );
        if (entry === undefined) {
          state = "missing";
        } else if (contextEntry === undefined) {
          state = "migration";
        } else {
          let guideContent = "";
          let contextContent = "";
          for (const [candidate, path] of [
            [entry, "AGENTS.md"],
            [contextEntry, "AGENT_CONTEXT.md"],
          ] as const) {
            if (
              !isJsonRecord(candidate) ||
              candidate.type !== "blob" ||
              candidate.mode !== "100644" ||
              typeof candidate.sha !== "string" ||
              !shaPattern.test(candidate.sha)
            ) {
              throw new Error("Invalid agent guide object.");
            }
            const content = decodeGithubContent(
              await reader.get(prefix + "/git/blobs/" + candidate.sha)
            );
            if (Buffer.byteLength(content) !== candidate.size) {
              throw new Error("Incomplete agent guide.");
            }
            if (path === "AGENTS.md") guideContent = content;
            else contextContent = content;
          }
          if (!contextContent.trim()) {
            state = "migration";
          } else if (
            guideContent ===
              renderAgentGuide(centralGuide, repository, contextContent, branchPolicy) &&
            agentGuideCharacterCount(guideContent) <= agentGuideCharacterLimit
          ) {
            state = "current";
          } else {
            state =
              agentGuideCharacterCount(guideContent) > agentGuideCharacterLimit &&
              repositoryAgentRules(guideContent) === undefined
                ? "migration"
                : "drifted";
          }
        }
        const latest = await reader.get(path);
        if (!isJsonRecord(latest) || getJsonString(latest.commit, "sha") !== sha) {
          state = "incomplete";
        }
      } catch {
        state = "incomplete";
      }
      counts[state]++;
    }
  }
  return counts;
}

async function main(): Promise<void> {
  const [mode, repository = "", file = ""] = process.argv.slice(2);
  const guide = await readFile(new URL("../docs/AGENT_POLICY.md", import.meta.url), "utf8");
  const policy = readBranchPolicy();
  if (mode === "render" && repository && file) {
    const source = await readFile(file, "utf8");
    const rules = repositoryAgentRules(source);
    if (
      rules === undefined &&
      (source.trimStart().startsWith("# AGENTS") ||
        source.trimStart().startsWith(agentGuideHeading))
    ) {
      throw new CliError("Migrate legacy repository rules explicitly before rendering.", 65);
    }
    process.stdout.write(renderAgentGuide(guide, repository, rules ?? source, policy));
    return;
  }
  if (mode !== "audit" || repository || file) {
    throw new CliError(
      "Usage: generate-agent-guide.ts render OWNER/REPO PROJECT_RULES_FILE | audit",
      64
    );
  }
  const token = process.env.AW_INVENTORY_TOKEN ?? "";
  const control = process.env.GITHUB_REPOSITORY ?? "";
  if (
    !token ||
    control !== "fongap-labs/action-worker" ||
    process.env.GITHUB_REF !== "refs/heads/main"
  ) {
    throw new CliError("Agent guide audit requires trusted main and a read token.", 77);
  }
  try {
    const reader = new GithubReader(process.env.GITHUB_API_URL ?? "https://api.github.com", token);
    const counts = await auditAgentGuides(
      reader,
      await readInstallationInventory(reader),
      control,
      guide,
      policy,
      JSON.parse(readRepositoryPolicyText())
    );
    console.log(JSON.stringify(counts));
    await appendLines(process.env.GITHUB_STEP_SUMMARY, [
      "## Agent guide coverage (read only)",
      "",
      ...Object.entries(counts).map(([state, count]) => state + ": " + count),
      "Only managed business branches are counted; private identities and contents withheld.",
    ]);
    if (counts.incomplete > 0) throw new Error("Incomplete audit.");
  } catch {
    throw new CliError("Agent guide audit incomplete; details withheld.", 75);
  }
}

if (isMain(import.meta.url)) {
  main().catch(handleError);
}
