import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { requiredCiJobsPassed } from "../scripts/ci-required-jobs.ts";

test("declared Windows must succeed; only undeclared Windows may be skipped", () => {
  assert.equal(requiredCiJobsPassed("success", "success", "success", "true"), true);
  assert.equal(requiredCiJobsPassed("success", "success", "skipped", "false"), true);
  for (const state of ["skipped", "failure", "cancelled", "", "pending"]) {
    assert.equal(requiredCiJobsPassed("success", "success", state, "true"), false);
  }
  assert.equal(requiredCiJobsPassed("success", "success", "success", "false"), false);
  for (const required of ["", "TRUE", "unknown"]) {
    assert.equal(requiredCiJobsPassed("success", "success", "success", required), false);
  }
});

test("missing, failed or skipped mandatory Linux and Security block the final gate", () => {
  for (const bad of ["failure", "skipped", "cancelled", "", "pending"]) {
    assert.equal(requiredCiJobsPassed(bad, "success", "success", "true"), false);
    assert.equal(requiredCiJobsPassed("success", bad, "success", "true"), false);
  }
});

test("fast-only runs require a successful security gate and intentionally skipped platform suites", () => {
  assert.equal(requiredCiJobsPassed("skipped", "success", "skipped", "true", "false"), true);
  assert.equal(requiredCiJobsPassed("skipped", "success", "skipped", "false", "false"), true);
  const invalidCases: Array<[string, string, string, string, string]> = [
    ["success", "success", "skipped", "true", "false"],
    ["skipped", "failure", "skipped", "true", "false"],
    ["skipped", "success", "failure", "true", "false"],
    ["skipped", "success", "skipped", "unknown", "false"],
    ["skipped", "success", "skipped", "true", ""],
  ];
  for (const [linux, security, windows, hasWindows, full] of invalidCases) {
    assert.equal(requiredCiJobsPassed(linux, security, windows, hasWindows, full), false);
  }
});

test("TypeScript and Rust share one required-CI-jobs expectation corpus", () => {
  const corpus = readFileSync(
    new URL("../rust-engine/corpus/required-ci-jobs-cases.txt", import.meta.url),
    "utf8"
  );
  for (const row of corpus.split(/\r?\n/).filter((line) => line.trim() !== "")) {
    const [linux, security, windows, hasWindows, full, expected] = row.split("\t");
    assert.equal(
      requiredCiJobsPassed(linux!, security!, windows!, hasWindows!, full),
      expected === "1",
      row
    );
  }
});

test("CI finalization actually invokes the strict verdict helper", () => {
  const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  const finalize = workflow.slice(
    workflow.indexOf("  finalize:"),
    workflow.indexOf("  prepare-failure:")
  );
  assert.match(finalize, /HAS_WINDOWS: \$\{\{ needs\.prepare\.outputs\.has_windows \}\}/);
  assert.match(finalize, /if node scripts\/ci-required-jobs\.ts/);
  assert.ok(finalize.includes("FULL_CI_REQUIRED: ${{ needs.prepare.outputs.full_ci_required }}"));
  assert.ok(
    finalize.includes(
      'if node scripts/ci-required-jobs.ts "$LINUX_RESULT" "$SECURITY_RESULT" "$WINDOWS_RESULT" "$HAS_WINDOWS" "$FULL_CI_REQUIRED"; then'
    )
  );
});
