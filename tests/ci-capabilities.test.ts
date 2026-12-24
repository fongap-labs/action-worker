import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  allowPrivateWindowsNumericDiagnostic,
  declaresWindowsJob,
  resolveCiCapabilities,
  resolveLinuxShards,
  resolveWindowsCommand,
} from "../scripts/resolve-ci-capabilities.ts";

function manifestWith(linuxJob: Record<string, unknown>, extraJobs: unknown[] = []): unknown {
  return {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "linux",
            runner_profile: "linux-standard",
            command: ["bash", "{control_root}/.github/scripts/central-ci.sh", "{target_root}"],
            timeout_minutes: 60,
            capability_requests: ["source.read"],
            ...linuxJob,
          },
          ...extraJobs,
        ],
      },
    },
  };
}

test("CI capability resolver validates repository and trusted ref before GitHub access", async () => {
  await assert.rejects(
    resolveCiCapabilities("bad repository", "main", "token"),
    /Invalid repository/
  );
  await assert.rejects(
    resolveCiCapabilities("fongap/example", "../main", "token"),
    /Invalid trusted control ref/
  );
  await assert.rejects(
    resolveCiCapabilities("fongap/example", "main", ""),
    /AW_CONTROL_TOKEN is required/
  );
});

test("Linux CI stays a single unsharded job when the manifest declares no shard matrix", () => {
  assert.deepEqual(resolveLinuxShards(manifestWith({})), ["all"]);
});

test("Linux CI stays unsharded when the manifest has no ci operation", () => {
  assert.deepEqual(
    resolveLinuxShards({
      schema_version: "1",
      operations: {
        deploy: {
          jobs: [
            {
              id: "deploy",
              runner_profile: "production-deploy",
              command: ["bash", "{control_root}/deploy.sh"],
              timeout_minutes: 10,
              capability_requests: ["source.read"],
            },
          ],
        },
      },
    }),
    ["all"]
  );
});

test("Linux CI fans out over the shard values of the linux job in declaration order", () => {
  assert.deepEqual(
    resolveLinuxShards(manifestWith({ matrix: { shard: ["checks", "python", "rust-app"] } })),
    ["checks", "python", "rust-app"]
  );
});

test("only the linux job of the ci operation defines shards", () => {
  const windows = {
    id: "windows",
    runner_profile: "windows-build",
    command: ["pwsh", "-File", "{control_root}/.github/scripts/central-ci.ps1"],
    timeout_minutes: 30,
    capability_requests: ["source.read"],
    matrix: { shard: ["ignored"] },
  };
  assert.deepEqual(resolveLinuxShards(manifestWith({}, [windows])), ["all"]);
});

test("CI rejects declared jobs that Central CI will never schedule", () => {
  const unsupported = {
    id: "security-regression",
    runner_profile: "linux-standard",
    command: ["bash", "{control_root}/.github/scripts/security-regression.sh", "{target_root}"],
    timeout_minutes: 30,
    capability_requests: ["source.read"],
  };
  assert.throws(
    () => resolveLinuxShards(manifestWith({}, [unsupported])),
    /CI job "security-regression" is declared but not scheduled/
  );
  const windows = {
    id: "windows",
    runner_profile: "windows-build",
    command: ["pwsh", "-File", "{control_root}/.github/scripts/central-ci.ps1"],
    timeout_minutes: 60,
    capability_requests: ["source.read"],
  };
  assert.deepEqual(resolveLinuxShards(manifestWith({}, [windows])), ["all"]);
});

test("CI manifest cannot silently omit the Linux runner", () => {
  const manifest = {
    schema_version: "1",
    operations: {
      ci: {
        jobs: [
          {
            id: "windows",
            runner_profile: "windows-build",
            command: ["pwsh", "-File", "{control_root}/.github/scripts/central-ci.ps1"],
            timeout_minutes: 60,
            capability_requests: ["source.read"],
          },
        ],
      },
    },
  };
  assert.throws(() => resolveLinuxShards(manifest), /must declare a Linux job/);
});

test("shard declarations fail closed instead of silently running fewer jobs", () => {
  assert.throws(
    () => resolveLinuxShards(manifestWith({ matrix: { shard: ["a"], target: ["x64"] } })),
    /supports only the shard key/
  );
  assert.throws(
    () => resolveLinuxShards(manifestWith({ matrix: { target: ["x64"] } })),
    /supports only the shard key/
  );
  assert.throws(
    () => resolveLinuxShards(manifestWith({ matrix: { shard: ["Bad_Name"] } })),
    /Invalid Linux CI shard name/
  );
  assert.throws(
    () => resolveLinuxShards(manifestWith({ matrix: { shard: ["all"] } })),
    /Invalid Linux CI shard name/
  );
  assert.throws(
    () =>
      resolveLinuxShards(
        manifestWith({ matrix: { shard: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] } })
      ),
    /more than 8 shards/
  );
  assert.throws(
    () => resolveLinuxShards({ schema_version: "1", operations: {}, extra: true }),
    /Execution contract keys are invalid/
  );
});

test("private Windows numeric diagnostics are centrally allowed only for private named repositories", () => {
  const policy: unknown = JSON.parse(readFileSync("policies/ci-diagnostics.json", "utf8"));
  assert.equal(allowPrivateWindowsNumericDiagnostic(policy, "fongap-labs/app-source", true), true);
  assert.equal(
    allowPrivateWindowsNumericDiagnostic(policy, "fongap-labs/app-source", false),
    false
  );
  assert.equal(
    allowPrivateWindowsNumericDiagnostic(policy, "fongap-labs/internal-vault", true),
    false
  );
  assert.equal(allowPrivateWindowsNumericDiagnostic(policy, "fongap-labs/unlisted", true), false);
});

test("private Windows numeric diagnostic policy rejects unknown or malformed grants", () => {
  const invalid: unknown[] = [
    null,
    {},
    { schema_version: 2, private_windows_numeric_diagnostics: [] },
    { schema_version: 1, private_windows_numeric_diagnostics: "all" },
    { schema_version: 1, private_windows_numeric_diagnostics: ["bad repository"] },
    {
      schema_version: 1,
      private_windows_numeric_diagnostics: ["fongap-labs/app-source", "fongap-labs/app-source"],
    },
    { schema_version: 1, private_windows_numeric_diagnostics: [], additional_grants: true },
  ];
  for (const value of invalid) {
    assert.throws(
      () => allowPrivateWindowsNumericDiagnostic(value, "fongap-labs/app-source", true),
      /Central CI diagnostic/
    );
  }
});

const deltaWindowsScript = "tests/packs/delta/windows-desktop-ci.ps1";
const windowsRoots = {
  target_root: resolve("ci-target"),
  control_root: resolve("ci-control"),
  central_root: resolve("central-root"),
};

function windowsManifest(command: string[], runnerProfile = "windows-standard"): unknown {
  return manifestWith({}, [
    {
      id: "windows",
      runner_profile: runnerProfile,
      command,
      timeout_minutes: 90,
      capability_requests: ["source.read"],
    },
  ]);
}

test("trusted Windows CI resolves a manifest-declared PowerShell or Node command", () => {
  const powershell = resolveWindowsCommand(
    windowsManifest([
      "pwsh",
      "-NoProfile",
      "-File",
      "{central_root}/tests/packs/delta/windows-desktop-ci.ps1",
      "-TargetRoot",
      "{target_root}",
    ]),
    windowsRoots
  );
  assert.equal(powershell.script_root, "central_root");
  assert.equal(powershell.script_relative, deltaWindowsScript);
  assert.equal(powershell.command[3], join(windowsRoots.central_root, deltaWindowsScript));
  assert.equal(powershell.command[5], windowsRoots.target_root);

  const nodeCommand = resolveWindowsCommand(
    windowsManifest(
      ["node", "{target_root}/scripts/central-ci-windows.mjs", "{target_root}"],
      "windows-build"
    ),
    windowsRoots
  );
  assert.equal(nodeCommand.script_root, "target_root");
  assert.equal(nodeCommand.command[0], "node");
  assert.equal(
    nodeCommand.command[1],
    join(windowsRoots.target_root, "scripts/central-ci-windows.mjs")
  );
});

test("trusted Windows CI uses a safe central script fallback when no manifest job exists", () => {
  assert.equal(declaresWindowsJob(manifestWith({})), false);
  const resolved = resolveWindowsCommand(undefined, windowsRoots);
  assert.equal(resolved.script_root, "control_root");
  assert.equal(resolved.script_relative, ".github/scripts/central-ci.ps1");
  assert.deepEqual(resolved.command.slice(0, 3), ["pwsh", "-NoProfile", "-File"]);
  assert.equal(
    resolved.command[3],
    join(windowsRoots.control_root, ".github/scripts/central-ci.ps1")
  );
});

test("trusted Windows CI rejects unsupported execution profiles, programs, and script paths", () => {
  const unsafeCommands = [
    ["pwsh", "-Command", "Write-Output unsafe"],
    ["pwsh", "-File", "{central_root}/../../outside.ps1", "-TargetRoot", "{target_root}"],
    ["pwsh", "-File", "{unknown_root}/ci.ps1", "-TargetRoot", "{target_root}"],
    ["pwsh", "-File", "{central_root}/tests/{unknown}/ci.ps1", "-TargetRoot", "{target_root}"],
    ["node", "{central_root}/tests/packs/delta/windows-desktop-ci.ps1", "{target_root}"],
    ["cmd", "{central_root}/tests/packs/delta/ci.cmd", "{target_root}"],
    ["pwsh", "-File", "{central_root}/tests/packs/delta/windows-desktop-ci.ps1"],
  ];
  for (const command of unsafeCommands) {
    assert.throws(
      () => resolveWindowsCommand(windowsManifest(command), windowsRoots),
      /Trusted Windows CI/
    );
  }
  assert.throws(
    () =>
      resolveWindowsCommand(
        windowsManifest(
          [
            "pwsh",
            "-File",
            "{central_root}/tests/packs/delta/windows-desktop-ci.ps1",
            "{target_root}",
          ],
          "linux-standard"
        ),
        windowsRoots
      ),
    /Windows runner profile/
  );
});

test("registered Delta Windows test pack is a real trusted PowerShell file", () => {
  const source = readFileSync(deltaWindowsScript, "utf8");
  assert.match(source, /param\(/);
  assert.match(source, /build-delta-release\.ps1/);
  assert.match(source, /verify-delta-release\.mjs/);
  assert.ok(source.indexOf("build-delta-release.ps1") < source.indexOf("verify-delta-release.mjs"));
  assert.doesNotMatch(source, /DELTA_REUSE_ELECTRON_OUTPUT|package:win:x64:dir/);
  assert.doesNotMatch(source, /\.env\.windows/);
  assert.match(source, /delta-verify\.mjs/);
  assert.doesNotMatch(source, /delta-verify\.mjs[^\n]*--ci/);
  assert.match(source, /pnpm\.cmd/);
  assert.match(source, /Start-Process/);
  assert.match(source, /Delta Windows CI failed at stage: \$stage/);
  assert.match(source, /release-build/);
  assert.match(source, /release-acceptance/);
  const extractionIndex = source.indexOf("extract-packaging-asset.ts");
  const emptyDataIndex = source.indexOf("DELTA_PORTABLE_DATA_NOT_EMPTY");
  const acceptanceIndex = source.indexOf("verify-delta-release.mjs");
  assert.ok(
    extractionIndex >= 0 &&
      emptyDataIndex > extractionIndex &&
      emptyDataIndex < acceptanceIndex,
    "pristine extracted Data directory must be checked before acceptance creates user data"
  );
  assert.match(source, /relocated-executable-startup/);
  assert.doesNotMatch(source, /throw "Delta Windows CI command failed/);
});

test("trusted Windows CI CLI selects command mode with a positional argument", () => {
  const scratch = mkdtempSync(join(tmpdir(), "ci-windows-command-"));
  const targetRoot = join(scratch, "target");
  const controlRoot = join(scratch, "control");
  const centralRoot = join(scratch, "central");
  const controlScript = join(controlRoot, ".github", "scripts", "central-ci.ps1");
  mkdirSync(join(controlRoot, ".github", "scripts"), { recursive: true });
  writeFileSync(controlScript, "Write-Output 'Central CI'\n");

  try {
    const result = spawnSync(
      process.execPath,
      [
        resolve("scripts/resolve-ci-capabilities.ts"),
        "windows-command",
        "-",
        targetRoot,
        controlRoot,
        centralRoot,
      ],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0, result.stderr);
    const resolved = JSON.parse(result.stdout) as {
      command: string[];
      script_root: string;
      script_relative: string;
    };
    assert.equal(resolved.script_root, "control_root");
    assert.equal(resolved.script_relative, ".github/scripts/central-ci.ps1");
    assert.equal(resolved.command[3], controlScript);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
