import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const cleanup = readFileSync(".github/workflows/cancel-pr-work.yml", "utf8");
const governance = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
const ci = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");

test("abandoned PR cleanup uses the exact running governance concurrency key", () => {
  assert.match(
    cleanup,
    /group: pr-governance-\$\{\{ needs\.validate\.outputs\.repository \}\}-\$\{\{ needs\.validate\.outputs\.pr_number \}\}/
  );
  assert.match(governance, /group: pr-governance-/);
  assert.doesNotMatch(cleanup, /group: pr-governance-[^\n]*head_sha/);
});

test("central CI cleanup uses the pinned head and preserves merged revisions", () => {
  assert.match(
    cleanup,
    /group: central-ci-\$\{\{ needs\.validate\.outputs\.repository \}\}-\$\{\{ needs\.validate\.outputs\.head_sha \}\}/
  );
  assert.match(
    ci,
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ github\.event\.client_payload\.base_sha \|\| github\.event\.client_payload\.merge_group_base_sha \|\| github\.event\.client_payload\.head_sha \}\}-\$\{\{ github\.event\.client_payload\.head_sha \}\}/
  );
  const section = cleanup.slice(cleanup.indexOf("  central-ci:"));
  assert.match(
    section,
    /if: needs\.validate\.outputs\.merged != 'true' && needs\.validate\.outputs\.target_governed == 'true'/
  );
  assert.match(section, /cancel-in-progress: true/);
  // Branch roles were replaced by repository-scoped governed branch records.
  assert.doesNotMatch(section, /target_role|unmanaged/);
  assert.match(cleanup, /target_branch="\$\(jq -r '\.base\.ref'/);
  assert.equal(cleanup.match(/gh api "repos\/\$REPOSITORY\/pulls\/\$PR_NUMBER"/g)?.length, 1);
});

test("superseded PR CI cancellation matches the central base/head concurrency identity", () => {
  assert.match(
    governance,
    /base_sha: \$\{\{ steps\.facts\.outputs\.base_sha \}\}/
  );
  assert.match(
    governance,
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ needs\.govern\.outputs\.base_sha \|\| matrix\.head \}\}-\$\{\{ matrix\.head \}\}/
  );
  assert.match(
    ci,
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ github\.event\.client_payload\.base_sha \|\| github\.event\.client_payload\.merge_group_base_sha \|\| github\.event\.client_payload\.head_sha \}\}-\$\{\{ github\.event\.client_payload\.head_sha \}\}/
  );
});
