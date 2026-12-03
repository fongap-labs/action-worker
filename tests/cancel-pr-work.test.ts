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
    /group: central-ci-\$\{\{ github\.event\.client_payload\.repository \}\}-\$\{\{ github\.event\.client_payload\.head_sha \}\}/
  );
  const section = cleanup.slice(cleanup.indexOf("  central-ci:"));
  assert.match(section, /if: needs\.validate\.outputs\.merged != 'true'/);
  assert.match(section, /cancel-in-progress: true/);
  assert.match(
    section,
    /target_branch == 'main' \|\| needs\.validate\.outputs\.target_branch == 'dev' \|\| needs\.validate\.outputs\.target_branch == 'next'/
  );
  assert.ok(
    section.includes(
      "${{ needs.validate.outputs.target_branch == 'dev' && '-dev' || needs.validate.outputs.target_branch == 'next' && '-next' || '' }}"
    )
  );
  assert.ok(
    ci.includes(
      "${{ github.event.client_payload.target_branch == 'dev' && '-dev' || github.event.client_payload.target_branch == 'next' && '-next' || '' }}"
    )
  );
  assert.match(cleanup, /target_branch="\$\(jq -r '\.base\.ref'/);
  assert.equal(cleanup.match(/gh api "repos\/\$REPOSITORY\/pulls\/\$PR_NUMBER"/g)?.length, 1);
});
