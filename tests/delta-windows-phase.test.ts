import assert from "node:assert/strict";
import { test } from "node:test";
import { resolvePhaseInvocation, runBoundedCommand } from "../scripts/delta-windows-phase.ts";

test("bounded Windows phase preserves child success and failure codes", async () => {
  assert.equal(
    await runBoundedCommand("test", process.execPath, ["-e", "process.exit(0)"], 10_000),
    0
  );
  assert.equal(
    await runBoundedCommand("test", process.execPath, ["-e", "process.exit(7)"], 10_000),
    7
  );
});

test("bounded Windows phase terminates a stalled child and fails closed", async () => {
  const code = await runBoundedCommand(
    "test",
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)"],
    250
  );
  assert.equal(code, 124);
});

test("trusted Windows packaging names are explicitly injected into the bounded child", () => {
  const result = resolvePhaseInvocation(
    "release-build",
    [
      "--trusted-package-names",
      "Delta-win-x64.zip",
      "Delta.exe",
      "delta.exe",
      "delta.cmd",
      "delta",
      "Delta",
      "pwsh.exe",
      "-NoProfile",
    ],
    { AW_PACKAGE_ARCHIVE: "stale.zip" }
  );
  assert.ok(result);
  assert.deepEqual(result.packageNames, {
    ARCHIVE: "Delta-win-x64.zip",
    LAUNCHER: "Delta.exe",
    EXECUTABLE: "delta.exe",
    CLI: "delta.cmd",
    COMMAND: "delta",
    PRODUCTROOT: "Delta",
  });
  assert.equal(result.command, "pwsh.exe");
  assert.deepEqual(result.args, ["-NoProfile"]);
  assert.deepEqual(
    [
      result.env.AW_PACKAGE_ARCHIVE,
      result.env.AW_PACKAGE_LAUNCHER,
      result.env.AW_PACKAGE_EXECUTABLE,
      result.env.AW_PACKAGE_CLI,
      result.env.AW_PACKAGE_COMMAND,
      result.env.AW_PACKAGE_PRODUCTROOT,
    ],
    ["Delta-win-x64.zip", "Delta.exe", "delta.exe", "delta.cmd", "delta", "Delta"]
  );
});

test("trusted Windows package name handoff rejects malformed and wrong-phase arguments", () => {
  const tokens = [
    "--trusted-package-names",
    "Delta-win-x64.zip",
    "Delta.exe",
    "delta.exe",
    "delta.cmd",
    "delta",
    "Delta",
    "pwsh.exe",
  ];
  assert.equal(resolvePhaseInvocation("release-acceptance", tokens), null);
  assert.equal(resolvePhaseInvocation("release-build", tokens.slice(0, -2)), null);
  assert.equal(
    resolvePhaseInvocation("release-build", [
      ...tokens.slice(0, 1),
      "Delta-win-x64.zip",
      "../unsafe.exe",
      ...tokens.slice(3),
    ]),
    null
  );
  assert.deepEqual(resolvePhaseInvocation("release-acceptance", ["node.exe", "verify.mjs"], {}), {
    command: "node.exe",
    args: ["verify.mjs"],
    env: {},
  });
});

test("Windows release bridge delivers all names to the actual PowerShell process", {
  skip: process.platform !== "win32",
}, async () => {
  const { fileURLToPath } = await import("node:url");
  const bridge = fileURLToPath(new URL("../scripts/delta-windows-phase.ts", import.meta.url));
  const names = ["Delta-win-x64.zip", "Delta.exe", "delta.exe", "delta.cmd", "delta", "Delta"];
  const probe = [
    "$expected = @('Delta-win-x64.zip','Delta.exe','delta.exe','delta.cmd','delta','Delta')",
    "$keys = @('ARCHIVE','LAUNCHER','EXECUTABLE','CLI','COMMAND','PRODUCTROOT')",
    "for ($i = 0; $i -lt $keys.Count; $i++) {",
    "  if ([Environment]::GetEnvironmentVariable(('AW_PACKAGE_' + $keys[$i]), 'Process') -cne $expected[$i]) { exit 9 }",
    "}",
    "exit 0",
  ].join("\n");
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("AW_PACKAGE_")) delete env[key];
  }
  assert.equal(
    await runBoundedCommand(
      "test",
      process.execPath,
      [
        bridge,
        "release-build",
        "30",
        "--trusted-package-names",
        ...names,
        "pwsh.exe",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(probe, "utf16le").toString("base64"),
      ],
      40_000,
      env
    ),
    0
  );
});
