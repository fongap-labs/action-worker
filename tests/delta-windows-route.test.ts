import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { resolveWindowsCommand } from "../scripts/resolve-ci-capabilities.ts";

const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
const dispatch = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
const nextSuite = readFileSync("tests/packs/delta/windows-next-ci.ps1", "utf8");

const roots = {
  target_root: resolve("target"),
  control_root: resolve("control"),
  central_root: resolve("central"),
};

function manifestWithWindowsCommand(command: string[]): unknown {
  return {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "linux",
            runner_profile: "linux-standard",
            command: ["bash", "{control_root}/.github/scripts/central-ci.sh", "{target_root}"],
            timeout_minutes: 30,
            capability_requests: ["source.read"],
          },
          {
            id: "windows",
            runner_profile: "windows-standard",
            command,
            timeout_minutes: 90,
            capability_requests: ["source.read"],
          },
        ],
      },
    },
  };
}

test("Windows CI follows trusted manifest commands across approved roots", () => {
  const declarations = [
    {
      command: [
        "pwsh",
        "-File",
        "{central_root}/tests/packs/delta/windows-desktop-ci.ps1",
        "-TargetRoot",
        "{target_root}",
      ],
      root: "central_root",
      relative: "tests/packs/delta/windows-desktop-ci.ps1",
    },
    {
      command: [
        "pwsh",
        "-File",
        "{control_root}/.github/scripts/central-ci.ps1",
        "-TargetRoot",
        "{target_root}",
      ],
      root: "control_root",
      relative: ".github/scripts/central-ci.ps1",
    },
    {
      command: ["node", "{target_root}/scripts/central-ci-windows.mjs", "{target_root}"],
      root: "target_root",
      relative: "scripts/central-ci-windows.mjs",
    },
  ];
  for (const declaration of declarations) {
    const resolved = resolveWindowsCommand(manifestWithWindowsCommand(declaration.command), roots);
    assert.equal(resolved.script_root, declaration.root);
    assert.equal(resolved.script_relative, declaration.relative);
    assert.equal(
      resolved.command[resolved.script_index],
      join(roots[declaration.root as keyof typeof roots], declaration.relative)
    );
  }
  assert.ok(
    dispatch.includes('node scripts/resolve-ci-capabilities.ts "$REPOSITORY" "$CONTROL_REF"')
  );
  assert.ok(
    !dispatch.includes(
      'node scripts/resolve-ci-capabilities.ts "$REPOSITORY" "$CONTROL_REF" "$TARGET_BRANCH"'
    )
  );
  assert.ok(sandbox.includes("execution-manifest.json"));
  assert.ok(sandbox.includes("'windows-command'"));
  assert.ok(sandbox.includes("$resolverArguments = @("));
  assert.ok(sandbox.includes("node.exe $resolverScript @resolverArguments"));
  assert.ok(!sandbox.includes("--route"));
  assert.equal(existsSync("policies/ci-windows-routes.json"), false);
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
