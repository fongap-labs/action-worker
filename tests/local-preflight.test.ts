import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { preflightSteps } from "../scripts/local-preflight.ts";

test("quick local preflight reuses focused existing deterministic checks", () => {
  const steps = preflightSteps("quick");
  assert.deepEqual(
    steps.map(({ command, args }) => [command, ...args].join(" ")),
    [
      "npm run typecheck",
      "npm run lint",
      "node --test tests/workflow-environments.test.ts tests/release-build-manifest.test.ts tests/release-attestation.test.ts",
    ]
  );
});

test("full local preflight does not duplicate or bypass central merge gates", () => {
  assert.deepEqual(preflightSteps("full"), [
    { command: "npm", args: ["run", "check"] },
  ]);
});

function runCli(...args: string[]) {
  // An absolute Node entrypoint and empty PATH ensure any accidentally
  // dispatched npm/node step cannot execute the actual test suite.
  const script = fileURLToPath(new URL("../scripts/local-preflight.ts", import.meta.url));
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 5000,
    env: { PATH: "", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
  });
}

test("preflight dry-run prints the actual command plan without launching checks", () => {
  for (const mode of ["quick", "full"] as const) {
    const result = runCli(mode, "--dry-run");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), {
      schema_version: 1,
      mode,
      dry_run: true,
      steps: preflightSteps(mode),
    });
  }
  assert.equal(JSON.parse(runCli("--dry-run").stdout).mode, "quick");
});

test("unknown or conflicting arguments fail before any execution", () => {
  for (const args of [["quick", "--dr-run"], ["quick", "full"], ["--dry-run", "--dry-run"]]) {
    const result = runCli(...args);
    assert.equal(result.status, 64, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Usage:/);
  }
});

test("help is available without executing checks", () => {
  const result = runCli("--help");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--dry-run/);
  assert.doesNotMatch(result.stdout, /Local checks passed/);
});
