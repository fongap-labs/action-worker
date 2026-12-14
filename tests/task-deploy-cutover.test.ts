import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const policy = JSON.parse(readFileSync("policies/task-execution-modes.json", "utf8"));

test("deploy-only cutover uses runtime credential Environment grants", () => {
  const validator = readFileSync("scripts/validate-deploy-source.ts", "utf8");
  const resolver = readFileSync("scripts/select-deploy-credential-environment.ts", "utf8");
  assert.match(validator, /discoverDeployCredentialEnvironment\(/);
  assert.match(resolver, /AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS/);
  assert.match(resolver, /matching\.length !== 1/);
  assert.doesNotMatch(
    validator + resolver,
    /deploy-environments\.json|deploy-credential-environments\.json/
  );
});

test("deploy-only cutover revokes generic task credential grants without affecting other projects", () => {
  const taskSecrets = JSON.parse(readFileSync("policies/task-secrets.json", "utf8"));
  const deploySecrets = JSON.parse(readFileSync("policies/deploy-secrets.json", "utf8"));
  for (const key of policy.deploy_only as string[]) {
    const parts = key.split("/");
    const project = parts.pop()!;
    const source = parts.join("/");
    assert.equal(
      taskSecrets.tasks[source]?.[project],
      undefined,
      `Deploy-only project must not retain task credential grants: ${key}`
    );
    assert.ok(deploySecrets.deployments[key], `Deploy-only project needs deploy bindings: ${key}`);
  }
  assert.ok(taskSecrets.tasks["fongap-labs/internal-vault"]?.EngineSuite);
  assert.ok(taskSecrets.tasks["fongap-labs/internal-vault"]?.MarketBrief);
});
