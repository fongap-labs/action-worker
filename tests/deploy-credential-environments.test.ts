import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  discoverDeployCredentialEnvironment,
  parseCredentialEnvironmentGrantValue,
  selectDeployCredentialEnvironment,
} from "../scripts/select-deploy-credential-environment.ts";

const routes = JSON.parse(readFileSync("policies/deploy-credential-environments.json", "utf8"));
const grants = JSON.parse(readFileSync("policies/deploy-environments.json", "utf8"))
  .repositories as Record<string, string[]>;

test("only approved source product switches credential ownership to existing ops", () => {
  assert.deepEqual(
    selectDeployCredentialEnvironment(
      routes,
      grants,
      "fongap-labs/internal-vault",
      "FongapCDN",
      "production"
    ),
    { credential_environment: "internal-vault-ops", create_deployment: false }
  );
  assert.deepEqual(
    selectDeployCredentialEnvironment(routes, grants, "fongap-labs/ai-gateway", "", "production"),
    { credential_environment: "ai-gateway-ops", create_deployment: false }
  );
  assert.deepEqual(
    selectDeployCredentialEnvironment(routes, grants, "fongap-labs/mcp-hub", "", "production"),
    { credential_environment: "mcp-hub-ops", create_deployment: false }
  );
  for (const [repo, product] of [["fongap-labs/internal-vault", "server-edge"]] as const) {
    assert.deepEqual(
      selectDeployCredentialEnvironment(routes, grants, repo, product, "production"),
      {
        credential_environment: "production",
        create_deployment: true,
      }
    );
  }
  for (const [repo, product, environment] of [
    ["fongap-labs/internal-vault", "FongapCDN", "admin-ops"],
    ["fongap-labs/internal-vault", "Unapproved", "production"],
    ["fongap-labs/external-vault", "FongapCDN", "production"],
    ["fongap-labs/internal-vault", "../FongapCDN", "production"],
  ] as const) {
    assert.throws(
      () => selectDeployCredentialEnvironment(routes, grants, repo, product, environment),
      /not authorized/
    );
  }
});

// Route metadata is not the final Deployment gate: the workflow expression also
// checks the resolved target environment before creating any Deployment record.
test("future non-production deploy targets are restricted by the workflow gate", () => {
  const extendedGrants = {
    ...grants,
    "fongap-labs/mcp-hub": ["production", "staging", "dev", "mcp-hub-ops"],
  };
  for (const environment of ["staging", "dev", "mcp-hub-ops"]) {
    assert.deepEqual(
      selectDeployCredentialEnvironment(
        routes,
        extendedGrants,
        "fongap-labs/mcp-hub",
        "",
        environment
      ),
      { credential_environment: environment, create_deployment: true }
    );
  }
});

test("credential routes fail closed for unauthorized policy edits and cross-owner ops access", () => {
  for (const bad of [
    null,
    {},
    { schema_version: 2, routes: {} },
    { schema_version: 1, routes: { "fongap-labs/other": { production: "internal-vault-ops" } } },
    {
      schema_version: 1,
      routes: { "fongap-labs/internal-vault/FongapCDN": { staging: "internal-vault-ops" } },
    },
    {
      schema_version: 1,
      routes: { "fongap-labs/internal-vault/FongapCDN": { production: "production" } },
    },
    {
      schema_version: 1,
      routes: { "fongap-labs/internal-vault/FongapCDN": { production: "../ops" } },
    },
    {
      schema_version: 1,
      routes: {
        "fongap-labs/internal-vault/FongapCDN": { production: "shared-ops" },
        "fongap-labs/ai-gateway": { production: "shared-ops" },
      },
    },
    {
      schema_version: 1,
      routes: {
        "fongap-labs/ai-gateway": { production: "ai-gateway-ops" },
        "fongap-labs/mcp-hub": { production: "ai-gateway-ops" },
      },
    },
  ]) {
    assert.throws(
      () =>
        selectDeployCredentialEnvironment(
          bad,
          grants,
          "fongap-labs/internal-vault",
          "FongapCDN",
          "production"
        ),
      /invalid|grant|owners/
    );
  }
});

test("central deployment uses ops only for authorized credential read and records production separately", () => {
  const workflow = parse(readFileSync(".github/workflows/deploy-source-script.yml", "utf8")) as {
    on?: {
      workflow_dispatch?: {
        inputs?: Record<
          string,
          { description?: string; required?: boolean; type?: string; default?: boolean }
        >;
      };
    };
    jobs: Record<
      string,
      {
        if?: string;
        environment?: unknown;
        needs?: string[];
        permissions?: Record<string, string>;
        outputs?: Record<string, string>;
        steps?: Array<{
          id?: string;
          name?: string;
          uses?: string;
          run?: string;
          if?: string;
          env?: Record<string, string>;
          with?: Record<string, string>;
        }>;
      }
    >;
  };
  const prepare = workflow.jobs.prepare;
  const deploy = workflow.jobs.deploy;
  const record = workflow.jobs.record_production_deployment;
  assert.ok(prepare && deploy && record);
  const mintAction = parse(readFileSync(".github/actions/mint-app-token/action.yml", "utf8")) as {
    inputs?: Record<string, { required?: boolean }>;
    runs?: { steps?: Array<{ with?: Record<string, string> }> };
  };
  assert.equal(mintAction.inputs?.["permission-environments"]?.required, false);
  assert.equal(
    mintAction.runs?.steps?.find((step) => step.with?.["permission-environments"] !== undefined)
      ?.with?.["permission-environments"],
    "${{ inputs.permission-environments }}"
  );
  const gatewayVariables = workflow.jobs.gateway_variables;
  assert.ok(gatewayVariables);
  const preflightToken = prepare.steps?.find(
    (step) => step.name === "Mint cross-repository deploy preflight read token"
  );
  assert.equal(preflightToken?.id, "app_read");
  assert.equal(preflightToken?.with?.["permission-environments"], "read");
  assert.equal(
    preflightToken?.with?.repositories,
    "${{ format('{0},{1}', github.event.repository.name, steps.api_scope.outputs.repository_name) }}"
  );
  assert.deepEqual(workflow.on?.workflow_dispatch?.inputs?.validation_only, {
    description: "Validate deployment authorization and credential Environment without deploying",
    required: false,
    type: "boolean",
    default: false,
  });
  assert.equal(
    prepare.outputs?.validation_only,
    "${{ github.event_name == 'workflow_dispatch' && inputs.validation_only }}"
  );
  assert.match(gatewayVariables.if ?? "", /validation_only != 'true'/);
  assert.match(deploy.if ?? "", /validation_only != 'true'/);
  assert.equal(
    prepare.outputs?.credential_environment,
    "${{ steps.credentials.outputs.credential_environment }}"
  );
  assert.equal(
    prepare.outputs?.create_deployment,
    "${{ steps.credentials.outputs.create_deployment }}"
  );
  const validateAt = prepare.steps?.findIndex((step) => step.name === "Validate deploy source");
  const credentialsAt = prepare.steps?.findIndex(
    (step) => step.name === "Resolve approved credential Environment for deployment"
  );
  assert.ok(validateAt !== undefined && credentialsAt !== undefined && credentialsAt > validateAt);
  const credentialStep = prepare.steps?.[credentialsAt!];
  assert.equal(credentialStep?.run, "node scripts/select-deploy-credential-environment.ts");
  assert.equal(prepare.permissions?.actions, "read");
  assert.deepEqual(credentialStep?.env, {
    AW_SOURCE_TOKEN: "${{ steps.app_read.outputs.token }}",
    AW_CONTROL_TOKEN: "${{ steps.app_read.outputs.token }}",
    DEPLOY_SOURCE_REPOSITORY: "${{ steps.source.outputs.source_repository }}",
    DEPLOY_PRODUCT: "${{ steps.source.outputs.product }}",
    DEPLOY_ENVIRONMENT: "${{ steps.source.outputs.environment }}",
  });
  const verifyAt = prepare.steps?.findIndex(
    (step) => step.name === "Verify credential Environment exists before deploy"
  );
  assert.ok(verifyAt !== undefined && verifyAt > credentialsAt);
  assert.equal(
    prepare.steps?.[verifyAt!]?.run,
    "node scripts/verify-deploy-credential-environment.ts"
  );
  assert.deepEqual(prepare.steps?.[verifyAt!]?.env, {
    GH_TOKEN: "${{ steps.app_read.outputs.token }}",
    DEPLOY_CREDENTIAL_ENVIRONMENT: "${{ steps.credentials.outputs.credential_environment }}",
    AW_CONTROL_REPOSITORY: "${{ github.repository }}",
  });
  const validationSummary = prepare.steps?.find(
    (step) => step.name === "Report read-only deployment authorization result"
  );
  assert.ok(validationSummary);
  assert.equal(
    validationSummary?.if,
    "github.event_name == 'workflow_dispatch' && inputs.validation_only"
  );
  assert.deepEqual(validationSummary?.env, {
    SOURCE_REPOSITORY: "${{ steps.source.outputs.source_repository }}",
    SOURCE_PRODUCT: "${{ steps.source.outputs.product }}",
    SOURCE_ENVIRONMENT: "${{ steps.source.outputs.environment }}",
    CREDENTIAL_ENVIRONMENT: "${{ steps.credentials.outputs.credential_environment }}",
  });
  assert.match(validationSummary?.run ?? "", /GITHUB_STEP_SUMMARY/);
  assert.doesNotMatch(
    JSON.stringify(validationSummary),
    /secrets\.|AW_APP_PRIVATE_KEY|CLOUDFLARE_API_TOKEN/
  );
  assert.doesNotMatch(JSON.stringify(prepare.steps?.[verifyAt!]), /secrets\.|AW_APP_PRIVATE_KEY/);
  assert.deepEqual(deploy.environment, {
    name: "${{ needs.prepare.outputs.credential_environment }}",
    deployment:
      "${{ needs.prepare.outputs.create_deployment == 'true' && needs.prepare.outputs.environment == 'production' }}",
  });
  assert.deepEqual(record.needs, ["prepare", "deploy"]);
  // The protected ops deployment already occurred; production audit is not
  // another Environment approval gate.
  assert.equal(record.environment, undefined);
  assert.match(record.if ?? "", /github\.ref == 'refs\/heads\/main'/);
  assert.match(record.if ?? "", /needs\.deploy\.result == 'success'/);
  assert.match(record.if ?? "", /credential_environment != needs\.prepare\.outputs\.environment/);
  assert.deepEqual(record.permissions, { contents: "read", deployments: "write" });
  const audit = record.steps?.find(
    (step) => step.name === "Record success-only production Deployment using scoped GitHub token"
  );
  assert.equal(audit?.env?.GH_TOKEN, "${{ github.token }}");
  assert.equal(audit?.env?.TARGET_ENVIRONMENT, "${{ needs.prepare.outputs.environment }}");
  assert.match(audit?.run ?? "", /\[\[ "\$SOURCE_SHA" =~ \^\[0-9a-f\]\{40\}\$ \]\]/);
  assert.match(audit?.run ?? "", /auto_merge:false,required_contexts:\[\]/);
  assert.match(audit?.run ?? "", /payload:\{source_repository:/);
  assert.match(audit?.run ?? "", /gh api --method POST .*\/deployments"/);
  assert.match(audit?.run ?? "", /gh api --method POST .*\/statuses"/);
  assert.match(audit?.run ?? "", /state:"success"/);
  assert.doesNotMatch(
    JSON.stringify(record),
    /secrets\.|AW_DEPLOY_SECRET_|AW_ADMIN_TOKEN|CLOUDFLARE_API_TOKEN/
  );
});

function dynamicCredentialReader(
  sourceRepository: string,
  variables: Readonly<Record<string, string | undefined>>
) {
  const calls: string[] = [];
  const repositoryIds: Record<string, number> = {
    "fongap-labs/ai-gateway": 1376719316,
    "fongap-labs/internal-vault": 1376722122,
    "fongap-labs/mcp-hub": 1445081851,
  };
  const environments = Object.keys(variables);
  return {
    calls,
    async get(path: string): Promise<unknown> {
      calls.push(path);
      if (path === "repos/" + sourceRepository) {
        return { full_name: sourceRepository, id: repositoryIds[sourceRepository] };
      }
      if (path === "repos/fongap-labs/action-worker/environments?per_page=100&page=1") {
        return {
          total_count: environments.length,
          environments: environments.map((name) => ({ name })),
        };
      }
      const match = path.match(/\/environments\/([^/]+)\/variables\?/);
      if (match) {
        const value = variables[decodeURIComponent(match[1] ?? "")];
        return value === undefined
          ? { total_count: 0, variables: [] }
          : {
              total_count: 1,
              variables: [{ name: "AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS", value }],
            };
      }
      throw new Error("Unexpected credential discovery request: " + path);
    },
  };
}

function grantsJson(
  grants: Array<{ repository_id: number; product: string; environment: string }>
): string {
  return JSON.stringify({ schema_version: 1, grants });
}

test("dynamic credential discovery matches stable repository, product, and environment grants", async () => {
  const reader = dynamicCredentialReader("fongap-labs/ai-gateway", {
    "ai-gateway-ops": grantsJson([
      { repository_id: 1376719316, product: "", environment: "production" },
    ]),
    "internal-vault-ops": undefined,
  });
  const selected = await discoverDeployCredentialEnvironment(
    reader,
    "fongap-labs/action-worker",
    "fongap-labs/ai-gateway",
    "",
    "production",
    "read-token"
  );
  assert.deepEqual(selected, {
    credential_environment: "ai-gateway-ops",
    create_deployment: false,
  });
  assert.ok(reader.calls.every((path) => !path.includes("/secrets")));
});

test("dynamic discovery uses separate source and control readers", async () => {
  const sourceRepository = "fongap-labs/ai-gateway";
  const sourceCalls: string[] = [];
  const sourceReader = {
    async get(path: string): Promise<unknown> {
      sourceCalls.push(path);
      if (path !== "repos/" + sourceRepository) {
        throw new Error("Source reader must not read control Environment data.");
      }
      return { full_name: sourceRepository, id: 1376719316 };
    },
  };
  const fixture = dynamicCredentialReader(sourceRepository, {
    "ai-gateway-ops": grantsJson([
      { repository_id: 1376719316, product: "", environment: "production" },
    ]),
  });
  const controlReader = {
    calls: fixture.calls,
    async get(path: string): Promise<unknown> {
      if (path === "repos/" + sourceRepository) {
        throw new Error("Control reader must not read source identity.");
      }
      return await fixture.get(path);
    },
  };
  const selected = await discoverDeployCredentialEnvironment(
    sourceReader,
    "fongap-labs/action-worker",
    sourceRepository,
    "",
    "production",
    "control-token",
    controlReader
  );
  assert.deepEqual(selected, {
    credential_environment: "ai-gateway-ops",
    create_deployment: false,
  });
  assert.deepEqual(sourceCalls, ["repos/" + sourceRepository]);
  assert.ok(controlReader.calls.every((path) => !path.includes(sourceRepository)));
  assert.ok(controlReader.calls.every((path) => !path.includes("/secrets")));
});

test("dynamic discovery distinguishes products sharing one source repository", async () => {
  const reader = dynamicCredentialReader("fongap-labs/internal-vault", {
    "internal-vault-ops": grantsJson([
      { repository_id: 1376722122, product: "FongapCDN", environment: "production" },
    ]),
    production: grantsJson([
      { repository_id: 1376722122, product: "server-edge", environment: "production" },
    ]),
  });
  const product = await discoverDeployCredentialEnvironment(
    reader,
    "fongap-labs/action-worker",
    "fongap-labs/internal-vault",
    "FongapCDN",
    "production",
    "read-token"
  );
  const root = await discoverDeployCredentialEnvironment(
    reader,
    "fongap-labs/action-worker",
    "fongap-labs/internal-vault",
    "server-edge",
    "production",
    "read-token"
  );
  assert.deepEqual(product, {
    credential_environment: "internal-vault-ops",
    create_deployment: false,
  });
  assert.deepEqual(root, {
    credential_environment: "production",
    create_deployment: true,
  });
});

test("dynamic discovery fails closed for partial, ambiguous, invalid, or unreadable registries", async () => {
  const grants = grantsJson([
    { repository_id: 1376719316, product: "", environment: "production" },
  ]);
  await assert.rejects(
    discoverDeployCredentialEnvironment(
      dynamicCredentialReader("fongap-labs/mcp-hub", { "ai-gateway-ops": grants }),
      "fongap-labs/action-worker",
      "fongap-labs/mcp-hub",
      "",
      "production",
      "read-token"
    ),
    /No dynamic credential Environment grant matches/
  );
  await assert.rejects(
    discoverDeployCredentialEnvironment(
      dynamicCredentialReader("fongap-labs/ai-gateway", {
        "ai-gateway-ops": grants,
        "ai-gateway-backup-ops": grants,
      }),
      "fongap-labs/action-worker",
      "fongap-labs/ai-gateway",
      "",
      "production",
      "read-token"
    ),
    /ambiguous/
  );
  assert.throws(
    () =>
      parseCredentialEnvironmentGrantValue(
        JSON.stringify({
          schema_version: 1,
          grants: [
            { repository_id: 1, product: "", environment: "production" },
            { repository_id: 2, product: "", environment: "production" },
          ],
        })
      ),
    /multiple source repositories/
  );
  const unreadable = {
    async get(): Promise<unknown> {
      throw new Error("permission denied");
    },
  };
  await assert.rejects(
    discoverDeployCredentialEnvironment(
      unreadable,
      "fongap-labs/action-worker",
      "fongap-labs/ai-gateway",
      "",
      "production",
      "read-token"
    ),
    /permission denied/
  );
});
