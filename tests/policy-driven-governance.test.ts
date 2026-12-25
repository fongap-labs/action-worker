import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  readDeployVariablePolicy,
  scopedMcpHubVariables,
  validateDeployVariablePolicy,
} from "../scripts/export-repository-variables.ts";
import { npmReleaseRepository } from "../scripts/npm-release-policy.ts";

const controlRepository = "fongap-labs/action-worker";
const businessRepo = /fongap-labs\/[a-z0-9._-]+/g;

function json(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("variable handoff policy declares exact granted rules and safe allowlists", () => {
  const grants = json("policies/repository-access.json").grants as Record<string, string[]>;
  const handoff = readDeployVariablePolicy();
  assert.equal(handoff.schema_version, 1);
  assert.ok("fongap-labs/ai-gateway" in handoff.deployments);
  assert.ok("fongap-labs/mcp-hub" in handoff.deployments);
  for (const repository of ["fongap-labs/ai-gateway", "fongap-labs/mcp-hub"]) {
    assert.ok(grants[repository]?.includes("deploy"), `${repository} lacks deploy capability`);
    assert.deepEqual(Object.keys(handoff.deployments[repository] ?? {}), ["production"]);
  }
  const gateway = handoff.deployments["fongap-labs/ai-gateway"]?.production;
  assert.equal(gateway?.credential_environment, "ai-gateway-ops");
  assert.equal(gateway?.variable_prefix, "AIG_");
  assert.deepEqual(gateway?.required_variables, ["AIG_MODELS_CONFIG"]);
  assert.deepEqual(
    gateway?.variable_sources,
    (json("policies/deploy-secrets.json").deployments as Record<string, Record<string, Record<string, unknown>>>)[
      "fongap-labs/ai-gateway"
    ]!.production!.variable_sources
  );
  const mcp = handoff.deployments["fongap-labs/mcp-hub"]?.production;
  assert.deepEqual(mcp?.public_variable_names, [
    "CLOUDFLARE_ACCOUNT_ID_SECONDARY",
    "MCP_D1_ID",
    "MCP_PUBLIC_URL",
    "MCP_ACTIVE_ID",
    "MCP_ACCESS_ISSUER",
    "MCP_ACCESS_AUD",
    "MCP_AUTH_MODE",
    "MCP_OAUTH_TTL",
    "GMC_WRITE_MODE",
    "GMC_CONTENT_MODE",
    "MCP_CRYPTO_SECRET_SYNC",
  ]);
  assert.equal(mcp?.public_variable_names?.includes("MCP_TOTP_SECRET"), false);
  assert.equal(mcp?.public_variable_names?.includes("CLOUDFLARE_API_TOKEN_SECONDARY"), false);
});

test("variable handoff policy validates strictly and fails closed", () => {
  const valid = readDeployVariablePolicy();
  assert.deepEqual(validateDeployVariablePolicy(valid), valid);
  const invalid = [
    { ...valid, schema_version: 2 },
    { ...valid, deployments: {} },
    {
      ...valid,
      deployments: structuredClone(valid.deployments),
    },
  ];
  const gateway = invalid[2]!.deployments as Record<string, Record<string, Record<string, unknown>>>;
  gateway["fongap-labs/ai-gateway"]!.production!.required_variables = [];
  for (const value of invalid) {
    assert.throws(() => validateDeployVariablePolicy(value), /invalid/);
  }
  const secretRule = structuredClone(valid);
  secretRule.deployments["fongap-labs/mcp-hub"]!.production!.public_variable_names = [
    "MCP_TOTP_SECRET",
  ];
  assert.throws(() => validateDeployVariablePolicy(secretRule), /invalid/);
});

test("policy loading is independent of the working directory", () => {
  const cwd = process.cwd();
  try {
    process.chdir("tests");
    assert.equal(readDeployVariablePolicy().schema_version, 1);
    assert.equal(npmReleaseRepository(), "fongap-labs/plugins");
  } finally {
    process.chdir(cwd);
  }
});

test("policy-driven scripts contain no hardcoded business repository names", () => {
  const files = [
    "scripts/export-repository-variables.ts",
    "scripts/npm-release-policy.ts",
    "scripts/release-npm-gate.ts",
    "scripts/release-npm-dispatch.ts",
    "scripts/republish-release-npm.ts",
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(businessRepo)) {
      assert.equal(match[0], controlRepository, `${file} hardcodes ${match[0]}`);
    }
  }
});

test("npm source repository stays consistent across policy, Rust gate and workflow", () => {
  const repository = npmReleaseRepository();
  assert.equal(repository, "fongap-labs/plugins");
  const grants = json("policies/repository-access.json").grants as Record<string, string[]>;
  assert.ok(grants[repository]?.includes("release-source"));
  assert.ok(grants[repository]?.includes("release-target"));
  const rust = readFileSync("rust-engine/src/release.rs", "utf8");
  assert.match(
    rust,
    new RegExp(`pub const NPM_RELEASE_REPOSITORY: &str = "${repository.replaceAll(".", "\\.")}";`)
  );
  const workflow = parse(readFileSync(".github/workflows/release-npm-auto.yml", "utf8")) as {
    jobs: Record<string, { if?: string }>;
  };
  const trigger = JSON.stringify(workflow.jobs);
  assert.equal(trigger.includes(repository), true);
  for (const message of [
    readFileSync("scripts/release-npm-gate.ts", "utf8"),
    readFileSync("scripts/republish-release-npm.ts", "utf8"),
  ]) {
    assert.equal(message.includes("fongap-labs/plugins"), false);
  }
});

test("workflow repository conditions only reference granted repositories", () => {
  const declared = new Set([
    controlRepository,
    ...Object.keys(json("policies/repository-access.json").grants as Record<string, unknown>),
  ]);
  for (const name of readdirSync(".github/workflows").filter((item) => item.endsWith(".yml"))) {
    const source = readFileSync(`.github/workflows/${name}`, "utf8");
    for (const line of source.split(/\r?\n/)) {
      if (!line.includes("needs.") && !line.includes("github.event.client_payload")) continue;
      for (const match of line.matchAll(businessRepo)) {
        assert.ok(declared.has(match[0]), `${name}: ${match[0]} is not granted`);
      }
    }
  }
});

test("MCP Hub public variable export uses the exact policy allowlist", () => {
  const policy = readDeployVariablePolicy();
  const names = policy.deployments["fongap-labs/mcp-hub"]?.production?.public_variable_names ?? [];
  const env = Object.fromEntries(names.map((name) => [`AW_MCP_HUB_VAR_${name}`, "public"]));
  env.AW_MCP_HUB_VAR_MCP_TOTP_SECRET = "forbidden";
  env.AW_MCP_HUB_VAR_CLOUDFLARE_API_TOKEN_SECONDARY = "forbidden";
  assert.deepEqual(
    Object.keys(scopedMcpHubVariables(env, policy)).sort(),
    [...names].sort()
  );
  assert.equal(Object.hasOwn(scopedMcpHubVariables(env, policy), "MCP_TOTP_SECRET"), false);
});
