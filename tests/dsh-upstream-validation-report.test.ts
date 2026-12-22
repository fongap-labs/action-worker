import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const contract = JSON.parse(
  readFileSync(new URL("../contracts/dsh-upstream-validation-report.json", import.meta.url), "utf8")
) as Record<string, unknown>;

test("DSH validation report contract is a closed, versioned JSON Schema", () => {
  assert.equal(contract["$schema"], "https://json-schema.org/draft/2020-12/schema");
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
  assert.equal(
    (((allOf[0]?.if as Record<string, unknown>)?.properties as Record<string, Record<string, unknown>>)
      ?.mode?.const),
    "ci"
  );
  const ciProperties = (allOf[0]?.then as Record<string, unknown>).properties as Record<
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
  const ciTarget = ((contract.allOf as Array<Record<string, unknown>>)[0]?.then as Record<string, unknown>)
    .properties as Record<string, Record<string, Record<string, unknown>>>;
  for (const name of ["head_sha", "base_sha", "tested_sha"]) {
    assert.equal(ciTarget.target?.properties?.[name]?.$ref, "#/$defs/sha1");
  }
  assert.equal(ciTarget.upstream?.properties?.commit_sha?.$ref, "#/$defs/sha1");
  assert.equal(ciTarget.candidate?.properties?.lock_digest?.$ref, "#/$defs/sha256");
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
