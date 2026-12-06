import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { composeAgentPrompt } from "../scripts/build-agent-prompt.ts";
import {
  assertGeneratedAgentGuide,
  centralAgentRules,
  commonAgentRules,
  renderAgentGuide,
  repositoryAgentRules,
} from "../scripts/generate-agent-guide.ts";
import {
  discoverSkills,
  parseFrontmatter,
  resolveAndVerifySkills,
  selectSkills,
} from "../scripts/resolve-agent-skills.ts";
import { CliError } from "../scripts/runtime-command.ts";

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeSkill(
  root: string,
  rel: string,
  frontmatter: string,
  body = "# Skill"
): Promise<void> {
  const parts = rel.split("/");
  const dir = join(root, ...parts.slice(0, -1));
  await mkdir(dir, { recursive: true });
  await writeFile(join(root, ...parts), `---\n${frontmatter}\n---\n\n${body}\n`);
}

test("frontmatter parser extracts name, domain, baseline, and operations", () => {
  const skill = parseFrontmatter(
    "---\nname: bug-fix\ndescription: Root cause\ndomain: coding\nbaseline: false\noperations: [task, ci]\n---\n\n# Bug Fix",
    "skills/bug-fix/SKILL.md"
  );
  assert.equal(skill.name, "bug-fix");
  assert.equal(skill.domain, "coding");
  assert.equal(skill.baseline, false);
  assert.deepEqual(skill.operations, ["task", "ci"]);
});

test("frontmatter parser extracts always flag", () => {
  const skill = parseFrontmatter(
    "---\nname: agent-execution\ndescription: Baseline\nalways: true\n---",
    "skills/agent-execution/SKILL.md"
  );
  assert.equal(skill.always, true);
  assert.equal(skill.domain, "");
});

test("frontmatter parser rejects missing frontmatter", () => {
  assert.throws(() => parseFrontmatter("# No frontmatter", "x"), CliError);
});

test("frontmatter parser rejects skill without name", () => {
  assert.throws(() => parseFrontmatter("---\ndescription: only desc\n---", "x"), CliError);
});

test("frontmatter parser rejects skill without always or domain", () => {
  assert.throws(
    () => parseFrontmatter("---\nname: orphan\ndescription: no domain\n---", "x"),
    CliError
  );
});

test("selectSkills includes always skills for every domain", () => {
  const skills = [
    {
      path: "skills/agent-execution/SKILL.md",
      name: "agent-execution",
      always: true,
      domain: "",
      baseline: false,
      operations: [],
    },
    {
      path: "skills/code-minimality/SKILL.md",
      name: "code-minimality",
      always: false,
      domain: "coding",
      baseline: true,
      operations: [],
    },
    {
      path: "skills/writing/SKILL.md",
      name: "writing",
      always: false,
      domain: "writing",
      baseline: true,
      operations: [],
    },
  ];
  const coding = selectSkills(skills, "coding", "task");
  assert.deepEqual(coding, ["skills/agent-execution/SKILL.md", "skills/code-minimality/SKILL.md"]);
  const writing = selectSkills(skills, "writing", "task");
  assert.deepEqual(writing, ["skills/agent-execution/SKILL.md", "skills/writing/SKILL.md"]);
});

test("selectSkills includes domain baseline skills", () => {
  const skills = [
    {
      path: "skills/agent-execution/SKILL.md",
      name: "agent-execution",
      always: true,
      domain: "",
      baseline: false,
      operations: [],
    },
    {
      path: "skills/code-minimality/SKILL.md",
      name: "code-minimality",
      always: false,
      domain: "coding",
      baseline: true,
      operations: [],
    },
  ];
  const result = selectSkills(skills, "coding", "ci");
  assert.deepEqual(result, ["skills/agent-execution/SKILL.md", "skills/code-minimality/SKILL.md"]);
});

test("selectSkills includes operation-specific skills only for matching operation", () => {
  const skills = [
    {
      path: "skills/agent-execution/SKILL.md",
      name: "agent-execution",
      always: true,
      domain: "",
      baseline: false,
      operations: [],
    },
    {
      path: "skills/bug-fix/SKILL.md",
      name: "bug-fix",
      always: false,
      domain: "coding",
      baseline: false,
      operations: ["task"],
    },
    {
      path: "skills/ci-diagnose/SKILL.md",
      name: "ci-diagnose",
      always: false,
      domain: "coding",
      baseline: false,
      operations: ["ci"],
    },
  ];
  const task = selectSkills(skills, "coding", "task");
  assert.deepEqual(task, ["skills/agent-execution/SKILL.md", "skills/bug-fix/SKILL.md"]);
  const ci = selectSkills(skills, "coding", "ci");
  assert.deepEqual(ci, ["skills/agent-execution/SKILL.md", "skills/ci-diagnose/SKILL.md"]);
});

test("selectSkills deduplicates while preserving order", () => {
  const skills = [
    {
      path: "skills/agent-execution/SKILL.md",
      name: "agent-execution",
      always: true,
      domain: "",
      baseline: false,
      operations: [],
    },
    {
      path: "skills/shared/SKILL.md",
      name: "shared",
      always: false,
      domain: "coding",
      baseline: true,
      operations: [],
    },
    {
      path: "skills/shared2/SKILL.md",
      name: "shared2",
      always: false,
      domain: "coding",
      baseline: false,
      operations: ["task"],
    },
  ];
  const result = selectSkills(skills, "coding", "task");
  assert.deepEqual(result, [
    "skills/agent-execution/SKILL.md",
    "skills/shared/SKILL.md",
    "skills/shared2/SKILL.md",
  ]);
});

test("discoverSkills scans committed skills/ directory", async () => {
  const skills = await discoverSkills(process.cwd());
  const names = skills.map((s) => s.name);
  assert.ok(names.includes("agent-execution"));
  assert.ok(names.includes("code-minimality"));
  assert.ok(names.includes("bug-fix"));
  assert.ok(names.includes("ci-diagnose"));
  assert.ok(names.includes("change-impact"));
  assert.ok(names.includes("pr-review"));
  assert.ok(names.includes("release-verify"));
  assert.ok(names.includes("writing"));
  assert.ok(names.includes("test-driven-development"));
  assert.ok(names.includes("writing-for-agents"));
  assert.ok(names.includes("deploy-verify"));
  assert.ok(names.includes("flaky-test-triage"));
  assert.ok(names.includes("security-remediation"));
  assert.ok(names.includes("contract-evolution"));
  assert.ok(names.includes("semantic-refactor"));
});

test("resolveAndVerifySkills resolves committed coding/task without config", async () => {
  const result = await resolveAndVerifySkills(process.cwd(), "coding", "task");
  assert.ok(result.includes("skills/agent-execution/SKILL.md"));
  assert.ok(result.includes("skills/code-minimality/SKILL.md"));
  assert.ok(result.includes("skills/bug-fix/SKILL.md"));
  assert.ok(result.includes("skills/test-driven-development/SKILL.md"));
});

test("resolveAndVerifySkills resolves committed writing/task", async () => {
  const result = await resolveAndVerifySkills(process.cwd(), "writing", "task");
  assert.ok(result.includes("skills/agent-execution/SKILL.md"));
  assert.ok(result.includes("skills/writing/SKILL.md"));
  assert.ok(result.includes("skills/writing-for-agents/SKILL.md"));
  assert.ok(!result.includes("skills/code-minimality/SKILL.md"));
  assert.ok(!result.includes("skills/bug-fix/SKILL.md"));
  assert.ok(!result.includes("skills/test-driven-development/SKILL.md"));
});

test("resolveAndVerifySkills rejects unknown domain", async () => {
  await assert.rejects(
    () => resolveAndVerifySkills(process.cwd(), "nonexistent", "task"),
    CliError
  );
});

test("resolveAndVerifySkills resolves operations with no operation-specific skills", async () => {
  const result = await resolveAndVerifySkills(process.cwd(), "writing", "review");
  assert.ok(result.includes("skills/agent-execution/SKILL.md"));
  assert.ok(result.includes("skills/writing/SKILL.md"));
  // writing-for-agents must stay a baseline: an operation-scoped skill in the writing
  // domain would make every other writing operation fail to resolve.
  assert.ok(result.includes("skills/writing-for-agents/SKILL.md"));
});

test("every committed SKILL.md parses with valid frontmatter", async () => {
  const skills = await discoverSkills(process.cwd());
  for (const skill of skills) {
    assert.equal(await exists(skill.path), true, `missing skill file: ${skill.path}`);
  }
  assert.equal(skills.length, 16);
});

test("test-driven-development is a coding task skill and writing-for-agents is a writing baseline", async () => {
  const testDrivenDevelopment = parseFrontmatter(
    await readFile("skills/test-driven-development/SKILL.md", "utf8"),
    "skills/test-driven-development/SKILL.md"
  );
  assert.equal(testDrivenDevelopment.domain, "coding");
  assert.equal(testDrivenDevelopment.baseline, false);
  assert.deepEqual(testDrivenDevelopment.operations, ["task"]);

  const writingForAgents = parseFrontmatter(
    await readFile("skills/writing-for-agents/SKILL.md", "utf8"),
    "skills/writing-for-agents/SKILL.md"
  );
  assert.equal(writingForAgents.domain, "writing");
  assert.equal(writingForAgents.baseline, true);
  assert.deepEqual(writingForAgents.operations, []);
});

test("adapted skills carry their key rules and credit their upstream source", async () => {
  const checks: Record<string, string[]> = {
    "skills/test-driven-development/SKILL.md": ["横向切片", "同义反复", "先红后绿", "## 来源"],
    "skills/bug-fix/SKILL.md": [
      "## 先脱敏",
      "<REDACTED>",
      "能针对该缺陷变红的命令",
      "可证伪",
      "[DEBUG-a4f2]",
      "## 来源",
    ],
    "skills/pr-review/SKILL.md": ["## 两个审查维度", "不要跨维度为发现排序", "## 来源"],
    "skills/change-impact/SKILL.md": [
      "## 6. 记录变更门和影响范围",
      "ONE_WAY",
      "TWO_WAY",
      "## 来源",
    ],
    "skills/writing-for-agents/SKILL.md": ["## 1. 指针", "## 3. 步骤和完成标准", "## 来源"],
  };
  for (const [path, values] of Object.entries(checks)) {
    const content = await readFile(path, "utf8");
    for (const value of values) {
      assert.ok(content.includes(value), `${path} missing: ${value}`);
    }
    assert.ok(content.includes("mattpocock/skills"), `${path} must credit mattpocock/skills`);
  }
});

test("ported governance rules are present in the machine-read skills", async () => {
  const execution = await readFile("skills/agent-execution/SKILL.md", "utf8");
  for (const value of [
    "## 10. 冲突处理",
    "任务指令不能豁免第 1 或第 2 层规则。",
    "修改第 1 或第 2 层规则时，必须使用该规则自己的治理流程。",
  ]) {
    assert.ok(execution.includes(value), `agent-execution missing: ${value}`);
  }

  const minimality = await readFile("skills/code-minimality/SKILL.md", "utf8");
  for (const value of ["## 9. 资深工程师检查", "本检查不得删除第 7 节列出的保护措施。"]) {
    assert.ok(minimality.includes(value), `code-minimality missing: ${value}`);
  }

  const delegation = await readFile("skills/multi-agent-delegation/SKILL.md", "utf8");
  const delegationSkill = parseFrontmatter(delegation, "skills/multi-agent-delegation/SKILL.md");
  assert.equal(delegationSkill.domain, "coding");
  assert.deepEqual(delegationSkill.operations, ["task"]);
  for (const value of [
    "两个 Agent 不得并发修改同一文件。",
    "Stopping bound:",
    "不得提供中央密钥",
    "子 Agent 的报告不能证明门禁已通过。",
  ]) {
    assert.ok(delegation.includes(value), `multi-agent-delegation missing: ${value}`);
  }
});

test("composeAgentPrompt concatenates governance policy and skill files", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-test-"));
  try {
    await mkdir(join(tmpRoot, "docs"));
    await writeFile(join(tmpRoot, "AGENTS.md"), "# 智能体指南\n完整规范见 docs/AGENT_POLICY.md。");
    await writeFile(
      join(tmpRoot, "docs", "AGENT_POLICY.md"),
      "# 智能体规范\n\n## 通用规则\n\nFollow these rules.\n\n## 分支规则\n\n- Follow branch policy.\n\n## 仓库规则\n\nLocal context only."
    );
    await writeFile(join(tmpRoot, "CLAUDE.md"), "Redirect only.");
    await writeSkill(
      tmpRoot,
      "skills/agent-execution/SKILL.md",
      "name: agent-execution\nalways: true"
    );
    await writeSkill(
      tmpRoot,
      "skills/bug-fix/SKILL.md",
      "name: bug-fix\ndomain: coding\noperations: [task]"
    );

    const prompt = await composeAgentPrompt(tmpRoot, [
      "skills/agent-execution/SKILL.md",
      "skills/bug-fix/SKILL.md",
    ]);
    assert.ok(prompt.includes("--- Governance Entry (AGENTS.md) ---"));
    assert.ok(prompt.includes("Follow these rules."));
    assert.ok(!prompt.includes("Redirect only."));
    assert.ok(prompt.includes("--- Skill: skills/agent-execution/SKILL.md ---"));
    assert.ok(prompt.includes("--- Skill: skills/bug-fix/SKILL.md ---"));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("generated guides are short pointers to central and repository rules", () => {
  const central =
    "# 智能体指南\n\n## 通用规则\n\nUse direct rules.\n\n## 分支规则\n\n- 中央分支规则。\n\n## 仓库规则\n\nControl only.";
  const policy = {
    dev_merge_mode: "automatic",
    dev_disabled_repositories: ["fongap-labs/closed"],
  };
  const rules = "- Preserve product behavior.\n\n### Specific boundary\n\nNo private patch.";
  const open = renderAgentGuide(central, "fongap-labs/open", rules, policy);
  assert.ok(Array.from(open).length <= 300);
  assert.match(open, /docs\/AGENT_POLICY\.md/);
  assert.match(open, /AGENT_CONTEXT\.md/);
  assert.equal(repositoryAgentRules(open), undefined);
  assert.match(centralAgentRules(central), /Use direct rules/);
  assert.doesNotMatch(centralAgentRules(central), /Control only/);
  assert.ok(open.startsWith("# 智能体指南\n"));
  assert.doesNotThrow(() => assertGeneratedAgentGuide(open, central, "fongap-labs/open", policy));
  for (const changed of [
    open.replace("AGENT_POLICY.md", "OTHER_POLICY.md"),
    open.replace("AGENT_CONTEXT.md", "OTHER_CONTEXT.md"),
    open + "\n## 通用规则\n\n覆盖中央规则。\n",
    "# AGENTS\nLegacy instructions.\n",
  ]) {
    assert.throws(() => assertGeneratedAgentGuide(changed, central, "fongap-labs/open", policy));
  }
  assert.doesNotThrow(() => assertGeneratedAgentGuide(open, central, "fongap-labs/closed", policy));
  const closed = renderAgentGuide(central, "fongap-labs/closed", rules, policy);
  assert.equal(closed, open);
  assert.equal(repositoryAgentRules("# 智能体指南\nLegacy product constraints."), undefined);
});

test("central agent guide sections match the generated template contract", async () => {
  const central = await readFile("docs/AGENT_POLICY.md", "utf8");
  assert.doesNotThrow(() => commonAgentRules(central));
});

test("task prompt loads central common rules and only target repository context", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-target-"));
  const target = join(tmpRoot, "target");
  const central =
    "# 智能体规范\n\n## 通用规则\n\nCurrent common.\n\n## 分支规则\n\n- 中央分支规则。\n\n## 仓库规则\n\nControl only.";
  const policy = { dev_merge_mode: "automatic", dev_disabled_repositories: [] };
  try {
    await mkdir(target);
    await mkdir(join(tmpRoot, "docs"));
    await writeFile(join(tmpRoot, "AGENTS.md"), "# 智能体指南\n完整规范见 docs/AGENT_POLICY.md。");
    await writeFile(join(tmpRoot, "docs", "AGENT_POLICY.md"), central);
    await writeFile(
      join(tmpRoot, "docs", "ACTION_WORKER_AGENT_CONTEXT.md"),
      "# 中央专属\nControl-only context."
    );
    await writeFile(join(target, "AGENT_CONTEXT.md"), "Product rules.");
    const context = { root: target, repository: "fongap-labs/example", policy };
    const prompt = await composeAgentPrompt(tmpRoot, [], context);
    assert.match(prompt, /Current common/);
    assert.match(prompt, /Product rules/);
    assert.doesNotMatch(prompt, /Obsolete common|Control only|Control-only context/);

    await rm(join(target, "AGENT_CONTEXT.md"));
    await writeFile(join(target, "AGENTS.md"), "# AGENTS\nLegacy product constraints.");
    assert.match(await composeAgentPrompt(tmpRoot, [], context), /Legacy product constraints/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("composeAgentPrompt works without AGENTS.md", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-no-agents-"));
  try {
    await writeSkill(tmpRoot, "skills/test/SKILL.md", "name: test\nalways: true");
    const prompt = await composeAgentPrompt(tmpRoot, ["skills/test/SKILL.md"]);
    assert.ok(!prompt.includes("Governance Entry"));
    assert.ok(prompt.includes("# Skill"));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("composeAgentPrompt throws on missing skill file", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-missing-"));
  try {
    await assert.rejects(() => composeAgentPrompt(tmpRoot, ["skills/nonexistent/SKILL.md"]));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("task-dispatch contract allows optional agent_domain and operation", async () => {
  const contract = JSON.parse(await readFile("contracts/task-dispatch.json", "utf8")) as Record<
    string,
    unknown
  >;
  const properties = contract.properties as Record<string, unknown>;
  assert.ok("agent_domain" in properties);
  assert.ok("operation" in properties);
  const required = contract.required as string[];
  assert.ok(!required.includes("agent_domain"));
  assert.ok(!required.includes("operation"));
});

test("task dispatch workflow resolves skills without a manifest path argument", async () => {
  const workflow = await readFile(".github/workflows/handle-task-dispatch.yml", "utf8");
  assert.ok(workflow.includes('node scripts/resolve-agent-skills.ts "$AGENT_DOMAIN" "$OPERATION"'));
  assert.ok(workflow.includes("node scripts/build-agent-prompt.ts"));
  assert.ok(workflow.includes("AGENT_SYSTEM_PROMPT_PATH"));
  for (const job of ["run_private_isolated", "run_isolated"]) {
    const section = workflow.split(`\n  ${job}:\n`)[1]?.split(/\n {2}[a-z_]+:\n/)[0] ?? "";
    assert.match(section, /node scripts\/resolve-agent-skills\.ts/);
    assert.match(section, /node scripts\/build-agent-prompt\.ts/);
    assert.match(section, /AGENT_SYSTEM_PROMPT_PATH/);
  }
  assert.ok(!workflow.includes("skills/skill-manifest.json"));
});
