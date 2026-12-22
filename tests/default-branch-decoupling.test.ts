import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

/**
 * Static guardrails for default-branch decoupling. They intentionally target
 * concrete coupling patterns (implicit target fallbacks and default-branch
 * inferred namespaces), never a blanket repository/branch string blacklist:
 * declarative policies, fixtures, docs and platform-required static references
 * remain valid.
 */
const implicitTargetFallbacks: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  {
    name: "workflow target falls back to static default branch",
    pattern:
      /target_branch\s*:\s*\$\{\{[^}]*\|\|\s*steps\.branch_policy\.outputs\.DEFAULT_BRANCH/,
  },
  {
    name: "requested branch falls back to static default branch",
    pattern: /REQUESTED_BRANCH\s*:\s*\$\{\{[^}]*\|\|\s*steps\.branch_policy\.outputs\.DEFAULT_BRANCH/,
  },
  {
    name: "repository dispatch target falls back to GitHub default branch",
    pattern: /TARGET_BRANCH\s*:\s*\$\{\{[^}]*\|\|\s*github\.event\.repository\.default_branch/,
  },
  {
    name: "shell or script target falls back to literal main/master",
    pattern:
      /(?:target_branch|REQUESTED_BRANCH|TARGET_BRANCH)\s*(?:\|\||\?\?)\s*["']?(?:main|master)["']?/i,
  },
  {
    name: "Rust dispatch falls back to policy default branch",
    pattern:
      /(?:default_branch\([^)]*\)\s*\.\s*(?:unwrap_or|unwrap_or_else)\s*\([^)]*["'](?:main|master)["']|(?:unwrap_or|unwrap_or_else)\([^)]*default_branch\([^)]*\))/s,
  },
];

export function findImplicitTargetFallbacks(source: string): string[] {
  return implicitTargetFallbacks
    .filter(({ pattern }) => pattern.test(source))
    .map(({ name }) => name);
}

test("generic execution workflows and target resolvers never fall back to a default branch", async () => {
  const guardedFiles = [
    ".github/workflows/central-ci-dispatch.yml",
    ".github/workflows/handle-pr-dispatch.yml",
    "scripts/intake-main-ci.ts",
    "scripts/intake-open-prs.ts",
    "scripts/resolve-pr-facts.ts",
    "scripts/private-ci-poller.ts",
    "rust-engine/src/branch-ci.rs",
    "rust-engine/src/dispatch.rs",
    "rust-engine/src/policy.rs",
  ];
  for (const file of guardedFiles) {
    const source = await readFile(file, "utf8");
    assert.deepEqual(findImplicitTargetFallbacks(source), [], file);
  }
});

test("the prevention guard detects violations and allows declarative records", () => {
  assert.deepEqual(
    findImplicitTargetFallbacks(
      "target_branch: ${{ steps.payload.outputs.target_branch || steps.branch_policy.outputs.DEFAULT_BRANCH }}"
    ),
    ["workflow target falls back to static default branch"]
  );
  assert.deepEqual(
    findImplicitTargetFallbacks(
      'const targetBranch = payload.target_branch || "main";'
    ),
    ["shell or script target falls back to literal main/master"]
  );
  assert.deepEqual(
    findImplicitTargetFallbacks(
      'let branch = policy.default_branch(repository).unwrap_or("main");'
    ),
    ["Rust dispatch falls back to policy default branch"]
  );
  // Declarative data that records governed branch identities is legitimate.
  assert.deepEqual(
    findImplicitTargetFallbacks(
      '{"default_branch":"custom","governed_branches":{"main":{"release_id":"delta"},"custom":{"release_id":"delta-custom"}}}'
    ),
    []
  );
  assert.deepEqual(
    findImplicitTargetFallbacks(
      "push to the default branch -> run-intake; push to another branch -> run-central-ci-ref"
    ),
    []
  );
});

test("central CI requires explicit targets and branch ref payloads carry target_branch", async () => {
  const central = await readFile(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.doesNotMatch(central, /steps\.branch_policy\.outputs\.DEFAULT_BRANCH/);
  assert.match(central, /REQUESTED_BRANCH: \$\{\{ github\.event\.client_payload\.target_branch \}\}/);
  assert.match(central, /Branch CI requires an explicit target_branch/);
  const intake = await readFile("scripts/intake-main-ci.ts", "utf8");
  assert.match(intake, /target_branch: targetBranch/);
  assert.match(intake, /repos\/\$\{repository\}/);
  const prIntake = await readFile("scripts/intake-open-prs.ts", "utf8");
  assert.match(prIntake, /target_branch: targetBranch/);
});

test("release validation binds CI evidence to the explicit source branch", async () => {
  const source = await readFile("rust-engine/src/main.rs", "utf8");
  const start = source.indexOf("fn validate_release_build_request_command");
  assert.ok(start >= 0, "release validation command must exist");
  const next = source.indexOf("\nfn ", start + 1);
  const body = source.slice(start, next < 0 ? undefined : next);
  assert.match(body, /expected_branch: Some\(branch\.as_str\(\)\)/);
});
