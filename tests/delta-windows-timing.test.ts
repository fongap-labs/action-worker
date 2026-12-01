import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const windows = readFileSync("tests/packs/delta/windows-desktop-ci.ps1", "utf8");
const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
const portablePolicy = JSON.parse(readFileSync("policies/delta-portable-release.json", "utf8"));

test("Delta Windows full verification retains all mandatory stages with timing", () => {
  const phases = [
    "product-policy",
    "portable-source-preflight",
    "release-build",
    "package-closure-regression",
    "release-acceptance",
    "release-privacy",
    "release-archive-extraction",
    "portable-relocation",
    "relocated-executable-startup",
  ];
  for (const phase of phases) {
    assert.ok(windows.includes(phase), "missing mandatory phase " + phase);
  }
  assert.match(windows, /\$watch = \[System\.Diagnostics\.Stopwatch\]::StartNew\(\)/);
  assert.match(windows, /\$script:stage, \$watch\.ElapsedMilliseconds/);
  assert.match(windows, /Delta Windows CI timing stage=portable-relocation duration_ms=/);
  assert.match(windows, /Delta Windows CI timing stage=relocated-executable-startup duration_ms=/);
  assert.match(windows, /if \(\$LASTEXITCODE -ne 0\) \{/);
  assert.match(windows, /build-delta-release\.ps1/);
  assert.match(windows, /verify-delta-release\.mjs/);
  assert.match(windows, /scripts\/artifact-privacy-scan\.py/);
  assert.match(windows, /policies\/security\.json/);
  assert.ok(
    windows.indexOf("$stage = 'release-privacy'") > windows.indexOf("$stage = 'release-acceptance'")
  );
  assert.ok(
    windows.indexOf("$stage = 'release-privacy'") <
      windows.indexOf("$stage = 'release-archive-extraction'")
  );
  assert.doesNotMatch(windows, /DELTA_REUSE_ELECTRON_OUTPUT|package:win:x64:dir/);
  assert.match(windows, /throw "Delta Windows CI child process exited with code \$LASTEXITCODE/);
  assert.ok(windows.includes("[System.IO.Directory]::Move($portableOutput, $relocated)"));
  assert.match(windows, /Portable relocation left the original package path available/);
  assert.doesNotMatch(windows, /Copy-Item -LiteralPath \$_\.FullName -Destination \$relocated/);
  assert.match(windows, /throw 'Relocated Delta\.exe did not exit/);
  assert.match(windows, /throw "Relocated Delta\.exe failed its startup probe/);
});

test("Delta portable source preflight runs before the expensive release build", () => {
  const policyIndex = windows.indexOf("$stage = 'product-policy'");
  const preflightIndex = windows.indexOf("$stage = 'portable-source-preflight'");
  const buildIndex = windows.indexOf("$stage = 'release-build'");
  assert.ok(policyIndex >= 0 && preflightIndex > policyIndex && buildIndex > preflightIndex);
  assert.ok(windows.includes("delta-portable-preflight.mjs"));
  assert.ok(windows.includes("policies/delta-portable-release.json"));
  assert.doesNotMatch(windows, /0\.0\.0-beta\.1|4b399c39a6d1479cd84ca591b4d7c88e24d38a96/);
  assert.equal(portablePolicy.schema_version, 1);
  assert.match(
    portablePolicy.release_version,
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.[1-9]\d*)?$/
  );
  assert.match(portablePolicy.harness_source, /^[a-f0-9]{40}$/);
  assert.ok(windows.includes("'portable-source-preflight' { 120 }"));
  assert.match(windows, /failure_code=/);
  assert.match(windows, /DELTA_PORTABLE_VERSION_RECORD_MISMATCH/);
  assert.ok(
    sandbox.includes(
      "'toolchain-preflight', 'product-policy', 'portable-source-preflight', 'release-build'"
    )
  );
  assert.match(sandbox, /'product-policy', 'portable-source-preflight', 'release-privacy'/);
});

test("public success prints only bounded numeric timings and never private logs", () => {
  const step = sandbox.slice(
    sandbox.indexOf("      - name: Run trusted Windows CI"),
    sandbox.indexOf("      # Only centrally authorized private Windows suites")
  );
  assert.match(step, /\$env:TARGET_PRIVATE -eq "false"/);
  assert.ok(step.includes("AW_NODE_VERSION: ${{ steps.runtime.outputs.node }}"));
  assert.ok(step.includes("AW_PNPM_VERSION: ${{ steps.runtime.outputs.pnpm }}"));
  assert.ok(windows.includes("$version -cne $env:AW_NODE_VERSION"));
  assert.ok(windows.includes("$pnpmVersion -cne $env:AW_PNPM_VERSION"));
  assert.match(step, /\$relative -eq 'tests\/packs\/delta\/windows-desktop-ci\.ps1'/);
  assert.match(step, /duration_ms=\(\[0-9\]\{1,12\}\)/);
  assert.match(step, /Select-Object -First 24/);
  assert.match(step, /Where-Object \{ \$_ -cmatch/);
  assert.match(step, /Write-Error "Central Windows CI failed/);
  assert.match(step, /exit 1/);
  assert.match(step, /Tee-Object -FilePath \$log/);
  assert.match(step, /heartbeat stage=/);
  assert.match(step, /\$liveStages -ccontains \$phase/);
  assert.match(windows, /scripts\/delta-windows-phase\.ts/);
  assert.match(windows, /'release-build' \{ 3600 \}/);
  assert.match(windows, /'release-privacy' \{ 900 \}/);
});
