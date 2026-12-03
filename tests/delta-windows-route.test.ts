import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const policy = JSON.parse(readFileSync("policies/ci-windows-routes.json", "utf8"));
const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
const dispatch = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
const nextSuite = readFileSync("tests/packs/delta/windows-next-ci.ps1", "utf8");

test("Delta Windows routes are isolated by validated target branch", () => {
  for (const branch of ["main", "dev", "next"]) {
    const routes = policy.routes.filter(
      (route: { repository: string; branches?: string[] }) =>
        route.repository === "fongap-labs/delta" &&
        (!route.branches || route.branches.includes(branch))
    );
    assert.equal(routes.length, 1);
    assert.equal(
      routes[0].script,
      branch === "next"
        ? "tests/packs/delta/windows-next-ci.ps1"
        : "tests/packs/delta/windows-desktop-ci.ps1"
    );
  }
  assert.ok(dispatch.includes("target_branch: ${{ needs.prepare.outputs.target_branch }}"));
  assert.ok(sandbox.includes("TARGET_BRANCH: ${{ inputs.target_branch }}"));
  assert.ok(sandbox.includes("$_.branches -ccontains $env:TARGET_BRANCH"));
  assert.ok(sandbox.includes("Duplicate central Windows route"));
});

test("Next Windows verifies native workspaces with locked dependencies and preserves Python gate", () => {
  assert.ok(nextSuite.includes("crates/delta-core"));
  assert.ok(nextSuite.includes("apps/desktop/src-tauri"));
  assert.ok(nextSuite.includes("'test', '--locked'"));
  assert.ok(nextSuite.includes("fetch_sherpa_archive.py"));
  assert.ok(nextSuite.includes(".github/scripts/central-ci.ps1"));
  assert.ok(nextSuite.includes("if ($LASTEXITCODE -ne 0)"));
  assert.ok(nextSuite.includes("$controlProduct"));
});
