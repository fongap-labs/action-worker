import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import {
  runtimeVariableValues,
  scopedMcpHubVariables,
} from "../scripts/export-repository-variables.ts";

test("MCP Hub deploy receives only allowlisted nonsecret Variables", () => {
  const variables: Record<string, string> = scopedMcpHubVariables({
    AW_MCP_HUB_VAR_MCP_ACCESS_AUD: "aud-public",
    AW_MCP_HUB_VAR_MCP_AUTH_MODE: "cloudflare-mfa",
    AW_MCP_HUB_VAR_CLOUDFLARE_ACCOUNT_ID_SECONDARY: "0123456789abcdef0123456789abcdef",
    AW_MCP_HUB_VAR_MCP_D1_ID: "d1-uuid",
    AW_MCP_HUB_VAR_CLOUDFLARE_API_TOKEN_SECONDARY: "forbidden-variable-value",
    AW_MCP_HUB_VAR_MCP_TOTP_SECRET: "forbidden-totp-value",
    REPOSITORY_VARS_JSON: JSON.stringify({
      CLOUDFLARE_API_TOKEN_SECONDARY: "forbidden-variable-value",
      MCP_TOTP_SECRET: "forbidden-totp-value",
    }),
  });
  assert.deepEqual(variables, {
    CLOUDFLARE_ACCOUNT_ID_SECONDARY: "0123456789abcdef0123456789abcdef",
    MCP_D1_ID: "d1-uuid",
    MCP_ACCESS_AUD: "aud-public",
    MCP_AUTH_MODE: "cloudflare-mfa",
  });
  assert.equal(Object.hasOwn(variables, "CLOUDFLARE_API_TOKEN_SECONDARY"), false);
  assert.equal(Object.hasOwn(variables, "MCP_TOTP_SECRET"), false);
});

test("MCP Hub deploy cannot evaluate toJSON(vars) or export API Tokens as Variables", () => {
  const workflow = parse(readFileSync(".github/workflows/deploy-source-script.yml", "utf8")) as {
    jobs: Record<
      string,
      { steps: Array<{ name?: string; if?: string; env?: Record<string, string>; run?: string }> }
    >;
  };
  const steps = workflow.jobs.deploy?.steps ?? [];
  const normal = steps.find((s) => s.name === "Export scoped deployment variables");
  const mcp = steps.find((s) => s.name === "Export MCP Hub allowlisted Variables");
  assert.equal(
    normal?.if,
    "needs.prepare.outputs.source_repository != 'fongap-labs/mcp-hub' && needs.prepare.outputs.environment != 'beta'"
  );
  assert.equal(
    mcp?.if,
    "needs.prepare.outputs.source_repository == 'fongap-labs/mcp-hub' && needs.prepare.outputs.environment == 'production'"
  );
  const betaPlan = steps.find((s) => s.name === "Resolve authorized Beta Variable names");
  const beta = steps.find((s) => s.name === "Export authorized Beta Variables");
  assert.equal(betaPlan?.if, "needs.prepare.outputs.environment == 'beta'");
  assert.equal(betaPlan?.run, "node control/scripts/export-repository-variables.ts plan-beta");
  assert.equal(beta?.if, "needs.prepare.outputs.environment == 'beta'");
  assert.equal(beta?.run, "node control/scripts/export-repository-variables.ts");
  assert.equal(Object.keys(beta?.env ?? {}).length, 40);
  for (let index = 0; index < 40; index += 1) {
    const slot = String(index).padStart(2, "0");
    assert.equal(
      beta?.env?.[`AW_BETA_VAR_${slot}`],
      "${{ vars[steps.beta_variables.outputs.variable_" + slot + "] }}"
    );
  }
  assert.equal(beta?.env?.REPOSITORY_VARS_JSON, undefined);
  assert.equal(normal?.env?.REPOSITORY_VARS_JSON, "${{ toJSON(vars) }}");
  assert.equal(
    mcp?.env?.AW_MCP_HUB_VAR_CLOUDFLARE_ACCOUNT_ID_SECONDARY,
    "${{ vars.CLOUDFLARE_ACCOUNT_ID_SECONDARY }}"
  );
  assert.equal(mcp?.env?.AW_MCP_HUB_VAR_MCP_ACCESS_AUD, "${{ vars.MCP_ACCESS_AUD }}");
  assert.equal(mcp?.env?.AW_MCP_HUB_VAR_MCP_AUTH_MODE, "${{ vars.MCP_AUTH_MODE }}");
  assert.equal(mcp?.env?.REPOSITORY_VARS_JSON, undefined);
  assert.equal(mcp?.env?.AW_MCP_HUB_VAR_CLOUDFLARE_API_TOKEN_SECONDARY, undefined);
  assert.equal(mcp?.env?.AW_MCP_HUB_VAR_MCP_TOTP_SECRET, undefined);
  assert.equal(mcp?.run, "node control/scripts/export-repository-variables.ts");
  assert.equal(Object.keys(mcp?.env ?? {}).length, 11);
});


test("governance-only deploy grant Variables never reach source runtime exports", () => {
  assert.deepEqual(
    runtimeVariableValues({
      AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS: "{\"schema_version\":1,\"grants\":[]}",
      AW_RUNTIME_MODE: "production",
    }),
    { AW_RUNTIME_MODE: "production" }
  );
});
