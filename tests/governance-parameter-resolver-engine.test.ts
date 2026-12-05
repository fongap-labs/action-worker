import assert from "node:assert";
import { describe, test } from "node:test";
import {
  buildEnvMap,
  getParameter,
  requireParameter,
  validateParameterType,
} from "../scripts/governance-parameter-resolver-engine.ts";

describe("Governance Parameter Resolver Engine", () => {
  const params = {
    parameters: new Map([
      ["A", { name: "A", value: "1", source: "central-repo" as const }],
      ["B", { name: "B", value: "true", source: "target-env" as const, environment: "production" }],
    ]),
    conflicts: [],
    missing_required: [],
  };

  test("getParameter returns value or default", () => {
    assert.strictEqual(getParameter(params, "A"), "1");
    assert.strictEqual(getParameter(params, "C", "default"), "default");
    assert.strictEqual(getParameter(params, "C"), undefined);
  });

  test("requireParameter throws when missing", () => {
    assert.strictEqual(requireParameter(params, "A"), "1");
    assert.throws(() => requireParameter(params, "MISSING"), /Required parameter is missing/);
  });

  test("buildEnvMap prefixes correctly", () => {
    const env = buildEnvMap(params, "AW_");
    assert.strictEqual(env.AW_A, "1");
    assert.strictEqual(env.AW_B, "true");
  });

  test("validateParameterType works", () => {
    assert.ok(validateParameterType("hello", "string"));
    assert.ok(validateParameterType("42", "number"));
    assert.ok(!validateParameterType("not-a-number", "number"));
    assert.ok(validateParameterType("true", "boolean"));
    assert.ok(validateParameterType("false", "boolean"));
    assert.ok(!validateParameterType("yes", "boolean"));
    assert.ok(validateParameterType('{"a":1}', "json"));
    assert.ok(!validateParameterType("not json", "json"));
    assert.ok(validateParameterType("[1,2]", "array"));
    assert.ok(!validateParameterType('{"a":1}', "array"));
  });
});
