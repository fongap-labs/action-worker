import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  evaluateDeclaration,
  parseDependencyPolicy,
} from "../scripts/dependency-version-policy.ts";
import { defaultBranch, repositoryBranches } from "../scripts/branch-publication-policy.ts";

const stableBranch = defaultBranch("fongap-labs/action-worker");
const betaBranch = repositoryBranches("fongap-labs/action-worker").find(
  (record) => !record.isDefault && record.channels.includes("beta")
)!.branch;

const date = "2026-11-27";
const repo = "fongap-labs/ai-gateway";
const source = {
  schema_version: 1,
  mode: "advisory",
  default_class: "project",
  catalog: {
    "tool:node": { class: "toolchain", version: "24.22.3" },
    "tool:python": { class: "toolchain", version: "3.12" },
    "npm:react": { class: "framework", version: null },
  },
  exceptions: [
    {
      repository: repo,
      branch: betaBranch,
      dependency: "tool:node",
      declaration: "26.13.1",
      reason: "Compatibility test",
      expires_on: date,
    },
  ],
};

test("central version catalog validates and enforces the ratchet mode", () => {
  const policy = parseDependencyPolicy(
    JSON.parse(readFileSync("policies/dependency-versions.json", "utf8")),
    "fongap-labs"
  );
  assert.equal(policy.mode, "ratchet");
  assert.equal(policy.default_class, "project");
  assert.equal(policy.catalog.get("tool:node")?.version, "24.24.0");
  assert.equal(policy.catalog.get("tool:pnpm")?.version, "11.29.1");
  assert.equal(policy.catalog.get("npm:react")?.version, null);
  assert.equal(policy.catalog.get("npm:typescript")?.version, "7.0.2");
  for (const branch of [stableBranch] as const) {
    // The delta TypeScript compatibility exception was removed without renewal.
    assert.equal(
      evaluateDeclaration(policy, "fongap-labs/delta", branch, "npm:typescript", "^6.0.3", date),
      "range-review"
    );
    assert.equal(
      evaluateDeclaration(
        policy,
        "fongap-labs/delta",
        branch,
        "npm:typescript",
        "^6.0.3",
        "2027-01-01"
      ),
      "range-review"
    );
    assert.equal(
      evaluateDeclaration(policy, "fongap-labs/delta", branch, "npm:typescript", "^6.0.4", date),
      "range-review"
    );
    assert.equal(
      evaluateDeclaration(
        policy,
        "fongap-labs/delta",
        branch,
        "npm:typescript",
        "npm:typescript@7.0.2",
        date
      ),
      "matching"
    );
    assert.equal(
      evaluateDeclaration(
        policy,
        "fongap-labs/delta",
        branch,
        "npm:typescript",
        "npm:typescript@^6.0.3",
        date
      ),
      "range-review"
    );
  }
  assert.equal(
    evaluateDeclaration(
      policy,
      "fongap-labs/ai-gateway",
      stableBranch,
      "npm:typescript",
      "^6.0.3",
      date
    ),
    "range-review"
  );
});

test("exact declarations and minor series are compared without claiming range compatibility", () => {
  const policy = parseDependencyPolicy(source, "fongap-labs");
  assert.equal(
    evaluateDeclaration(policy, repo, stableBranch, "tool:node", "24.22.3", date),
    "matching"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, stableBranch, "tool:python", "3.12.1", date),
    "matching"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, stableBranch, "tool:node", ">=24", date),
    "range-review"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, stableBranch, "npm:react", "19.0.0", date),
    "observe"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, stableBranch, "npm:other", "1.0.0", date),
    "observe"
  );
});

test("exceptions are exact, branch scoped and expire without automatic extension", () => {
  const policy = parseDependencyPolicy(source, "fongap-labs");
  assert.equal(
    evaluateDeclaration(policy, repo, betaBranch, "tool:node", "26.13.1", date),
    "excepted"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, stableBranch, "tool:node", "26.13.1", date),
    "different"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, betaBranch, "tool:node", "26.13.1", "2026-11-28"),
    "different"
  );
  assert.equal(
    evaluateDeclaration(policy, "fongap-labs/other", betaBranch, "tool:node", "26.13.1", date),
    "different"
  );
  assert.equal(
    evaluateDeclaration(policy, repo, betaBranch, "tool:node", "26.13.2", date),
    "different"
  );
});

test("policy rejects wildcard, duplicate, foreign, malformed and unscoped exceptions", () => {
  const entry = source.exceptions[0]!;
  for (const exceptions of [
    [entry, entry],
    [{ ...entry, repository: "fongap-labs/*" }],
    [{ ...entry, repository: "other/project" }],
    [{ ...entry, branch: "*" }],
    [{ ...entry, declaration: "*" }],
    [{ ...entry, expires_on: "2026-02-30" }],
    [{ ...entry, reason: "" }],
    [{ ...entry, dependency: "npm:react" }],
  ]) {
    assert.throws(() => parseDependencyPolicy({ ...source, exceptions }, "fongap-labs"));
  }
  assert.throws(() => parseDependencyPolicy({ ...source, mode: "enforced" }, "fongap-labs"));
  assert.throws(() =>
    parseDependencyPolicy(
      { ...source, catalog: { "npm:react": { class: "framework", version: "19.0.0" } } },
      "fongap-labs"
    )
  );
});
