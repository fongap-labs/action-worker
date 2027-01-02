import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { composeAgentPrompt } from "../scripts/build-agent-prompt.ts";
import {
  commonAgentRules,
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
    const content = await readFile(skill.path, "utf8");
    assert.ok([...content].every((character) => character.charCodeAt(0) <= 127), `${skill.path} must be English-only`);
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
    "skills/test-driven-development/SKILL.md": ["horizontal slicing", "tautologies", "Red before green", "## Sources"],
    "skills/bug-fix/SKILL.md": [
      "## 1. Redact first",
      "<REDACTED>",
      "command that fails for the reported symptom",
      "falsifiable hypotheses",
      "[DEBUG-a4f2]",
      "## Sources",
    ],
    "skills/pr-review/SKILL.md": ["## 2. Two review dimensions", "Do not rank findings across dimensions", "## Sources"],
    "skills/change-impact/SKILL.md": [
      "## 5. Record reversibility and scope",
      "ONE_WAY",
      "TWO_WAY",
      "## Sources",
    ],
    "skills/writing-for-agents/SKILL.md": ["## 1. Pointers", "## 3. Steps and completion criteria", "## Sources"],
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
    "## 8. Resolve repository rule conflicts",
    "A task request is not evidence that a mandatory platform gate passed.",
    "Changes to governance follow the governance rule's own authorized review process.",
  ]) {
    assert.ok(execution.includes(value), `agent-execution missing: ${value}`);
  }

  assert.ok(execution.includes("policies/rulesets.json"));
  assert.ok(execution.includes("policies/gate-contract.json"));
  assert.ok(execution.includes("actual instruction hierarchy supplied by the environment"));
  assert.doesNotMatch(execution, /`dev`|`main` only|only for Beta/);

  const minimality = await readFile("skills/code-minimality/SKILL.md", "utf8");
  for (const value of ["## 8. Complexity check", "retaining the safeguards in section 6"]) {
    assert.ok(minimality.includes(value), `code-minimality missing: ${value}`);
  }

  const delegation = await readFile("skills/multi-agent-delegation/SKILL.md", "utf8");
  const delegationSkill = parseFrontmatter(delegation, "skills/multi-agent-delegation/SKILL.md");
  assert.equal(delegationSkill.domain, "coding");
  assert.deepEqual(delegationSkill.operations, ["task"]);
  for (const value of [
    "Two agents must not edit the same file concurrently.",
    "Stopping bound:",
    "never provide central secrets",
    "An agent report is not proof that a gate passed.",
  ]) {
    assert.ok(delegation.includes(value), `multi-agent-delegation missing: ${value}`);
  }
});

test("composeAgentPrompt concatenates governance policy and skill files", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-test-"));
  try {
    await writeFile(
      join(tmpRoot, "AGENTS.md"),
      "# Agent Guide\n\n## General Rules\n\nFollow these rules.\n\n## Branch Rules\n\n- Follow branch policy.\n\n## Repository Rules\n\nLocal context only."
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

test("central agent rules are available to task prompts", async () => {
  const central = await readFile("AGENTS.md", "utf8");
  assert.doesNotThrow(() => commonAgentRules(central));
});

test("task prompt loads central common rules and only target repository context", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-target-"));
  const target = join(tmpRoot, "target");
  const central =
    "# Agent Guide\n\n## General Rules\n\nCurrent common.\n\n## Branch Rules\n\n- Central branch policy.\n\n## Repository Rules\n\nControl only.";
  const policy = {};
  try {
    await mkdir(target);
    await writeFile(join(tmpRoot, "AGENTS.md"), central);
    await writeFile(join(target, "AGENTS.md"), "# Agent Guide\n## Repository Rules\nProduct rules.");
    const context = { root: target, repository: "fongap-labs/action-worker", policy };
    const prompt = await composeAgentPrompt(tmpRoot, [], context);
    assert.match(prompt, /Current common/);
    assert.equal(prompt.split("Product rules.").length, 2);
    assert.doesNotMatch(prompt, /Obsolete common|Control only/);

    await writeFile(join(target, "AGENTS.md"), "# AGENTS\nUpdated product constraints.");
    assert.match(await composeAgentPrompt(tmpRoot, [], context), /Updated product constraints/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("task prompt still loads legacy target AGENT_CONTEXT.md without leaking central context", async () => {
  const tmpRoot = await mkdtemp(join(tmpdir(), "prompt-legacy-"));
  const target = join(tmpRoot, "target");
  const central =
    "# Agent Guide\n\n## General Rules\n\nCurrent common.\n\n## Branch Rules\n\n- Central branch policy.\n\n## Repository Rules\n\nControl only.";
  try {
    await mkdir(target);
    await writeFile(join(tmpRoot, "AGENTS.md"), central);
    await writeFile(join(target, "AGENTS.md"), "# Agent Guide\nLocal rule.");
    await writeFile(join(target, "AGENT_CONTEXT.md"), "Product rules.");
    const context = { root: target, repository: "fongap-labs/action-worker", policy: {} };
    const prompt = await composeAgentPrompt(tmpRoot, [], context);
    assert.match(prompt, /Current common/);
    assert.equal(prompt.split("Product rules.").length, 2);
    assert.doesNotMatch(prompt, /Obsolete common|Control only/);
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
