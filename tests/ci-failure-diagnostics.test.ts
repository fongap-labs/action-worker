import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { readJobLog } from "../scripts/diagnose-ci-failure.ts";

test("job log retrieval decodes bounded UTF-8 text and rejects unavailable evidence", async (t) => {
  const detail = "2026-11-30T02:04:26Z ##[error]temporary network failure: ECONNRESET";
  let response = new Response(detail);
  t.mock.method(globalThis, "fetch", async () => response);
  const repository = "fongap-labs/action-worker";
  const job = { id: 42, name: "Central CI", conclusion: "failure" };
  const log = await readJobLog(repository, job.id, "test-token");
  assert.equal(log, detail);

  for (const unavailable of [
    new Response("ECONNRESET", { status: 403 }),
    new Response("ECONNRESET", { headers: { "content-length": "2097153" } }),
    new Response(new Uint8Array(2 * 1024 * 1024 + 1)),
    new Response(new Uint8Array([0xff])),
  ]) {
    response = unavailable;
    const missing = await readJobLog(repository, job.id, "test-token");
    assert.equal(missing, "");
  }
});

test("the existing merge gate remains mandatory and diagnostics run only after a failure", async () => {
  const workflow = await readFile(".github/workflows/validate-ci.yml", "utf8");
  assert.match(workflow, /- name: Aggregate merge gate/);
  assert.match(workflow, /- name: Classify failed steps\n\s+if: failure\(\)/);
  assert.match(workflow, /aw-engine" diagnose-ci-failure/);
  assert.match(workflow, /actions: read/);
  assert.doesNotMatch(workflow, /continue-on-error: true/);
});

test("non-critical style lint is advisory and cannot block the merge gate", async () => {
  const workflow = await readFile(".github/workflows/validate-ci.yml", "utf8");
  assert.match(
    workflow,
    /- name: Lint with Biome\n\s+# Style findings stay advisory[^\n]*\n\s+run: npm run lint \|\| echo "::warning::Biome lint findings are advisory/
  );
  assert.match(workflow, /- name: Type-check TypeScript\n\s+run: npm run typecheck/);
});
