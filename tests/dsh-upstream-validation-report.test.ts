import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

const contract = JSON.parse(
  readFileSync(new URL("../contracts/dsh-upstream-validation-report.json", import.meta.url), "utf8")
) as Record<string, unknown>;
const ajv = new Ajv2020({ allErrors: true, strict: false });
const addFormats = createRequire(import.meta.url)("ajv-formats") as typeof import("ajv-formats").default;
addFormats(ajv);
const validate = ajv.compile(contract);

const sha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
function report(status: "BLOCKED" | "PASS"): Record<string, unknown> {
  return {
    schema_version: "1.0",
    overall_status: status,
    tier: "L1",
    target: {
      repository: "fongap-labs/delta",
      branch: "custom",
      pr_number: 42,
      head_sha: sha,
      base_sha: sha,
      tested_sha: sha,
    },
    upstream: { repository: "deepseek-ai/deepseek-harness", version: null, tag: "dsh-v0.3.0-rc.4", commit_sha: sha },
    baseline: { version: "0.2.3-alpha.2", commit_sha: sha, lock_digest: digest, cache_key: null, cached: false },
    candidate: { version: null, tag: "dsh-v0.3.0-rc.4", commit_sha: sha, digest: null, lock_digest: null },
    execution: {
      mode: "ci",
      run_id: "123456",
      run_attempt: 1,
      workflow_ref: "fongap-labs/delta/.github/workflows/dsh-upstream-validation.yml@refs/heads/custom",
      verifier_sha: sha,
      policy_digest: digest,
      test_digest: digest,
      environment_digest: digest,
    },
    checks: [{
      id: "candidate.identity",
      layer: "L1",
      platform: null,
      required: true,
      status: status === "PASS" ? "PASS" : "BLOCKED",
      error_code: status === "PASS" ? null : "UPSTREAM_SOURCE_CHANGED",
      reason: status === "PASS" ? null : "Source review is still required.",
    }],
    blocking_reasons: status === "PASS" ? [] : ["UPSTREAM_SOURCE_CHANGED"],
    resource_usage: { os_matrix: ["linux-x64"], duration_seconds: 1.5, runner_minutes: null },
    artifacts: [],
    generated_at: "2026-12-23T00:00:00.000Z",
  };
}

test("DSH validation report contract is a closed, versioned JSON Schema", () => {
  assert.equal(contract.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(contract.additionalProperties, false);
  assert.deepEqual(contract.required, [
    "schema_version",
    "overall_status",
    "tier",
    "target",
    "upstream",
    "baseline",
    "candidate",
    "execution",
    "checks",
    "blocking_reasons",
    "resource_usage",
    "artifacts",
    "generated_at",
  ]);
  assert.equal((contract.properties as Record<string, Record<string, unknown>>).schema_version?.const, "1.0");
});

test("CI execution identity is required by the report schema", () => {
  const execution = (contract.$defs as Record<string, Record<string, unknown>>).execution;
  assert.ok(execution);
  const allOf = execution.allOf as Array<Record<string, unknown>>;
  assert.equal(allOf.length, 1);
  const executionCondition = allOf[0];
  assert.ok(executionCondition);
  assert.equal(
    ((executionCondition.if as Record<string, unknown>).properties as Record<string, Record<string, unknown>>)
      .mode?.const,
    "ci"
  );
  const ciProperties = (executionCondition.then as Record<string, unknown>).properties as Record<
    string,
    Record<string, unknown>
  >;
  for (const name of [
    "run_id",
    "run_attempt",
    "workflow_ref",
    "verifier_sha",
    "policy_digest",
    "test_digest",
    "environment_digest",
  ]) {
    assert.ok(ciProperties[name], `CI identity is missing ${name}`);
  }
  const reportCondition = (contract.allOf as Array<Record<string, unknown>>)[0];
  assert.ok(reportCondition);
  type Constraint = { $ref?: unknown; properties?: Record<string, Constraint> };
  const ciTarget = (reportCondition.then as Record<string, unknown>).properties as Record<string, Constraint>;
  for (const name of ["head_sha", "base_sha", "tested_sha"]) {
    assert.equal(ciTarget.target?.properties?.[name]?.$ref, "#/$defs/sha1");
  }
  assert.equal(ciTarget.upstream?.properties?.commit_sha?.$ref, "#/$defs/sha1");
  assert.equal(ciTarget.baseline?.properties?.lock_digest?.$ref, "#/$defs/sha256");
  assert.equal(ciTarget.candidate?.properties?.commit_sha?.$ref, "#/$defs/sha1");
});

test("report check and artifact evidence require immutable identities", () => {
  const defs = contract.$defs as Record<string, Record<string, unknown>>;
  const check = defs.check;
  const artifact = defs.artifact;
  assert.ok(check);
  assert.ok(artifact);
  assert.ok((check.required as string[]).includes("id"));
  assert.ok((check.required as string[]).includes("status"));
  assert.ok((artifact.required as string[]).includes("digest"));
  assert.equal((defs.sha1 as Record<string, unknown>).pattern, "^[0-9a-f]{40}$");
  assert.equal((defs.sha256 as Record<string, unknown>).pattern, "^sha256:[0-9a-f]{64}$");
});

test("Draft 2020-12 schema accepts blocked CI evidence without candidate digests", () => {
  assert.equal(validate(report("BLOCKED")), true, JSON.stringify(validate.errors));
});

test("a CI PASS requires candidate and candidate-lock SHA-256 digests", () => {
  const incomplete = report("PASS");
  assert.equal(validate(incomplete), false);
  const complete = report("PASS");
  complete.candidate = { version: null, tag: "dsh-v0.3.0-rc.4", commit_sha: sha, digest, lock_digest: digest };
  assert.equal(validate(complete), true, JSON.stringify(validate.errors));
});
