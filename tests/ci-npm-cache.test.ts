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
  const downstream = workflow.slice(
    workflow.indexOf("  downstream-compatibility:"),
    workflow.indexOf("  validate-merge:")
  );
  const detect = downstream.indexOf("Detect central CI contract changes");
  const install = downstream.indexOf("Install deterministic contract tools");
  assert.ok(detect >= 0 && detect < install);
  assert.ok(
    downstream.includes(
      "Install deterministic contract tools\n        if: steps.ci_manifest_delta.outputs.release_required == 'true' || steps.ci_manifest_delta.outputs.required == 'true'"
    )
  );
  assert.equal(downstream.split("git diff --name-only --no-renames").length, 2);
  assert.ok(
    downstream.includes(
      "Compare affected public downstream declarations\n        if: steps.ci_manifest_delta.outputs.release_required == 'true'"
    )
  );
});

test("npm cache does not replace any contract verification or install", () => {
  assert.match(contract, /run: npm ci/);
  assert.match(
    contract,
    /run: AW_REPOSITORY_POLICY="\$\(jq -ce '\.grants' policies\/repository-access\.json\)" npm test/
  );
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
  assert.ok(linux.includes('baseline="$GITHUB_WORKSPACE/ci-control/package-lock.json"'));
  assert.ok(linux.includes('[[ -f "$baseline" && ! -L "$baseline" ]]'));
  assert.ok(linux.includes('"$baseline_digest" != "$digest"'));
  assert.match(
    linux,
    /Restore public npm baseline downloads[\s\S]*?inputs\.is_private == 'false' && steps\.public_npm_cache\.outputs\.cache-hit != 'true' && steps\.public_npm_cache_key\.outputs\.baseline != ''[\s\S]*?key: \$\{\{ steps\.public_npm_cache_key\.outputs\.baseline \}\}/
  );
  assert.match(
    linux,
    /Save verified public npm download cache[\s\S]*?inputs\.pr_number == '0'[\s\S]*?steps\.public_npm_cache_seed\.outputs\.eligible == 'true'/
  );
  assert.match(linux, /git -C target diff --quiet HEAD -- package-lock\.json/);
  assert.match(linux, /ls-remote --exit-code .*refs\/heads\/main/);
  assert.doesNotMatch(linux, /restore-keys:/);
});
