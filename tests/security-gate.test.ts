import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { listChangeSet, pathsForStatuses } from "../scripts/detect-pr-context.ts";
import { runText } from "../scripts/runtime-command.ts";
import {
  collectSecurityViolations,
  shouldUseTrustedChangeSet,
  trustedAcmrPaths,
} from "../scripts/validate-security.ts";

const policyPath = resolve("policies/security.json");

async function git(root: string, args: readonly string[]): Promise<string> {
  return await runText("git", args, { cwd: root });
}

async function initRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "action-worker-security-"));
  await git(root, ["init", "-q"]);
  await git(root, ["config", "user.name", "Test"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await writeFile(join(root, "README.md"), "# Fixture\n", "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "base"]);
  return root;
}

test("security gate accepts ordinary source changes", async (context) => {
  const root = await initRepo();
  context.after(() => rm(root, { recursive: true, force: true }));
  const base = await git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, "README.md"), "# Fixture\n\nSafe change.\n", "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "safe"]);
  const head = await git(root, ["rev-parse", "HEAD"]);
  assert.deepEqual(await collectSecurityViolations(root, base, head, policyPath), []);
});

test("security gate rejects added credentials without echoing their value", async (context) => {
  const root = await initRepo();
  context.after(() => rm(root, { recursive: true, force: true }));
  const base = await git(root, ["rev-parse", "HEAD"]);
  const token = `ghp_${"A".repeat(24)}`;
  await writeFile(join(root, "config.txt"), `TOKEN=${token}\n`, "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "credential"]);
  const head = await git(root, ["rev-parse", "HEAD"]);
  const violations = await collectSecurityViolations(root, base, head, policyPath);
  assert.equal(
    violations.some((item) => item.rule === "github-token" && item.path === "config.txt"),
    true
  );
  assert.equal(JSON.stringify(violations).includes(token), false);
});

test("trusted change set reproduces the gate result without a second diff", async (context) => {
  const root = await initRepo();
  context.after(() => rm(root, { recursive: true, force: true }));
  const base = await git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, ".env"), "SAFE_PLACEHOLDER=value\n", "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "unsafe"]);
  const head = await git(root, ["rev-parse", "HEAD"]);

  const changeSet = await listChangeSet(base, head, root);
  const trusted = { acmr_paths: pathsForStatuses(changeSet, ["A", "C", "M", "R"]) };
  assert.deepEqual(trustedAcmrPaths(trusted), [".env"]);
  assert.deepEqual(
    await collectSecurityViolations(
      root,
      base,
      head,
      policyPath,
      undefined,
      trustedAcmrPaths(trusted)
    ),
    await collectSecurityViolations(root, base, head, policyPath)
  );
});

test("bootstrap bases do not reuse the shared change set", () => {
  assert.equal(shouldUseTrustedChangeSet("7556dc8dfede03053e35359f2b55dd299da1f3ee"), false);
  assert.equal(shouldUseTrustedChangeSet("a".repeat(40)), true);
});

test("trusted change set rejects escaping paths", () => {
  assert.throws(
    () => trustedAcmrPaths({ acmr_paths: ["../outside"] }),
    /Invalid trusted change set field: acmr_paths/
  );
  assert.throws(() => trustedAcmrPaths({ changed_files: ["a.txt"] }), /Invalid trusted change set/);
});

test("security gate rejects sensitive files and unpinned workflow actions", async (context) => {
  const root = await initRepo();
  context.after(() => rm(root, { recursive: true, force: true }));
  const base = await git(root, ["rev-parse", "HEAD"]);
  await writeFile(join(root, ".env"), "SAFE_PLACEHOLDER=value\n", "utf8");
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(
    join(root, ".github", "workflows", "ci.yml"),
    "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@main\n",
    "utf8"
  );
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "unsafe"]);
  const head = await git(root, ["rev-parse", "HEAD"]);
  const violations = await collectSecurityViolations(root, base, head, policyPath);
  assert.equal(
    violations.some((item) => item.rule === "sensitive-path" && item.path === ".env"),
    true
  );
  assert.equal(
    violations.some(
      (item) => item.rule === "unpinned-action" && item.path === ".github/workflows/ci.yml"
    ),
    true
  );
});

const templatePath = resolve("templates/bridge/notify-action-worker.yml");
const approvedPath = ".github/workflows/notify-action-worker.yml";

async function commitWorkflow(
  path: string,
  content: string
): Promise<{ root: string; base: string; head: string }> {
  const root = await initRepo();
  const base = await git(root, ["rev-parse", "HEAD"]);
  await mkdir(join(root, ".github", "workflows"), { recursive: true });
  await writeFile(join(root, path), content, "utf8");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-qm", "workflow"]);
  return { root, base, head: await git(root, ["rev-parse", "HEAD"]) };
}

test("security gate exempts only the byte-identical approved pull_request_target dispatcher", async (context) => {
  const { readFile } = await import("node:fs/promises");
  const template = await readFile(templatePath, "utf8");

  const approved = await commitWorkflow(approvedPath, template);
  context.after(() => rm(approved.root, { recursive: true, force: true }));
  assert.deepEqual(
    await collectSecurityViolations(approved.root, approved.base, approved.head, policyPath),
    []
  );

  const crlf = await commitWorkflow(approvedPath, template.replace(/\n/g, "\r\n"));
  context.after(() => rm(crlf.root, { recursive: true, force: true }));
  assert.deepEqual(
    await collectSecurityViolations(crlf.root, crlf.base, crlf.head, policyPath),
    []
  );

  const edited = await commitWorkflow(approvedPath, `${template}# edited\n`);
  context.after(() => rm(edited.root, { recursive: true, force: true }));
  const editedViolations = await collectSecurityViolations(
    edited.root,
    edited.base,
    edited.head,
    policyPath
  );
  assert.equal(
    editedViolations.some((item) => item.rule === "pull-request-target"),
    true
  );

  const elsewhere = await commitWorkflow(".github/workflows/other.yml", template);
  context.after(() => rm(elsewhere.root, { recursive: true, force: true }));
  const elsewhereViolations = await collectSecurityViolations(
    elsewhere.root,
    elsewhere.base,
    elsewhere.head,
    policyPath
  );
  assert.equal(
    elsewhereViolations.some((item) => item.rule === "pull-request-target"),
    true
  );
});

test("security gate rejects workflow expressions pasted into shell arguments but allows env indirection", async (context) => {
  const inlined = await commitWorkflow(
    ".github/workflows/inline.yml",
    [
      "name: Inline",
      "on: workflow_dispatch",
      "jobs:",
      "  publish:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - run: |",
      "          node publish.ts \\",
      '            "${{ needs.prepare.outputs.head_ref }}"',
      "",
    ].join("\n")
  );
  context.after(() => rm(inlined.root, { recursive: true, force: true }));
  const inlinedViolations = await collectSecurityViolations(
    inlined.root,
    inlined.base,
    inlined.head,
    policyPath
  );
  assert.equal(
    inlinedViolations.some((item) => item.rule === "expression-as-shell-argument"),
    true
  );

  const indirect = await commitWorkflow(
    ".github/workflows/indirect.yml",
    [
      "name: Indirect",
      "on: workflow_dispatch",
      "jobs:",
      "  publish:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - env:",
      "          HEAD_REF: ${{ needs.prepare.outputs.head_ref }}",
      '        run: node publish.ts "$HEAD_REF"',
      "",
    ].join("\n")
  );
  context.after(() => rm(indirect.root, { recursive: true, force: true }));
  assert.deepEqual(
    await collectSecurityViolations(indirect.root, indirect.base, indirect.head, policyPath),
    []
  );
});

test("security gate rejects a workflow expression pasted into a shell command on the same line", async (context) => {
  const sameLine = await commitWorkflow(
    ".github/workflows/same-line.yml",
    [
      "name: Same line",
      "on: workflow_dispatch",
      "jobs:",
      "  publish:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      '      - run: node publish.ts "${{ github.event.issue.title }}"',
      "",
    ].join("\n")
  );
  context.after(() => rm(sameLine.root, { recursive: true, force: true }));
  const sameLineViolations = await collectSecurityViolations(
    sameLine.root,
    sameLine.base,
    sameLine.head,
    policyPath
  );
  assert.equal(
    sameLineViolations.some((item) => item.rule === "expression-as-shell-argument"),
    true
  );
});

test("security gate rejects a workflow expression inside a shell command in a run block", async (context) => {
  const blockCommand = await commitWorkflow(
    ".github/workflows/block-command.yml",
    [
      "name: Block command",
      "on: workflow_dispatch",
      "jobs:",
      "  publish:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - run: |",
      '          curl "${{ github.event.issue.title }}"',
      "",
    ].join("\n")
  );
  context.after(() => rm(blockCommand.root, { recursive: true, force: true }));
  const blockCommandViolations = await collectSecurityViolations(
    blockCommand.root,
    blockCommand.base,
    blockCommand.head,
    policyPath
  );
  assert.equal(
    blockCommandViolations.some((item) => item.rule === "expression-as-shell-argument"),
    true
  );
});
