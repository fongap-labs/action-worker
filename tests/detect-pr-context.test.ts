import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  changeAreaForPath,
  detectContext,
  listChangedFiles,
  listChangeSet,
  parseChangeSet,
  pathsForStatuses,
  projectTypeForPath,
} from "../scripts/detect-pr-context.ts";

const exec = promisify(execFile);

test("deleted and moved workflow files remain part of PR context", async () => {
  const root = await mkdtemp(join(tmpdir(), "action-worker-pr-context-"));
  try {
    await exec("git", ["init", "-q"], { cwd: root });
    await exec("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await exec("git", ["config", "user.name", "Test"], { cwd: root });
    await mkdir(join(root, ".github", "workflows"), { recursive: true });
    const workflow = join(root, ".github", "workflows", "legacy.yml");
    await writeFile(workflow, "name: Legacy\n", "utf8");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "base"], { cwd: root });
    const { stdout: base } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    await mkdir(join(root, "docs"), { recursive: true });
    await exec("git", ["mv", ".github/workflows/legacy.yml", "docs/legacy.md"], { cwd: root });
    await exec("git", ["add", "-A"], { cwd: root });
    await exec("git", ["commit", "-qm", "delete workflow"], { cwd: root });
    const { stdout: head } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    const changed = await listChangedFiles(base.trim(), head.trim(), root);
    assert.deepEqual(changed, [".github/workflows/legacy.yml", "docs/legacy.md"]);
    assert.equal(
      changeAreaForPath(changed[0]!, [".github/workflows/"], "CHANGELOG.md"),
      "workflow"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("change set keeps per-path status in one authoritative diff", async () => {
  const root = await mkdtemp(join(tmpdir(), "action-worker-change-set-"));
  try {
    await exec("git", ["init", "-q"], { cwd: root });
    await exec("git", ["config", "user.email", "local-test"], { cwd: root });
    await exec("git", ["config", "user.name", "Test"], { cwd: root });
    await writeFile(join(root, "modified.txt"), "base\n", "utf8");
    await writeFile(join(root, "deleted.txt"), "base\n", "utf8");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "base"], { cwd: root });
    const { stdout: base } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    await writeFile(join(root, "modified.txt"), "head\n", "utf8");
    await writeFile(join(root, "added.txt"), "head\n", "utf8");
    await rm(join(root, "deleted.txt"));
    await exec("git", ["add", "-A"], { cwd: root });
    await exec("git", ["commit", "-qm", "change"], { cwd: root });
    const { stdout: head } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    const entries = await listChangeSet(base.trim(), head.trim(), root);
    assert.deepEqual(entries.map((entry) => entry.status).sort(), ["A", "D", "M"]);
    assert.deepEqual(pathsForStatuses(entries, ["A", "C", "M", "R"]).sort(), [
      "added.txt",
      "modified.txt",
    ]);
    assert.deepEqual(pathsForStatuses(entries, ["A", "C", "R"]), ["added.txt"]);
    assert.deepEqual(
      pathsForStatuses(entries, ["A", "C", "D", "M", "R", "T"]).sort(),
      (await listChangedFiles(base.trim(), head.trim(), root)).sort()
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("change set parser agrees with the Rust shadow corpus", () => {
  const corpus = readFileSync(
    new URL("../rust-engine/corpus/change-set-raw.txt", import.meta.url),
    "utf8"
  );
  for (const row of corpus.split("\n")) {
    if (row === "") continue;
    const [raw, expected] = row.split("\t");
    const actual = parseChangeSet((raw ?? "").replace(/\\0/g, "\0"))
      .map((entry) => `${entry.status}:${entry.path}`)
      .join("|");
    assert.equal(actual, expected);
  }
});

test("change set parser ignores malformed fields", () => {
  assert.deepEqual(parseChangeSet("M\0a.txt\0UNKNOWN\0b.txt\0\0"), [
    { path: "a.txt", status: "M" },
  ]);
  assert.deepEqual(parseChangeSet("M\0\0M\0ok.txt\0"), [{ path: "ok.txt", status: "M" }]);
});

test("project type detection follows changed monorepo paths before root manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "action-worker-project-context-"));
  try {
    await exec("git", ["init", "-q"], { cwd: root });
    await exec("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await exec("git", ["config", "user.name", "Test"], { cwd: root });

    const policyDir = join(root, "policies");
    await mkdir(policyDir, { recursive: true });
    await writeFile(
      join(policyDir, "workflow.json"),
      JSON.stringify({ path_prefixes: [".github/workflows/"] }),
      "utf8"
    );
    await writeFile(
      join(policyDir, "security.json"),
      JSON.stringify({ path_terms: ["secret"] }),
      "utf8"
    );
    await writeFile(
      join(policyDir, "release.json"),
      JSON.stringify({
        changelog_file: "CHANGELOG.md",
        impact_patterns: {},
      }),
      "utf8"
    );

    await mkdir(join(root, "crates", "delta-core", "src"), { recursive: true });
    await writeFile(join(root, "pyproject.toml"), "[project]\nname='root-python'\n", "utf8");
    const rustFile = join(root, "crates", "delta-core", "src", "runtime.rs");
    await writeFile(rustFile, "pub fn value() -> u8 { 1 }\n", "utf8");
    await writeFile(join(root, "README.md"), "# Test\n", "utf8");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "base"], { cwd: root });
    const { stdout: base } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    await writeFile(rustFile, "pub fn value() -> u8 { 2 }\n", "utf8");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "rust change"], { cwd: root });
    const { stdout: rustHead } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    const rustContext = await detectContext(base.trim(), rustHead.trim(), root, policyDir);
    assert.deepEqual(rustContext.project_types, ["rust"]);
    assert.deepEqual(rustContext.acmr_paths, ["crates/delta-core/src/runtime.rs"]);
    assert.deepEqual(rustContext.acr_paths, []);

    await writeFile(join(root, "README.md"), "# Test\n\nDocs only.\n", "utf8");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "docs change"], { cwd: root });
    const { stdout: docsHead } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    const docsContext = await detectContext(rustHead.trim(), docsHead.trim(), root, policyDir);
    assert.deepEqual(docsContext.project_types, ["python"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project path classifier recognizes nested language sources", () => {
  assert.equal(projectTypeForPath("crates/delta-core/src/runtime.rs"), "rust");
  assert.equal(projectTypeForPath("packages/sdk/context.py"), "python");
  assert.equal(projectTypeForPath("apps/desktop/src/App.tsx"), "node");
  assert.equal(projectTypeForPath(".github/workflows/validate.yml"), "github-automation");
  assert.equal(projectTypeForPath("projects/AIBridge/Cargo.lock"), "rust");
  assert.equal(projectTypeForPath("projects/Steno/package-lock.json"), "node");
  assert.equal(projectTypeForPath("packages/desktop/pnpm-lock.yaml"), "node");
  assert.equal(projectTypeForPath("services/license/requirements-ci.lock"), "python");
  assert.equal(projectTypeForPath("services/api/uv.lock"), "python");
  assert.equal(projectTypeForPath("services/api/go.sum"), "go");
  assert.equal(projectTypeForPath("docs/ARCHITECTURE.md"), null);
  assert.equal(changeAreaForPath("assets/logo.png", [".github/"], "CHANGELOG.md"), "static-assets");
  assert.equal(
    changeAreaForPath("assets/brand.woff2", [".github/"], "CHANGELOG.md"),
    "static-assets"
  );
  assert.equal(changeAreaForPath("assets/logo.svg", [".github/"], "CHANGELOG.md"), "source");
  assert.equal(
    changeAreaForPath(".github/scripts/ci.sh", [".github/"], "CHANGELOG.md"),
    "workflow"
  );
  assert.equal(changeAreaForPath("AGENTS.md", [".github/"], "CHANGELOG.md"), "workflow");
  assert.equal(changeAreaForPath("SECURITY.md", [".github/"], "CHANGELOG.md"), "workflow");
  assert.equal(changeAreaForPath("docs/SECURITY.md", [".github/"], "CHANGELOG.md"), "workflow");
  assert.equal(changeAreaForPath("docs/guide.md", [".github/"], "CHANGELOG.md"), "documentation");
  assert.equal(changeAreaForPath("docs/guide.mdx", [".github/"], "CHANGELOG.md"), "documentation");
  assert.equal(changeAreaForPath("docs/guide.pdf", [".github/"], "CHANGELOG.md"), "documentation");
  assert.equal(changeAreaForPath("docs/config.json", [".github/"], "CHANGELOG.md"), "source");
  assert.equal(changeAreaForPath("docs/diagram.svg", [".github/"], "CHANGELOG.md"), "source");
});

test("impact detection reads new CHANGELOG entries only", async () => {
  const root = await mkdtemp(join(tmpdir(), "action-worker-changelog-context-"));
  try {
    await exec("git", ["init", "-q"], { cwd: root });
    await exec("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    await exec("git", ["config", "user.name", "Test"], { cwd: root });

    const policyDir = join(root, "policies");
    await mkdir(policyDir, { recursive: true });
    await writeFile(
      join(policyDir, "workflow.json"),
      JSON.stringify({ path_prefixes: [".github/workflows/"] }),
      "utf8"
    );
    await writeFile(
      join(policyDir, "security.json"),
      JSON.stringify({ path_terms: ["secret"] }),
      "utf8"
    );
    await writeFile(
      join(policyDir, "release.json"),
      JSON.stringify({
        changelog_file: "CHANGELOG.md",
        impact_patterns: { performance: ["latency"] },
      }),
      "utf8"
    );

    await writeFile(join(root, "CHANGELOG.md"), "# 更新日志\n\n## [Unreleased]\n", "utf8");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "base"], { cwd: root });
    const { stdout: base } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });
    await writeFile(
      join(root, "CHANGELOG.md"),
      "# 更新日志\n\n## [Unreleased]\n\n- 维护: 降低 latency。\n",
      "utf8"
    );
    await exec("git", ["add", "-A"], { cwd: root });
    await exec("git", ["commit", "-qm", "chore: update changelog"], { cwd: root });
    const { stdout: headSha } = await exec("git", ["rev-parse", "HEAD"], { cwd: root });

    const detected = await detectContext(base.trim(), headSha.trim(), root, policyDir);
    assert.deepEqual(detected.changed_files, ["CHANGELOG.md"]);
    assert.equal(detected.changelog_changed, true);
    assert.deepEqual(detected.declared_impacts, ["performance"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
