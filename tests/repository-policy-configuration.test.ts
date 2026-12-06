import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import {
  assertRepositoryPoliciesMatch,
  readConfiguredRepositoryPolicyText,
} from "../scripts/repository-policy.ts";

const validPolicy = {
  "fongap-labs/action-worker": ["pr", "task"],
  "fongap-labs/private-fixture": ["pr"],
};

test("configured repository policy is normalized and limited to the organization", () => {
  const configuredPolicy = readConfiguredRepositoryPolicyText(JSON.stringify(validPolicy));
  assert.deepEqual(JSON.parse(configuredPolicy ?? ""), validPolicy);
  assert.equal(readConfiguredRepositoryPolicyText("  "), undefined);
});

test("configured policy matches the migration fallback independent of key and capability order", () => {
  const fallbackPolicy = {
    "fongap-labs/private-fixture": ["pr"],
    "fongap-labs/action-worker": ["task", "pr"],
  };
  assert.doesNotThrow(() => assertRepositoryPoliciesMatch(validPolicy, fallbackPolicy));
});

test("configured policy drift fails without echoing repository names", () => {
  const stalePolicy = {
    "fongap-labs/action-worker": ["pr", "task"],
    "fongap-labs/stale-private-fixture": ["pr"],
  };
  assert.throws(
    () => assertRepositoryPoliciesMatch(validPolicy, stalePolicy),
    (error: unknown) => {
      assert.match(String(error), /differs from the versioned migration fallback/);
      assert.doesNotMatch(String(error), /private-fixture|stale-private-fixture/);
      return true;
    }
  );
});

test("configured repository policy rejects invalid JSON and schemas without echoing repository names", () => {
  assert.throws(
    () => readConfiguredRepositoryPolicyText("{"),
    /AW_REPOSITORY_POLICY is invalid JSON/
  );
  assert.throws(
    () => readConfiguredRepositoryPolicyText(JSON.stringify({ "other/secret-fixture": ["pr"] })),
    (error: unknown) => {
      assert.match(String(error), /outside fongap-labs/);
      assert.doesNotMatch(String(error), /secret-fixture/);
      return true;
    }
  );
  assert.throws(
    () =>
      readConfiguredRepositoryPolicyText(
        JSON.stringify({ "fongap-labs/secret-fixture": ["admin"] })
      ),
    (error: unknown) => {
      assert.match(String(error), /invalid schema/);
      assert.doesNotMatch(String(error), /secret-fixture/);
      return true;
    }
  );
});

test("policy-reading jobs use the restricted governance environment", async () => {
  const intake = parse(await readFile(".github/workflows/intake.yml", "utf8")) as {
    jobs: Record<
      string,
      {
        environment?: { name?: string; deployment?: boolean };
        env?: Record<string, string>;
      }
    >;
  };
  for (const name of ["pull-requests", "main-ci", "main-writes"]) {
    assert.deepEqual(intake.jobs[name]?.environment, {
      name: "admin-ops",
      deployment: false,
    });
    assert.equal(intake.jobs[name]?.env?.AW_REPOSITORY_POLICY, "${{ vars.AW_REPOSITORY_POLICY }}");
  }

  const centralCi = parse(await readFile(".github/workflows/central-ci-dispatch.yml", "utf8")) as {
    jobs: Record<
      string,
      {
        environment?: { name?: string; deployment?: boolean };
        env?: Record<string, string>;
      }
    >;
  };
  assert.deepEqual(centralCi.jobs.prepare?.environment, {
    name: "admin-ops",
    deployment: false,
  });
  assert.equal(
    centralCi.jobs.prepare?.env?.AW_REPOSITORY_POLICY,
    "${{ vars.AW_REPOSITORY_POLICY }}"
  );
});
