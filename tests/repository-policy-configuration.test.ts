import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import {
  assertRepositoryPoliciesMatch,
  manualSourceRepository,
  assertRuntimeRepositoryPolicyConfigured,
  parseVersionedRepositoryPolicy,
  readConfiguredRepositoryPolicyText,
  readRepositoryPolicyContext,
  resolveRepositoryPolicyOwner,
} from "../scripts/repository-policy.ts";

const validPolicy = {
  "fongap-labs/action-worker": ["pr", "task"],
  "fongap-labs/private-fixture": ["pr"],
};

test("GitHub Actions fails closed when the protected repository policy is missing", () => {
  assert.throws(
    () => assertRuntimeRepositoryPolicyConfigured("  ", true),
    /AW_REPOSITORY_POLICY is required in GitHub Actions/
  );
  assert.doesNotThrow(() =>
    assertRuntimeRepositoryPolicyConfigured(JSON.stringify(validPolicy), true)
  );
  assert.doesNotThrow(() => assertRuntimeRepositoryPolicyConfigured("", false));
});

test("GitHub Actions does not use the versioned policy when its environment policy is missing", () => {
  const previous = {
    repository: process.env.GITHUB_REPOSITORY,
    owner: process.env.GITHUB_REPOSITORY_OWNER,
    actions: process.env.GITHUB_ACTIONS,
    policy: process.env.AW_REPOSITORY_POLICY,
  };
  try {
    process.env.GITHUB_REPOSITORY = "fongap-labs/action-worker";
    process.env.GITHUB_REPOSITORY_OWNER = "fongap-labs";
    process.env.GITHUB_ACTIONS = "true";
    delete process.env.AW_REPOSITORY_POLICY;
    assert.throws(
      () => readRepositoryPolicyContext(),
      /AW_REPOSITORY_POLICY is required in GitHub Actions/
    );
  } finally {
    if (previous.repository === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previous.repository;
    if (previous.owner === undefined) delete process.env.GITHUB_REPOSITORY_OWNER;
    else process.env.GITHUB_REPOSITORY_OWNER = previous.owner;
    if (previous.actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous.actions;
    if (previous.policy === undefined) delete process.env.AW_REPOSITORY_POLICY;
    else process.env.AW_REPOSITORY_POLICY = previous.policy;
  }
});

test("configured repository policy is normalized and limited to the organization", () => {
  const configuredPolicy = readConfiguredRepositoryPolicyText(
    JSON.stringify(validPolicy),
    "fongap-labs"
  );
  assert.deepEqual(JSON.parse(configuredPolicy ?? ""), validPolicy);
  assert.equal(readConfiguredRepositoryPolicyText("  ", "fongap-labs"), undefined);
});

test("repository policy owner comes from consistent native GitHub context", () => {
  assert.equal(resolveRepositoryPolicyOwner("example/action-worker", "example"), "example");
  assert.equal(resolveRepositoryPolicyOwner("", "example"), "example");
  assert.throws(
    () => resolveRepositoryPolicyOwner("other/action-worker", "example"),
    /owner context is invalid/
  );
  assert.throws(() => resolveRepositoryPolicyOwner("", ""), /owner context is unavailable/);
});

test("versioned policy metadata validates grants and exclusions against the runtime owner", () => {
  const context = parseVersionedRepositoryPolicy(
    {
      schema_version: 1,
      organization: "example",
      grants: { "example/action-worker": ["pr", "task"] },
      excluded_repositories: ["example/legacy"],
    },
    "example"
  );
  assert.deepEqual(context, {
    organization: "example",
    grants: { "example/action-worker": ["pr", "task"] },
    excluded_repositories: ["example/legacy"],
  });
  assert.throws(
    () =>
      parseVersionedRepositoryPolicy(
        {
          schema_version: 1,
          organization: "other",
          grants: { "other/private-fixture": ["pr"] },
          excluded_repositories: [],
        },
        "example"
      ),
    /schema is invalid/
  );
});

test("configured environment policy matches the versioned repository context", async () => {
  const versioned = JSON.parse(await readFile("policies/repository-access.json", "utf8")) as {
    grants: Record<string, string[]>;
    excluded_repositories: string[];
  };
  const previous = {
    repository: process.env.GITHUB_REPOSITORY,
    owner: process.env.GITHUB_REPOSITORY_OWNER,
    policy: process.env.AW_REPOSITORY_POLICY,
  };
  try {
    process.env.GITHUB_REPOSITORY = "fongap-labs/action-worker";
    process.env.GITHUB_REPOSITORY_OWNER = "fongap-labs";
    process.env.AW_REPOSITORY_POLICY = JSON.stringify(versioned.grants);
    assert.deepEqual(readRepositoryPolicyContext(), {
      organization: "fongap-labs",
      grants: versioned.grants,
      excluded_repositories: versioned.excluded_repositories,
    });
  } finally {
    if (previous.repository === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = previous.repository;
    if (previous.owner === undefined) delete process.env.GITHUB_REPOSITORY_OWNER;
    else process.env.GITHUB_REPOSITORY_OWNER = previous.owner;
    if (previous.policy === undefined) delete process.env.AW_REPOSITORY_POLICY;
    else process.env.AW_REPOSITORY_POLICY = previous.policy;
  }
});

test("configured policy matches the migration fallback independent of key and capability order", () => {
  const fallbackPolicy = {
    "fongap-labs/private-fixture": ["pr"],
    "fongap-labs/action-worker": ["task", "pr"],
  };
  assert.doesNotThrow(() => assertRepositoryPoliciesMatch(validPolicy, fallbackPolicy));
});

test("lagging configured policy is accepted until the Environment variable is synchronized", () => {
  const versioned = {
    "fongap-labs/action-worker": ["pr", "task"],
    "fongap-labs/new-fixture": ["pr"],
  };
  // The variable still holds the previous grants while the commit adds a repository.
  assert.doesNotThrow(() =>
    assertRepositoryPoliciesMatch({ "fongap-labs/action-worker": ["task", "pr"] }, versioned)
  );
  // Grants the versioned policy does not declare are still rejected.
  assert.throws(() =>
    assertRepositoryPoliciesMatch(
      { "fongap-labs/action-worker": ["pr", "task"], "fongap-labs/revoked-fixture": ["pr"] },
      versioned
    )
  );
  assert.throws(() =>
    assertRepositoryPoliciesMatch({ "fongap-labs/action-worker": ["pr", "task", "deploy"] }, versioned)
  );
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
    () => readConfiguredRepositoryPolicyText("{", "fongap-labs"),
    /AW_REPOSITORY_POLICY is invalid JSON/
  );
  assert.throws(
    () =>
      readConfiguredRepositoryPolicyText(
        JSON.stringify({ "other/secret-fixture": ["pr"] }),
        "fongap-labs"
      ),
    (error: unknown) => {
      assert.match(String(error), /outside the authorized owner/);
      assert.doesNotMatch(String(error), /secret-fixture/);
      return true;
    }
  );
  assert.throws(
    () =>
      readConfiguredRepositoryPolicyText(
        JSON.stringify({ "fongap-labs/secret-fixture": ["admin"] }),
        "fongap-labs"
      ),
    (error: unknown) => {
      assert.match(String(error), /invalid schema/);
      assert.doesNotMatch(String(error), /secret-fixture/);
      return true;
    }
  );
});

test("read-only organization audits use the shared repository policy context", async () => {
  for (const path of [
    "scripts/audit-dependency-inventory.ts",
    "scripts/audit-privacy-coverage.ts",
    "scripts/security-coverage-audit.ts",
    "scripts/propose-dependency-update.ts",
  ]) {
    const source = await readFile(path, "utf8");
    assert.match(source, /readRepositoryPolicyContext/);
    assert.equal(source.includes("policies/repository-access.json"), false);
  }
});

test("policy-reading jobs use scoped environments without admin-ops access", async () => {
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
  for (const name of [
    "task-sources",
    "task-schedules",
    "deploy-schedules",
    "skill-admissions",
    "security-scans",
  ]) {
    assert.deepEqual(intake.jobs[name]?.environment, {
      name: "governance-policy",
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

  for (const [path, jobName] of [
    ["deploy-source-script.yml", "prepare"],
    ["prune-stale-state.yml", "branches"],
    ["release-tool.yml", "sync"],
    ["task-source-dispatch.yml", "dispatch"],
  ] as const) {
    const workflow = parse(await readFile(`.github/workflows/${path}`, "utf8")) as {
      jobs: Record<
        string,
        {
          environment?: { name?: string; deployment?: boolean };
          env?: Record<string, string>;
        }
      >;
    };
    assert.deepEqual(workflow.jobs[jobName]?.environment, {
      name: "governance-policy",
      deployment: false,
    });
    assert.equal(
      workflow.jobs[jobName]?.env?.AW_REPOSITORY_POLICY,
      "${{ vars.AW_REPOSITORY_POLICY }}",
      `${path}: ${jobName}`
    );
  }
});

test("manual repository shorthand stays inside the control owner and cannot inject outputs", () => {
  assert.equal(manualSourceRepository("  product  ", "org"), "org/product");
  assert.equal(manualSourceRepository("org/product", "org"), "org/product");
  for (const input of ["", ".", "..", "other/product", "org/product/main", "https://github.com/org/product", "x\nowner=other"]) {
    assert.throws(() => manualSourceRepository(input, "org"));
  }
});
