import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { resolveCentralWindowsScript } from "../scripts/resolve-ci-capabilities.ts";

const policy = JSON.parse(readFileSync("policies/ci-windows-routes.json", "utf8"));
const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
const dispatch = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
const nextSuite = readFileSync("tests/packs/delta/windows-next-ci.ps1", "utf8");

test("Delta Windows routes are isolated by validated target branch", () => {
  for (const branch of ["main", "dev", "next"]) {
    assert.equal(
      resolveCentralWindowsScript(policy, "fongap-labs/delta", branch),
      branch === "next"
        ? "tests/packs/delta/windows-next-ci.ps1"
        : "tests/packs/delta/windows-desktop-ci.ps1"
    );
  }
  assert.ok(dispatch.includes("target_branch: ${{ needs.prepare.outputs.target_branch }}"));
  assert.ok(sandbox.includes("TARGET_BRANCH: ${{ inputs.target_branch }}"));
  assert.ok(sandbox.includes("--route $env:TARGET_REPOSITORY $env:TARGET_BRANCH"));
  assert.ok(dispatch.includes('"$CONTROL_REF" "$TARGET_BRANCH"'));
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
