import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Step = {
  name?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
};

test("signing bootstrap failure cannot prevent repository settings reconciliation", async () => {
  const source = await readFile(".github/workflows/apply-repository-settings.yml", "utf8");
  const workflow = parse(source) as {
    jobs: Record<string, { steps: Step[]; needs?: string | string[]; environment?: string }>;
  };
  const control = workflow.jobs["apply-control-plane"];
  const bootstrap = workflow.jobs["bootstrap-signing"];
  const matrix = workflow.jobs["apply-managed"];
  assert.ok(control);
  assert.ok(bootstrap);
  assert.ok(matrix);
  assert.equal(
    control.steps.some((step) => step.name === "Bootstrap status signing keyring"),
    false
  );
  assert.equal(
    bootstrap.steps.some((step) => step.name === "Bootstrap status signing keyring"),
    true
  );
  assert.deepEqual(bootstrap.environment, { name: "admin-ops", deployment: false });
  assert.equal(bootstrap.needs, "scope-settings");
  assert.equal(control.needs, "scope-settings");
  assert.deepEqual(matrix.needs, ["scope-settings", "resolve-managed"]);
  const signing = bootstrap.steps.find((step) => step.name === "Bootstrap status signing keyring");
  assert.equal(signing?.env?.GH_TOKEN, "${{ secrets.AW_ADMIN_TOKEN }}");
  assert.equal(signing?.env?.AW_STATUS_KEYRING, "${{ secrets.AW_STATUS_KEYRING }}");
  assert.equal(signing?.env?.AW_STATUS_TOKEN, "${{ secrets.AW_STATUS_TOKEN }}");
  assert.equal(
    signing?.env?.AW_DISPATCH_API_TOKEN,
    "${{ steps.bootstrap_dispatch.outputs.token }}"
  );
  assert.ok(bootstrap.steps.some((step) => step.name === "Mint status bootstrap dispatch token"));
});

test("AI Review model sync keeps gateway credentials in ai-gateway-ops and reuses a verified probe", async () => {
  const source = await readFile(".github/workflows/apply-repository-settings.yml", "utf8");
  const workflow = parse(source) as {
    jobs: Record<
      string,
      { steps: Step[]; needs?: string | string[]; environment?: { name: string; deployment: boolean } }
    >;
  };
  const verify = workflow.jobs["verify-ai-gateway"];
  const apply = workflow.jobs["apply-review-model"];
  assert.ok(verify);
  assert.ok(apply);
  assert.deepEqual(verify.environment, { name: "ai-gateway-ops", deployment: false });
  assert.deepEqual(apply.environment, { name: "admin-ops", deployment: false });
  assert.deepEqual(apply.needs, ["scope-settings", "verify-ai-gateway"]);
  const validate = verify.steps.find((step) => step.name === "Validate Audit-Code endpoint access");
  assert.equal(validate?.env?.AI_ENDPOINT_TOKEN, "${{ secrets.AIG_ACCESS_KEY_AGENT }}");
  assert.equal(validate?.env?.AI_ENDPOINT_REQUIRED_MODEL, "Audit-Code");
  const sync = apply.steps.find(
    (step) => step.name === "Apply AI Review model with verified gateway access"
  );
  assert.equal(sync?.env?.GH_TOKEN, "${{ secrets.AW_ADMIN_TOKEN }}");
  assert.equal(sync?.env?.AI_GATEWAY_ACCESS_VERIFIED, "true");
  assert.equal(sync?.env?.AI_GATEWAY_TOKEN, undefined);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const usesGatewayKey = JSON.stringify(job).includes("secrets.AIG_ACCESS_KEY_AGENT");
    assert.equal(usesGatewayKey, name === "verify-ai-gateway", name);
  }
});
