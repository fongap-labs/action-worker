import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  assertBetaDeployTrigger,
  betaDeployCredentialPlan,
  readBetaDeployPolicy,
  resolveBetaDeployTarget,
  selectBetaDeployVariables,
} from "../scripts/beta-deploy-authorization.ts";
import {
  betaVariableSources,
  scopedBetaDeployVariables,
} from "../scripts/export-repository-variables.ts";
import { buildScopedDeployEnvironment } from "../scripts/run-scoped-deploy.ts";
import { selectBetaDeployCredentialEnvironment } from "../scripts/select-deploy-credential-environment.ts";
import { assertExistingCredentialEnvironment } from "../scripts/deploy-credential.ts";
import { repositoryBranches } from "../scripts/branch-publication-policy.ts";

const repository = "fongap-labs/delta";
const target = {
  credential_environment: "beta-delta-ops",
  credentials: {
    API_TOKEN: { source: "BETA_DELTA_OPS_API_TOKEN", kind: "secret" },
    ACCOUNT_ID: { source: "BETA_DELTA_OPS_ACCOUNT_ID", kind: "variable" },
  },
};
const policy = { schema_version: 1, targets: { [repository]: target } };
const betaBranch = (repositoryBranches(repository).find((record) => !record.isDefault && record.channels.includes("beta")) ?? repositoryBranches(repository).find((record) => record.channels.includes("beta")))!.branch;

test("Beta target is explicitly authorized without fallback to production or another product", () => {
  assert.throws(() => resolveBetaDeployTarget(readBetaDeployPolicy(), repository, ""), /disabled/);
  assert.throws(() => resolveBetaDeployTarget(policy, repository, "other"), /disabled/);
  assert.throws(() =>
    resolveBetaDeployTarget(
      {
        ...policy,
        targets: { [repository]: { ...target, credential_environment: "example-ops" } },
      },
      repository,
      ""
    )
  );
  assert.deepEqual(selectBetaDeployCredentialEnvironment(policy, repository, ""), {
    credential_environment: "beta-delta-ops",
    create_deployment: false,
  });
  assert.throws(() => selectBetaDeployCredentialEnvironment(undefined, repository, ""));
});

test("Beta credentials and variables cannot fall back to a formal binding", () => {
  const selected = resolveBetaDeployTarget(policy, repository, "");
  const variables = selectBetaDeployVariables(selected, {
    BETA_DELTA_OPS_ACCOUNT_ID: "beta-account",
    ACCOUNT_ID: "prod-account",
    API_TOKEN: "prod-token",
    BETA_OTHER_OPS_ACCOUNT_ID: "other-account",
  });
  assert.deepEqual(variables, { BETA_DELTA_OPS_ACCOUNT_ID: "beta-account" });
  const required = new Set(["API_TOKEN", "ACCOUNT_ID"]);
  const plan = betaDeployCredentialPlan(selected, required, new Set(), variables);
  const env = buildScopedDeployEnvironment(
    { DEPLOY_ENVIRONMENT: "beta", DEPLOY_SOURCE_BRANCH: betaBranch },
    { schema_version: 1, secrets: plan },
    new Map([["API_TOKEN", "beta-token"]]),
    { ...variables, PRODUCTION_URL: "prod", API_TOKEN: "prod-token" }
  );
  assert.deepEqual(env, {
    DEPLOY_ENVIRONMENT: "beta",
    DEPLOY_SOURCE_BRANCH: betaBranch,
    ACCOUNT_ID: "beta-account",
    API_TOKEN: "beta-token",
  });
  assert.throws(() => betaDeployCredentialPlan(selected, required, new Set(), {}), /unavailable/);
  assert.throws(
    () => betaDeployCredentialPlan(selected, new Set(["OTHER_TOKEN"]), new Set(), {}),
    /not authorized/
  );
  assert.throws(() =>
    buildScopedDeployEnvironment(
      { DEPLOY_ENVIRONMENT: "production" },
      { schema_version: 1, secrets: plan },
      new Map(),
      variables
    )
  );
});

test("Beta Variables are staged only through authorized slots, never through the full context", () => {
  const selected = resolveBetaDeployTarget(policy, repository, "");
  assert.deepEqual(betaVariableSources(selected), ["BETA_DELTA_OPS_ACCOUNT_ID"]);
  assert.deepEqual(
    scopedBetaDeployVariables(selected, {
      AW_BETA_VAR_00: "beta-account",
      AW_BETA_VAR_01: "unapproved",
      BETA_DELTA_OPS_ACCOUNT_ID: "unexpected",
      REPOSITORY_VARS_JSON: JSON.stringify({ BETA_DELTA_OPS_ACCOUNT_ID: "wrong" }),
      ACCOUNT_ID: "production",
    }),
    { BETA_DELTA_OPS_ACCOUNT_ID: "beta-account" }
  );
  assert.deepEqual(scopedBetaDeployVariables(selected, { AW_BETA_VAR_00: "" }), {});
  const oversized = {
    ...selected,
    credentials: Object.fromEntries(
      Array.from({ length: 41 }, (_, index) => [
        `VAR_${index}`,
        { source: `BETA_DELTA_OPS_VAR_${index}`, kind: "variable" as const },
      ])
    ),
  };
  assert.throws(() => betaVariableSources(oversized), /fixed slot limit/);
});

test("Beta Environment must actually exist and have reviewers", async () => {
  const verify = (rules: unknown[]) =>
    assertExistingCredentialEnvironment(
      {
        async get() {
          return { name: "beta-example-ops", protection_rules: rules };
        },
      },
      "fongap-labs/action-worker",
      "beta-example-ops"
    );
  await assert.rejects(verify([]), /requires configured reviewers/);
  await verify([{ type: "required_reviewers", reviewers: [{ id: 1 }] }]);
});

test("manual Beta dispatch carries its trigger and never starts the stable write audit", () => {
  const workflow = readFileSync(".github/workflows/deploy-source-script.yml", "utf8");
  const manual = workflow
    .split("- name: Resolve manual deploy request")[1]
    ?.split("- name: Mint deploy source CI status token")[0];
  assert.match(manual ?? "", /source_branch: \$source_branch/);
  assert.match(manual ?? "", /trigger: "manual"/);
  const steps = parse(workflow).jobs.prepare.steps as Array<{ name: string; if?: string }>;
  const condition = steps.find((step) => step.name === "Attest the source stable write")?.if;
  assert.match(condition ?? "", /steps\.manual_request\.outputs\.source_role != 'beta' && steps\.dispatch_request\.outputs\.source_role != 'beta'/);
  const audit = workflow.split("  record_production_deployment:")[1];
  assert.match(audit ?? "", /needs\.prepare\.outputs\.environment == 'production'/);
});

test("scheduled Beta requires explicit permission on the existing credential target", () => {
  const manual = resolveBetaDeployTarget(policy, repository, "");
  const manifest = { automatic: false, schedule: ["0 12 * * *"] };
  assert.throws(() => assertBetaDeployTrigger(manual, "schedule", manifest));
  assert.throws(() => assertBetaDeployTrigger(manual, "manual", manifest));
  const grant = resolveBetaDeployTarget(
    { ...policy, targets: { [repository]: { ...target, allow_schedule: true } } },
    repository,
    ""
  );
  assert.doesNotThrow(() => assertBetaDeployTrigger(grant, "schedule", manifest));
  assert.throws(() => assertBetaDeployTrigger(grant, "push", { ...manifest, automatic: true }));
  assert.throws(() => assertBetaDeployTrigger(grant, "schedule", { ...manifest, schedule: [] }));
  const pushGrant = resolveBetaDeployTarget(
    { ...policy, targets: { [repository]: { ...target, allow_push: true } } },
    repository,
    ""
  );
  assert.doesNotThrow(() =>
    assertBetaDeployTrigger(pushGrant, "push", { automatic: true, schedule: [] })
  );
  assert.throws(() => assertBetaDeployTrigger(pushGrant, "schedule", manifest));
});
