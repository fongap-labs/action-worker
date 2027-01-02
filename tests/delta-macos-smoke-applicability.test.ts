import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

test("desktop smoke only skips an absent product, rejects incomplete entry points, and binds the tested SHA", () => {
  const workflow = parse(readFileSync(".github/workflows/delta-macos-smoke.yml", "utf8"));
  const inspect = workflow.jobs.applicability.steps.find((step: { id?: string }) => step.id === "inspect").run as string;
  const matrix = workflow.jobs["browser-smoke"];
  assert.equal(matrix.needs, "applicability");
  assert.equal(matrix.if, "needs.applicability.outputs.runnable == 'true'");
  assert.ok(matrix.steps.some((step: { with?: { ref?: string } }) => step.with?.ref === "${{ needs.applicability.outputs.source_sha }}"));
  if (spawnSync("jq", ["--version"]).status !== 0 || process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "delta-smoke-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q"); git("config", "user.email", "fixture"); git("config", "user.name", "Test");
    writeFileSync(join(root, "README.md"), "# Delta");
    git("add", "README.md"); git("commit", "-qm", "baseline");
    const output = join(root, "output");
    const summary = join(root, "summary");
    const check = () => {
      writeFileSync(output, ""); writeFileSync(summary, "");
      return spawnSync("bash", ["-c", inspect], { cwd: root, env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8" });
    };
    assert.equal(check().status, 0);
    assert.match(readFileSync(output, "utf8"), /runnable=false/);
    assert.match(readFileSync(summary, "utf8"), /product acceptance remains BLOCKED/);
    mkdirSync(join(root, "apps", "desktop"), { recursive: true });
    writeFileSync(join(root, "apps/entry.ts"), "export {}");
    git("add", "apps/entry.ts");
    assert.equal(check().status, 65);
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "build:product-types": "test" } }));
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9");
    assert.equal(check().status, 65);
    writeFileSync(join(root, "apps/desktop/package.json"), JSON.stringify({ scripts: { test: "test" } }));
    writeFileSync(join(root, "apps/desktop/pnpm-lock.yaml"), "lockfileVersion: 9");
    assert.equal(check().status, 0);
    assert.match(readFileSync(output, "utf8"), /runnable=true/);
    assert.doesNotMatch(readFileSync(summary, "utf8"), /BLOCKED/);
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "build:product-types": "" } }));
    assert.equal(check().status, 65);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
