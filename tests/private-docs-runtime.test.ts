import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { executeManifestLinuxCi } from "../scripts/execute-linux-ci.ts";
import { engineBinaryPath } from "../scripts/lib/engine-binary.ts";

test("the real private Linux entry uses the authoritative engine for governed docs and fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "private-docs-runtime-"));
  const target = join(root, "target");
  const control = join(root, "control");
  const keys = ["TARGET_PRIVATE", "TARGET_REPOSITORY", "CENTRAL_CI_PR_NUMBER", "AW_ENGINE_BIN"];
  const saved = keys.map((key) => process.env[key]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: target, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const put = (path: string, contents: string) => {
    const parts = path.split("/");
    parts.pop();
    mkdirSync(join(target, ...parts), { recursive: true });
    writeFileSync(join(target, path), contents);
  };
  try {
    mkdirSync(target);
    git("init", "-b", "main");
    for (const path of ["LICENSE", "README.md", "AGENTS.md", "CLAUDE.md", "CHANGELOG.md"]) {
      put(path, path === "CLAUDE.md" ? readFileSync("CLAUDE.md", "utf8") : "# Document\n");
    }
    for (const path of ["notify-action-worker.yml", "private-source-ci.yml", "private-ref-ci.yml"]) {
      put(`.github/workflows/${path}`, readFileSync(`templates/bridge/${path}`, "utf8"));
    }
    put(".gitattributes", "* text=auto eol=lf\n*.bat text eol=crlf\n*.cmd text eol=crlf\n");
    put("SECURITY.md", "# Security\n");
    put(".github/PULL_REQUEST_TEMPLATE.md", "## Changes\n");
    put("docs/PROJECT_POLICY.md", "# Policy\n");
    const base = commit();
    git("worktree", "add", "--detach", control, base);
    put("docs/PROJECT_POLICY.md", "# Policy\n\nReviewed governance update.\n");
    const head = commit();
    process.env.TARGET_PRIVATE = "true";
    process.env.TARGET_REPOSITORY = "fongap-labs/private-docs-fixture";
    process.env.CENTRAL_CI_PR_NUMBER = "1";
    await executeManifestLinuxCi(target, control, base, head);

    put("src/index.ts", "throw new Error('must not execute');\n");
    const sourceHead = commit();
    await assert.rejects(executeManifestLinuxCi(target, control, base, sourceHead), /unapproved tracked file/);
    git("reset", "--hard", head);
    git("update-index", "--cacheinfo", `120000,${git("rev-parse", `${head}:README.md`)},docs/PROJECT_POLICY.md`);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "symlink fixture");
    await assert.rejects(executeManifestLinuxCi(target, control, base, git("rev-parse", "HEAD")), /unapproved tracked file/);
    git("reset", "--hard", head);
    process.env.AW_ENGINE_BIN = join(root, "missing-engine");
    await assert.rejects(executeManifestLinuxCi(target, control, base, head), /Rust verifier failed/);
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
    rmSync(root, { recursive: true, force: true });
  }
});

test("the tree bridge rejects malformed JSON and the private runtime installs a pinned engine", () => {
  const result = spawnSync(engineBinaryPath(), ["verify-private-docs", "--trees"], { input: '{"unknown":true}', encoding: "utf8" });
  assert.equal(result.status, 65);
  assert.match(result.stderr, /tree request is invalid/);
  const workflow = parse(readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8"));
  const steps = workflow.jobs.linux.steps as Array<{ name: string; uses?: string; if?: string; with?: Record<string, string> }>;
  const install = steps.find((step) => step.name === "Install verified private documentation engine");
  assert.equal(install?.if, "inputs.is_private == 'true'");
  assert.equal(install?.uses, "./aw-runtime/.github/actions/fetch-engine");
  assert.equal(install?.with?.source_sha, "${{ github.sha }}");
  assert.equal(install?.with?.output, "aw-runtime/rust-engine/target/debug/aw-engine");
  assert.ok(steps.indexOf(install!) < steps.findIndex((step) => step.name === "Run trusted Linux CI"));
});
