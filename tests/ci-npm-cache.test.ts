import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const workflow = readFileSync(".github/workflows/validate-ci.yml", "utf8");
const contract = workflow.slice(
  workflow.indexOf("  contracts:"),
  workflow.indexOf("  private-sandbox-integration:")
);
const staticJob = workflow.slice(workflow.indexOf("  static:"), workflow.indexOf("  contracts:"));

test("CI contract job reuses trusted lockfile-scoped npm cache", () => {
  assert.match(contract, /uses: actions\/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1/);
  assert.match(contract, /node-version: \$\{\{ steps\.runtime\.outputs\.node \}\}\s+cache: npm/);
  assert.match(staticJob, /node-version: \$\{\{ steps\.runtime\.outputs\.node \}\}\s+cache: npm/);
  assert.doesNotMatch(contract, /restore-keys:/);
});

test("npm cache does not replace any contract verification or install", () => {
  assert.match(contract, /run: npm ci/);
  assert.match(contract, /run: npm test/);
  assert.match(contract, /run: python3 tests\/test-source-naming\.py/);
  assert.doesNotMatch(contract, /cache-hit/);
  const aggregate = workflow.slice(workflow.indexOf("  validate-merge:"));
  assert.match(aggregate, /needs:\s+- change-governance/);
  assert.match(aggregate, /\s+- contracts\s+/);
});

test("public Linux npm caches contain only downloads and require verified main to save", () => {
  const sandbox = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
  const linux = sandbox.slice(sandbox.indexOf("  linux:"), sandbox.indexOf("  windows:"));
  assert.match(
    linux,
    /Resolve public npm download cache[\s\S]*?if: inputs\.is_private == 'false' && inputs\.owner == 'fongap-labs'/
  );
  assert.match(linux, /path: \$\{\{ runner\.temp \}\}\/public-npm-cache\/_cacache/);
  assert.match(
    linux,
    /Save verified public npm download cache[\s\S]*?inputs\.pr_number == '0'[\s\S]*?steps\.public_npm_cache_seed\.outputs\.eligible == 'true'/
  );
  assert.match(linux, /git -C target diff --quiet HEAD -- package-lock\.json/);
  assert.match(linux, /ls-remote --exit-code .*refs\/heads\/main/);
  assert.doesNotMatch(linux, /restore-keys:/);
});
