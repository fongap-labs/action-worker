import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
const windows = workflow.slice(
  workflow.indexOf("  windows:"),
  workflow.indexOf("      # Only centrally authorized private Windows suites")
);
const suite = readFileSync("tests/packs/delta/windows-desktop-ci.ps1", "utf8");

test("only public Delta may restore a pinned cache for its exact Windows dependency graph", () => {
  assert.match(windows, /uses: actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
  assert.match(
    windows,
    /if: inputs\.repository == 'fongap-labs\/delta' && inputs\.is_private == 'false'/
  );
  assert.match(windows, /path: \$\{\{ runner\.temp \}\}\/delta-pnpm-store/);
  assert.match(
    windows,
    /key: delta-win-x64-node\$\{\{ steps\.runtime\.outputs\.node \}\}-pnpm\$\{\{ steps\.runtime\.outputs\.pnpm \}\}-\$\{\{ hashFiles\('target\/pnpm-lock\.yaml', 'target\/pnpm-workspace\.yaml'\) \}\}/
  );
  assert.match(
    suite,
    /\$env:pnpm_config_store_dir = Join-Path \$env:RUNNER_TEMP 'delta-pnpm-store'/
  );
  assert.match(windows, /Restore Delta Windows baseline pnpm store/);
  assert.match(windows, /steps\.delta_pnpm_cache\.outputs\.cache-hit != 'true'/);
  assert.match(
    windows,
    /key: delta-win-x64-node\$\{\{ steps\.runtime\.outputs\.node \}\}-pnpm\$\{\{ steps\.runtime\.outputs\.pnpm \}\}-\$\{\{ hashFiles\('ci-control\/pnpm-lock\.yaml', 'ci-control\/pnpm-workspace\.yaml'\) \}\}/
  );
  assert.doesNotMatch(windows, /restore-keys:/);
  assert.doesNotMatch(windows, /uses: actions\/cache@/);
});

test("PR cache writes are forbidden; only a trusted default branch CI may save", () => {
  assert.match(windows, /uses: actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9/);
  assert.match(windows, /inputs\.pr_number == '0'/);
  assert.match(windows, /steps\.delta_pnpm_cache\.outputs\.cache-hit != 'true'/);
  assert.match(windows, /if: success\(\) && inputs\.repository == 'fongap-labs\/delta'/);
  assert.match(windows, /steps\.delta_stable_cache_seed\.outputs\.eligible == 'true'/);
  assert.ok(windows.includes("EXPECTED_HEAD_SHA: ${{ steps.identities.outputs[inputs.head_sha] || inputs.head_sha }}"));
  assert.match(windows, /rev-parse HEAD/);
  assert.match(
    windows,
    /ls-remote --symref https:\/\/github\.com\/fongap-labs\/delta\.git HEAD/
  );
  assert.match(windows, /\$head\.Groups\[1\]\.Value -cne \$expected/);
  const restore = windows.indexOf("- name: Restore Delta Windows pnpm store");
  const run = windows.indexOf("- name: Run trusted Windows CI");
  const verify = windows.indexOf("- name: Verify current Delta stable cache seed");
  const save = windows.indexOf("- name: Save verified Delta stable pnpm store");
  assert.ok(restore >= 0 && restore < run && run < verify && verify < save);
});

test("cache never replaces frozen install, full Windows packaging, or executable smoke", () => {
  const required = [
    "delta-verify.mjs",
    "build-delta-release.ps1",
    "verify-delta-release.mjs",
    "prepare-package-set.spec.ts",
    "release-archive-extraction",
    "portable-checksum-verification",
    "Start-Process -FilePath $exe",
  ];
  for (const phrase of required) {
    assert.ok(suite.includes(phrase), `Windows contract missing: ${phrase}`);
  }
  assert.doesNotMatch(windows, /node_modules\s*$/m);
});

test("public Linux pnpm cache is isolated and only the verified stable source may save", () => {
  const linux = workflow.slice(workflow.indexOf("  linux:"), workflow.indexOf("  windows:"));
  assert.match(
    linux,
    /Resolve public pnpm store[\s\S]*?inputs\.is_private == 'false'[\s\S]*?requires_pnpm == 'true'/
  );
  assert.match(linux, /pnpm_config_store_dir=\$RUNNER_TEMP\/public-pnpm-store/);
  assert.match(linux, /pnpm_config_side_effects_cache=false/);
  assert.match(linux, /Restore public pnpm baseline store/);
  assert.match(linux, /git -C target diff --quiet HEAD -- pnpm-lock\.yaml pnpm-workspace\.yaml/);
  assert.match(
    linux,
    /Save verified public pnpm store[\s\S]*?inputs\.pr_number == '0'[\s\S]*?public_pnpm_seed\.outputs\.eligible == 'true'/
  );
  const restore = linux.indexOf("- name: Restore public pnpm store");
  const run = linux.indexOf("- name: Run trusted Linux CI");
  const verify = linux.indexOf("- name: Verify public pnpm stable cache seed");
  const save = linux.indexOf("- name: Save verified public pnpm store");
  assert.ok(restore >= 0 && restore < run && run < verify && verify < save);
});

test("Delta CI derives the versioned archive via the release manifest and forwards it without native JSON quoting", () => {
  assert.match(suite, /'resolve-release-packaging' \$releaseManifestPath[\s\S]*?\$testVersion/);
  assert.match(suite, /\$packagingTargetArgument = '@' \+ \$packagingTargetFile/);
  assert.match(suite, /'scripts\/assemble-release-output\.ts'\),\s*\$releaseOutput, \$packagingTargetArgument/);
  assert.match(suite, /'scripts\/extract-packaging-asset\.ts'\),\s*\$packagingTargetArgument, \$archive/);
  assert.doesNotMatch(suite, /'export-packaging-names' \$packagingTargetJson/);
});
