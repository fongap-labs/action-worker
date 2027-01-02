import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/check-repository-root.mjs", import.meta.url));
const centralText = "# Agent Guide\nTarget stack is Rust + TypeScript.\n";
const conflictNotice = '> **<span style="color:red">CONFLICT: No rule here may conflict with root AGENTS.md; any conflict requires manual confirmation and must be annotated here in bold red before resolution.</span>**\n';
const valid = {
  "AGENTS.md": centralText,
  "CLAUDE.md": "Follow [AGENTS.md](AGENTS.md).",
  "docs/PROJECT_POLICY.md": `# Project Policy\n${conflictNotice}\nRepository-specific rules.\n`,
};
const central = {
  ...valid,
  "policies/gate-contract.json": "{}",
};

/**
 * @param {Record<string, string>} files
 * @param {number} expected
 * @param {RegExp} [message]
 * @param {string[]} [changedLines]
 * @param {{ git?: boolean, untracked?: string }} [capacity]
 */
function check(files, expected, message, changedLines, capacity) {
  const root = mkdtempSync(join(tmpdir(), "root-rules-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      if (name.includes("/")) {
        mkdirSync(join(root, name.slice(0, name.lastIndexOf("/"))), { recursive: true });
      }
      writeFileSync(join(root, name), content);
    }
    const centralFile = join(root, ".central-agents.md");
    writeFileSync(centralFile, centralText);
    const args = [script, "--central-agents", centralFile];
    if (changedLines) {
      const changesFile = join(root, ".changed-files");
      writeFileSync(changesFile, changedLines.join("\n") + "\n");
      args.push("--changes", changesFile);
    }
    if (capacity) {
      args.push("--source-capacity");
      if (capacity.git !== false) {
        for (const gitArgs of [
          ["init", "-q"], ["add", "--all"],
          ["-c", "user.name=Capacity Test", "-c", "user.email=capacity@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"],
        ]) {
          const git = spawnSync("git", gitArgs, { cwd: root, encoding: "utf8" });
          assert.equal(git.status, 0, git.stderr);
        }
      }
      if (capacity.untracked) writeFileSync(join(root, "untracked-cache.bin"), capacity.untracked);
    }
    const result = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, expected, result.stderr);
    if (message) assert.match(result.stderr, message);
    else assert.match(result.stdout, /Repository root rules passed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("root without a package manager passes", () => check(valid, 0));
test("npm lockfile alone passes", () => check({ ...valid, "package-lock.json": "{}" }, 0));
test("pnpm lockfile alone passes", () => check({ ...valid, "pnpm-lock.yaml": "" }, 0));
test("Claude include points to AGENTS.md", () =>
  check({ ...valid, "CLAUDE.md": "@AGENTS.md\r\n" }, 0));
test("approved plain-text Claude redirect passes", () =>
  check({ ...valid, "CLAUDE.md": "Read and follow [AGENTS.md](AGENTS.md) as the single source of agent rules; read it in full before modifying any code or document." }, 0));
test("root AGENT_CONTEXT.md is rejected", () =>
  check({ ...valid, "AGENT_CONTEXT.md": "Old rules" }, 1, /merge its rules into AGENTS.md/));
test("missing AGENTS.md is rejected", () =>
  check({ "CLAUDE.md": valid["CLAUDE.md"] }, 1, /Missing regular root file: AGENTS.md/));
test("missing CLAUDE.md is rejected", () =>
  check({ "AGENTS.md": valid["AGENTS.md"] }, 1, /Missing regular root file: CLAUDE.md/));
test("wrong Claude link is rejected", () =>
  check({ ...valid, "CLAUDE.md": "[AGENTS.md](https://example.invalid/AGENTS.md)" }, 1, /must point to root AGENTS.md/));
test("mixed root lockfiles are rejected", () =>
  check({ ...valid, "pnpm-lock.yaml": "", "package-lock.json": "{}" }, 1, /Mixed npm and pnpm lockfiles/));
test("nested files do not trigger root rules", () =>
  check({ ...valid, "pnpm-lock.yaml": "", "tools/package-lock.json": "{}", "docs/AGENT_CONTEXT.md": "Local" }, 0));
test("central AGENTS.md without the Rust + TypeScript boundary is rejected", () =>
  check({ ...central, "AGENTS.md": "# Agent Guide\nRules." }, 1, /Central AGENTS\.md must declare the Rust \+ TypeScript architecture boundary/));
test("retired AGENT_POLICY.md is rejected", () =>
  check({ ...valid, "docs/AGENT_POLICY.md": "# Retired" }, 1, /AGENT_POLICY\.md is retired/));
test("downstream AGENTS.md differing from central content is rejected", () =>
  check({ ...valid, "AGENTS.md": "# Agent Guide\nLocal rule." }, 1, /must match central Action Worker AGENTS\.md exactly/));
test("downstream AGENTS.md differing only in line endings passes", () =>
  check({ ...valid, "AGENTS.md": centralText.replace(/\n/g, "\r\n") }, 0));
test("packageManager mismatch is rejected", () =>
  check({ ...valid, "package.json": '{"packageManager":"pnpm@10.0.0"}', "package-lock.json": "{}" }, 1, /pnpm repository must not contain package-lock\.json/));
test("SKILL.md with disable-model-invocation requires OpenAI policy", () =>
  check({ ...valid, "skills/demo/SKILL.md": "---\nname: demo\ndisable-model-invocation: true\n---\n" }, 1, /policy\.allow_implicit_invocation: false/));
test("SKILL.md with matching OpenAI policy passes", () =>
  check({
    ...valid,
    "skills/demo/SKILL.md": "---\nname: demo\ndisable-model-invocation: true\n---\n",
    "skills/demo/agents/openai.yaml": "policy:\n  allow_implicit_invocation: false\n",
  }, 0));
test("new untyped JS in core source is rejected", () =>
  check(valid, 1, /new untyped JS business file/, ["A\tscripts/new-tool.mjs"]));
test("new third-language script without a declared reason is rejected", () =>
  check(valid, 1, /declared reason header/, ["A\tscripts/new-tool.sh"]));
test("new third-language script with a declared reason passes", () =>
  check({ ...valid, "scripts/adapter.sh": "# reason: Windows native signing adapter\n" }, 0, undefined, ["A\tscripts/adapter.sh"]));
test("whitelisted config and mirror changes are not rejected", () =>
  check(valid, 0, undefined, ["A\tscripts/eslint.config.mjs", "A\tengine/dsh/tool.mjs"]));

/**
 * @param {string} raw
 * @param {number} expected
 * @param {RegExp} [message]
 * @param {Record<string, string>} [files]
 */
function checkRawChanges(raw, expected, message, files = valid) {
  const root = mkdtempSync(join(tmpdir(), "root-changes-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      if (name.includes("/")) mkdirSync(join(root, name.slice(0, name.lastIndexOf("/"))), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    const changes = join(root, "changes.txt");
    writeFileSync(changes, raw);
    const centralFile = join(root, ".central-agents.md");
    writeFileSync(centralFile, centralText);
    const result = spawnSync(process.execPath, [script, "--central-agents", centralFile, "--changes", changes], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, expected, result.stderr);
    if (message) assert.match(result.stderr, message);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("NUL-delimited git diff -z records are parsed", () =>
  checkRawChanges("A\0scripts/新增工具.mjs\0", 1, /new untyped JS business file/));
test("parent-directory traversal is rejected", () =>
  checkRawChanges("A\0../outside.mjs\0", 1, /GATE_PATH_OUT_OF_BOUNDS/));
test("commented policy does not satisfy disable-model-invocation", () =>
  check({ ...valid, "skills/demo/SKILL.md": "---\nname: demo\ndisable-model-invocation: true\n---\n",
    "skills/demo/agents/openai.yaml": "# policy:\n#   allow_implicit_invocation: false\n" },
  1, /policy\.allow_implicit_invocation: false/));
test("allow_implicit_invocation outside policy block is rejected", () =>
  check({ ...valid, "skills/demo/SKILL.md": "---\nname: demo\ndisable-model-invocation: true\n---\n",
    "skills/demo/agents/openai.yaml": "allow_implicit_invocation: false\npolicy:\n  other: true\n" },
  1, /policy\.allow_implicit_invocation: false/));
test("non-English AGENTS.md or CLAUDE.md is rejected", () => {
  check({ ...valid, "AGENTS.md": "# 智能体指南\nRust + TypeScript" }, 1, /AGENTS\.md must be English-only/);
  check({ ...valid, "CLAUDE.md": "请阅读 [AGENTS.md](AGENTS.md)" }, 1, /CLAUDE\.md must be English-only/);
});
test("changed non-English SKILL.md is rejected", () =>
  check({ ...valid, "skills/demo/SKILL.md": "---\nname: demo\n---\n中文说明" }, 1,
    /machine-read SKILL\.md must be English-only/, ["M\tskills/demo/SKILL.md"]));
test("missing docs/PROJECT_POLICY.md is rejected", () => {
  /** @type {Record<string, string>} */
  const files = { ...valid };
  delete files["docs/PROJECT_POLICY.md"];
  check(files, 1, /Missing regular file: docs\/PROJECT_POLICY\.md/);
});
test("non-English docs/PROJECT_POLICY.md is rejected", () =>
  check({ ...valid, "docs/PROJECT_POLICY.md": "# 项目规则\n专属约束" }, 1,
    /docs\/PROJECT_POLICY\.md must be English-only/));
test("docs/PROJECT_POLICY.md without bold red conflict notice is rejected", () =>
  check({ ...valid, "docs/PROJECT_POLICY.md": "# Project Policy\nLocal rules only.\n" }, 1,
    /bold red conflict\/manual-confirmation notice/));

const MiB = 1024 * 1024;

test("source capacity accepts tracked files at the limit and ignores untracked caches", () =>
  check({ ...central, "boundary.txt": "x".repeat(MiB) }, 0, undefined, undefined,
    { untracked: "x".repeat(2 * MiB) }));
test("source capacity rejects a single committed file above one MiB", () =>
  check({ ...central, "oversized cache.bin": "x".repeat(MiB + 1) }, 1,
    /SOURCE_FILE_CAPACITY.*oversized cache\.bin/, undefined, {}));
test("source capacity rejects tracked total above fifteen MiB even with deduplicated Git blobs", () => {
  /** @type {Record<string, string>} */
  const files = { ...central };
  for (let i = 0; i < 15; i++) files[`fixture-${i}.txt`] = "x".repeat(MiB);
  check(files, 1, /SOURCE_TREE_CAPACITY/, undefined, {});
});
test("source capacity fails closed without a verified Git tree", () =>
  check(central, 1, /SOURCE_CAPACITY_READ_ERROR/, undefined, { git: false }));
test("source capacity does not impose an Action Worker limit on ordinary downstream checks", () =>
  check({ ...valid, "large-product-asset.bin": "x".repeat(MiB + 1) }, 0));
