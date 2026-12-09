import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildEnvMap,
  getParameter,
  requireParameter,
  resolveParameters,
  validateParameterType,
} from "../scripts/governance-param-resolver.ts";

const emptyIssues = {
  conflicts: [],
  conflicted_names: [],
  missing_required: [],
  invalid_values: [],
};

describe("Governance Parameter Resolver Engine", () => {
  const params = {
    parameters: new Map([
      [
        "A",
        {
          name: "A",
          value: "1",
          source: "defaults",
          repository: "fongap-labs/action-worker",
          scope: "repository" as const,
        },
      ],
      [
        "B",
        {
          name: "B",
          value: "true",
          source: "task",
          repository: "fongap-labs/action-worker",
          scope: "environment" as const,
          environment: "review",
        },
      ],
    ]),
    ...emptyIssues,
  };

  test("Reads values and defaults", () => {
    assert.strictEqual(getParameter(params, "A"), "1");
    assert.strictEqual(getParameter(params, "C", "default"), "default");
    assert.strictEqual(getParameter(params, "C"), undefined);
  });

  test("Rejects missing parameters", () => {
    assert.strictEqual(requireParameter(params, "A"), "1");
    assert.throws(() => requireParameter(params, "MISSING"), /Required parameter is missing/);
  });

  test("Prefixes environment keys", () => {
    const env = buildEnvMap(params, "AW_");
    assert.strictEqual(env.AW_A, "1");
    assert.strictEqual(env.AW_B, "true");
  });

  test("Checks parameter types", () => {
    assert.ok(validateParameterType("hello", "string"));
    assert.ok(!validateParameterType(" ", "string"));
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

  test("Resolves only declared parameters from explicit ordered scopes", async () => {
    const calls: string[] = [];
    const reader = async (path: string, token: string): Promise<unknown> => {
      assert.strictEqual(token, "fixture-token");
      calls.push(path);
      if (path.includes("/environments/review/")) {
        return {
          total_count: 2,
          variables: [
            { name: "RETRY_COUNT", value: "3" },
            { name: "FEATURE_FLAG", value: "true" },
          ],
        };
      }
      return {
        total_count: 2,
        variables: [
          { name: "PUBLIC_URL", value: "https://example.test" },
          { name: "UNDECLARED", value: "ignored" },
        ],
      };
    };
    const resolved = await resolveParameters(
      [
        {
          scope: "repository",
          source: "common-defaults",
          repository: "fongap-labs/action-worker",
        },
        {
          scope: "environment",
          source: "review",
          repository: "fongap-labs/action-worker",
          environment: "review",
        },
      ],
      [
        { name: "PUBLIC_URL", type: "string", required: true },
        { name: "RETRY_COUNT", type: "number", required: true },
        { name: "FEATURE_FLAG", type: "boolean" },
      ],
      "fixture-token",
      reader
    );

    assert.deepEqual(calls, [
      "repos/fongap-labs/action-worker/actions/variables?per_page=100&page=1",
      "repos/fongap-labs/action-worker/environments/review/variables?per_page=100&page=1",
    ]);
    assert.equal(resolved.parameters.size, 3);
    assert.deepEqual(buildEnvMap(resolved), {
      PUBLIC_URL: "https://example.test",
      RETRY_COUNT: "3",
      FEATURE_FLAG: "true",
    });
    assert.deepEqual(resolved.missing_required, []);
    assert.deepEqual(resolved.invalid_values, []);
  });

  test("Detects differing values without exposing their contents and blocks injection", async () => {
    const reader = async (path: string): Promise<unknown> => ({
      total_count: 1,
      variables: [{ name: "ENDPOINT", value: path.includes("/environments/") ? "new" : "old" }],
    });
    const resolved = await resolveParameters(
      [
        {
          scope: "repository",
          source: "base",
          repository: "fongap-labs/action-worker",
        },
        {
          scope: "environment",
          source: "production",
          repository: "fongap-labs/action-worker",
          environment: "production",
        },
      ],
      [{ name: "ENDPOINT", type: "string", required: true }],
      "fixture-token",
      reader
    );

    assert.deepEqual(resolved.conflicted_names, ["ENDPOINT"]);
    assert.deepEqual(resolved.conflicts, ["ENDPOINT: base -> production"]);
    assert.doesNotMatch(resolved.conflicts.join(" "), /old|new/);
    assert.throws(() => requireParameter(resolved, "ENDPOINT"), /conflicting values/);
    assert.throws(() => buildEnvMap(resolved), /conflicts/);
  });

  test("Propagates API permission failures instead of treating them as empty scopes", async () => {
    await assert.rejects(
      resolveParameters(
        [
          {
            scope: "repository",
            source: "target",
            repository: "fongap-labs/target",
          },
        ],
        [{ name: "TOKEN_NAME", type: "string", required: true }],
        "fixture-token",
        async () => {
          throw new Error("GitHub API returned HTTP 403: access forbidden.");
        }
      ),
      /HTTP 403/
    );
  });

  test("Rejects incomplete API responses and preserves pagination", async () => {
    await assert.rejects(
      resolveParameters(
        [
          {
            scope: "repository",
            source: "target",
            repository: "fongap-labs/target",
          },
        ],
        [{ name: "VALUE", type: "string" }],
        "fixture-token",
        async () => ({ message: "Resource not accessible by personal access token" })
      ),
      /Variables response is invalid/
    );

    const calls: string[] = [];
    const pagedReader = async (path: string): Promise<unknown> => {
      calls.push(path);
      if (path.endsWith("page=1")) {
        return {
          total_count: 101,
          variables: [
            { name: "FIRST", value: "a" },
            ...Array.from({ length: 99 }, (_, index) => ({
              name: "UNUSED_" + index,
              value: "x",
            })),
          ],
        };
      }
      return { total_count: 101, variables: [{ name: "LAST", value: "z" }] };
    };
    const resolved = await resolveParameters(
      [
        {
          scope: "repository",
          source: "target",
          repository: "fongap-labs/target",
        },
      ],
      [
        { name: "FIRST", type: "string", required: true },
        { name: "LAST", type: "string", required: true },
      ],
      "fixture-token",
      pagedReader
    );
    assert.equal(calls.length, 2);
    assert.equal(resolved.parameters.size, 2);
  });

  test("Rejects missing required and incorrectly typed parameters", async () => {
    const resolved = await resolveParameters(
      [
        {
          scope: "repository",
          source: "target",
          repository: "fongap-labs/target",
        },
      ],
      [
        { name: "PORT", type: "number", required: true },
        { name: "MISSING_URL", type: "string", required: true },
      ],
      "fixture-token",
      async () => ({ total_count: 1, variables: [{ name: "PORT", value: "not-a-number" }] })
    );
    assert.deepEqual(resolved.missing_required, ["MISSING_URL"]);
    assert.deepEqual(resolved.invalid_values, ["PORT"]);
    assert.throws(() => requireParameter(resolved, "PORT"), /invalid value/);
    assert.throws(() => buildEnvMap(resolved), /missing values/);
  });
});
