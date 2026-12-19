import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertAutomaticCredentialEnvironment,
  assertNoRequiredReviewers,
  automaticDeployTargets,
  deployDecision,
  deployEventType,
  isDocsOnly,
  parseDeployPolicy,
  shouldDeployCurrentMain,
} from "../scripts/dispatch-central-deploy.ts";
import { GithubHttpError } from "../scripts/github-api.ts";

test("deploy executor registry is repository-agnostic and source-script only", () => {
  const policy = {
    schema_version: 2 as const,
    adapters: {
      "source-script": { event_type: "run-source-script-deploy" },
    },
  };
  const parsed = parseDeployPolicy(policy);
  assert.deepEqual(parsed, policy);
  assert.equal(deployEventType(parsed, "source-script"), "run-source-script-deploy");
  assert.equal("repositories" in parsed, false);
  assert.throws(() =>
    parseDeployPolicy({
      ...policy,
      repositories: {},
    })
  );
  assert.throws(() =>
    parseDeployPolicy({
      schema_version: 2,
      adapters: {
        "source-script": {
          event_type: "run-source-script-deploy",
          repository: "fongap-labs/example",
        },
      },
    })
  );
});

test("documentation-only deploy classification is deterministic", () => {
  assert.equal(isDocsOnly(["README.md", "docs/deploy.md"]), true);
  assert.equal(isDocsOnly(["docs/deploy.md", ".github/workflows/deploy.yml"]), false);
  assert.equal(isDocsOnly([]), false);
});

test("a commit overtaken by documentation-only commits deploys the current main instead", () => {
  const files = (...names: string[]) => names.map((filename) => ({ filename }));
  const docsAhead = { status: "ahead", files: files("README.md", "docs/deploy.md") };
  // The newer main would skip itself as documentation-only, so the older change ships with it.
  assert.equal(shouldDeployCurrentMain(docsAhead, true), true);
  // The newer main changes code and deploys after its own central CI.
  const codeAhead = { status: "ahead", files: files("README.md", "src/server.ts") };
  assert.equal(shouldDeployCurrentMain(codeAhead, true), false);
  // Without the documentation rule the newer main always deploys itself.
  assert.equal(shouldDeployCurrentMain(docsAhead, false), false);
  // Main was rewritten rather than extended: the newer main is on its own.
  assert.equal(shouldDeployCurrentMain({ ...docsAhead, status: "diverged" }, true), false);
  // GitHub truncates long comparisons, so a full page may hide code changes.
  const truncated = {
    status: "ahead",
    files: Array.from({ length: 300 }, (_, index) => ({ filename: `docs/${index}.md` })),
  };
  assert.equal(shouldDeployCurrentMain(truncated, true), false);
});

// --- product triggers ----------------------------------------------------------------------------

const sha = "0123456789abcdef0123456789abcdef01234567";
const controlRepository = "fongap-labs/action-worker";

function comparison(status: string, ...names: string[]) {
  return { status, files: names.map((filename) => ({ filename })) };
}

test("a push deploys an environment only when a changed file lies on its trigger paths", () => {
  const paths = ["projects/alpha/**", "shared/lib/**"];
  assert.equal(deployDecision(paths, true, ["other/x.ts"]), "path-unchanged");
  assert.equal(deployDecision(paths, true, ["projects/alpha/src/a.ts"]), "deploy");
  assert.equal(deployDecision(paths, true, ["shared/lib/util.ts"]), "deploy");
  // A trigger names a directory: a sibling with a longer name is not inside it.
  assert.equal(deployDecision(paths, true, ["projects/alpha2/src/a.ts"]), "path-unchanged");
});

test("documentation only counts inside the trigger paths", () => {
  const paths = ["projects/alpha/**"];
  assert.equal(deployDecision(paths, true, ["projects/alpha/README.md"]), "documentation-only");
  // Documentation outside the paths neither deploys nor blocks a code change inside them.
  assert.equal(deployDecision(paths, true, ["README.md", "projects/alpha/src/a.ts"]), "deploy");
  assert.equal(
    deployDecision(paths, true, ["other/a.ts", "projects/alpha/README.md"]),
    "documentation-only"
  );
  assert.equal(deployDecision(paths, false, ["projects/alpha/README.md"]), "deploy");
});

test("a repository-wide trigger keeps the whole-repository rules", () => {
  assert.equal(deployDecision(["**"], true, []), "deploy");
  assert.equal(deployDecision(["**"], true, ["docs/a.md", "README.md"]), "documentation-only");
  assert.equal(deployDecision(["**"], true, ["docs/a.md", "src/a.ts"]), "deploy");
});

test("a moved main deploys the current main when the newer commits would not deploy this environment", () => {
  const paths = ["projects/alpha/**"];
  // The newer change is outside the paths, so the newer main does not deploy alpha.
  assert.equal(shouldDeployCurrentMain(comparison("ahead", "other/x.ts"), true, paths), true);
  // The newer change is code inside the paths, so it deploys itself.
  assert.equal(
    shouldDeployCurrentMain(comparison("ahead", "projects/alpha/src/a.ts"), true, paths),
    false
  );
  // The newer change is documentation inside the paths, which the source skips.
  assert.equal(
    shouldDeployCurrentMain(comparison("ahead", "projects/alpha/README.md"), true, paths),
    true
  );
  assert.equal(
    shouldDeployCurrentMain(comparison("ahead", "projects/alpha/README.md"), false, paths),
    false
  );
});

function environmentReader(response: unknown) {
  return {
    async get(path: string): Promise<unknown> {
      if (path !== `repos/${controlRepository}/environments/production`) {
        throw new Error(`unexpected path: ${path}`);
      }
      if (response instanceof Error) throw response;
      return response;
    },
  };
}

test("an automatic environment with required reviewers is refused, and an unreadable one is not skipped", async () => {
  await assertNoRequiredReviewers(
    environmentReader({ protection_rules: [] }),
    controlRepository,
    "production"
  );
  await assertNoRequiredReviewers(
    environmentReader({ protection_rules: [{ type: "wait_timer", wait_timer: 0 }] }),
    controlRepository,
    "production"
  );
  await assert.rejects(
    assertNoRequiredReviewers(
      environmentReader({
        protection_rules: [{ type: "required_reviewers", reviewers: [] }],
      }),
      controlRepository,
      "production"
    ),
    /requires reviewers, so an automatic deploy cannot finish/
  );
  await assert.rejects(
    assertNoRequiredReviewers(
      environmentReader(new GithubHttpError(404)),
      controlRepository,
      "production"
    ),
    /cannot be read with AW_CONTROL_TOKEN \(HTTP 404\); automatic deploy is refused/
  );
  await assert.rejects(
    assertNoRequiredReviewers(environmentReader({}), controlRepository, "production"),
    /no protection rules/
  );
});

test("protected credential owners are checked before unattended deployment dispatch", async () => {
  let environmentReadCount = 0;
  const reader = (protection_rules: unknown[]) => ({
    async get(path: string): Promise<unknown> {
      if (path === "repos/fongap-labs/internal-vault") {
        return { full_name: "fongap-labs/internal-vault", id: 1376722122 };
      }
      if (path === "repos/fongap-labs/other") {
        return { full_name: "fongap-labs/other", id: 2 };
      }
      if (path === `repos/${controlRepository}/environments?per_page=100&page=1`) {
        return {
          total_count: 2,
          environments: [{ name: "internal-vault-ops" }, { name: "production" }],
        };
      }
      const variableMatch = path.match(/\/environments\/([^/]+)\/variables\?/);
      if (variableMatch) {
        const grants =
          decodeURIComponent(variableMatch[1] ?? "") === "internal-vault-ops"
            ? [{ repository_id: 1376722122, product: "FongapCDN", environment: "production" }]
            : [{ repository_id: 2, product: "", environment: "production" }];
        return {
          total_count: 1,
          variables: [
            {
              name: "AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS",
              value: JSON.stringify({ schema_version: 1, grants }),
            },
          ],
        };
      }
      if (path.startsWith(`repos/${controlRepository}/environments/`)) {
        environmentReadCount += 1;
        return { protection_rules };
      }
      throw new Error("Unexpected credential policy read: " + path);
    },
  });
  await assertAutomaticCredentialEnvironment(
    reader([]),
    controlRepository,
    "fongap-labs/internal-vault",
    "FongapCDN",
    "production",
    "read-token"
  );
  assert.equal(environmentReadCount, 1);
  await assert.rejects(
    assertAutomaticCredentialEnvironment(
      reader([{ type: "required_reviewers" }]),
      controlRepository,
      "fongap-labs/internal-vault",
      "FongapCDN",
      "production",
      "read-token"
    ),
    /Environment internal-vault-ops requires reviewers/
  );
  await assert.rejects(
    assertAutomaticCredentialEnvironment(
      reader([]),
      controlRepository,
      "fongap-labs/internal-vault",
      "OtherProject",
      "production",
      "read-token"
    ),
    /No dynamic credential Environment grant matches/
  );
  // A dynamic grant can select the logical target itself when it owns the credentials.
  const reads = environmentReadCount;
  await assertAutomaticCredentialEnvironment(
    reader([]),
    controlRepository,
    "fongap-labs/other",
    "",
    "production",
    "read-token"
  );
  assert.equal(environmentReadCount, reads);
});

// A repository reader for the contents API: directories list their entries, files serve base64
// content, and anything else answers 404 as GitHub does.
function repositoryReader(options: {
  directories: Record<string, Array<{ name: string; type: string; size: number }>>;
  files: Record<string, unknown>;
  environments?: Record<string, unknown>;
}) {
  return {
    async get(path: string): Promise<unknown> {
      const [file = ""] = path.split("?");
      const environment = file.match(/\/environments\/([^/]+)$/)?.[1];
      if (environment !== undefined && options.environments) {
        if (Object.hasOwn(options.environments, environment)) {
          return options.environments[environment];
        }
        throw new GithubHttpError(404);
      }
      const location = file.split("/contents/")[1] ?? "";
      if (Object.hasOwn(options.directories, location)) {
        return options.directories[location];
      }
      if (Object.hasOwn(options.files, location)) {
        return {
          encoding: "base64",
          content: Buffer.from(JSON.stringify(options.files[location]), "utf8").toString("base64"),
        };
      }
      throw new GithubHttpError(404);
    },
  };
}

const alphaManifest = {
  schema_version: "2",
  adapter: "source-script",
  root: "projects/alpha",
  entrypoint: "projects/alpha/deploy.sh",
  runner_profile: "production-deploy",
  ignore_docs_only: true,
  environments: {
    production: { triggers: { push: true } },
    staging: { triggers: { push: { paths: ["projects/alpha/**", "shared/lib/**"] } } },
    manual: {},
  },
};

const productEnvironments = {
  production: { protection_rules: [] },
  staging: { protection_rules: [] },
  manual: { protection_rules: [] },
};

test("the automatic targets are the products and environments with a push trigger", async () => {
  const reader = repositoryReader({
    directories: {
      projects: [
        { name: "alpha", type: "dir", size: 0 },
        { name: "notes", type: "dir", size: 0 },
      ],
      "projects/alpha": [{ name: "deploy.json", type: "file", size: 400 }],
      "projects/notes": [{ name: "README.md", type: "file", size: 10 }],
    },
    files: { "projects/alpha/deploy.json": alphaManifest },
    environments: productEnvironments,
  });
  assert.deepEqual(
    await automaticDeployTargets(reader, "fongap-labs/example", sha, controlRepository),
    [
      { product: "alpha", environment: "production" },
      { product: "alpha", environment: "staging" },
    ]
  );
});

test("automatic target discovery trusts the batched Rust manifest result", async () => {
  const reader = repositoryReader({
    directories: {
      projects: [{ name: "alpha", type: "dir", size: 0 }],
      "projects/alpha": [{ name: "deploy.json", type: "file", size: 400 }],
    },
    files: { "projects/alpha/deploy.json": "not parsed by the TypeScript path" },
    environments: productEnvironments,
  });
  const targets = await automaticDeployTargets(
    reader,
    "fongap-labs/example",
    sha,
    controlRepository,
    async (_repository, _sourceSha, _runnerPolicy, product) => {
      assert.equal(product, "alpha");
      return [
        {
          schema_version: "2",
          repository: "fongap-labs/example",
          source_sha: sha,
          product: "alpha",
          product_directory: "projects/alpha",
          environment: "production",
          adapter: "source-script",
          automatic: true,
          push_paths: ["projects/alpha/deploy/**"],
          schedule: [],
          declares_triggers: true,
          root: "projects/alpha",
          entrypoint: "projects/alpha/deploy.sh",
          ignore_docs_only: true,
          runner_profile: "production-deploy",
          runner_backend: "github-hosted",
          trust_domain: "privileged",
          runner_labels_json: "[]",
        },
      ];
    },
    { schema_version: 1 }
  );
  assert.deepEqual(targets.map(({ product, environment }) => ({ product, environment })), [
    { product: "alpha", environment: "production" },
  ]);
  assert.equal(targets[0]?.manifest?.push_paths?.[0], "projects/alpha/deploy/**");
});

test("a root manifest that is automatic targets the root product", async () => {
  const reader = repositoryReader({
    directories: {
      ".github": [{ name: "deploy.json", type: "file", size: 300 }],
    },
    files: {
      ".github/deploy.json": {
        schema_version: "1",
        adapter: "source-script",
        automatic: true,
        ignore_docs_only: true,
        runner_profile: "production-deploy",
        environment: "production",
        entrypoint: "scripts/deploy.sh",
      },
    },
    environments: { production: { protection_rules: [] } },
  });
  assert.deepEqual(
    await automaticDeployTargets(reader, "fongap-labs/example", sha, controlRepository),
    [{ product: "", environment: "production" }]
  );
});

test("dynamic credential grants directly select the automatic deployment Environment", async () => {
  let selectedEnvironment = "";
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path === "repos/fongap-labs/internal-vault") {
        return { full_name: "fongap-labs/internal-vault", id: 1376722122 };
      }
      if (path === `repos/${controlRepository}/environments?per_page=100&page=1`) {
        return { total_count: 1, environments: [{ name: "internal-vault-ops" }] };
      }
      if (
        path ===
        `repos/${controlRepository}/environments/internal-vault-ops/variables?per_page=100&page=1`
      ) {
        return {
          total_count: 1,
          variables: [
            {
              name: "AW_GOVERNANCE_DEPLOY_SOURCE_GRANTS",
              value: JSON.stringify({
                schema_version: 1,
                grants: [
                  {
                    repository_id: 1376722122,
                    product: "FongapCDN",
                    environment: "production",
                  },
                ],
              }),
            },
          ],
        };
      }
      if (path === `repos/${controlRepository}/environments/internal-vault-ops`) {
        selectedEnvironment = "internal-vault-ops";
        return { protection_rules: [] };
      }
      throw new Error("Unexpected dynamic authorization read: " + path);
    },
  };
  await assertAutomaticCredentialEnvironment(
    reader,
    controlRepository,
    "fongap-labs/internal-vault",
    "FongapCDN",
    "production",
    "read-token"
  );
  assert.equal(selectedEnvironment, "internal-vault-ops");
});

test("an automatic environment that requires reviewers stops the automatic targets", async () => {
  const reader = repositoryReader({
    directories: {
      projects: [{ name: "alpha", type: "dir", size: 0 }],
      "projects/alpha": [{ name: "deploy.json", type: "file", size: 400 }],
    },
    files: { "projects/alpha/deploy.json": alphaManifest },
    environments: {
      production: { protection_rules: [{ type: "required_reviewers", reviewers: [] }] },
      staging: { protection_rules: [] },
    },
  });
  await assert.rejects(
    automaticDeployTargets(reader, "fongap-labs/example", sha, controlRepository),
    /Environment production requires reviewers/
  );
});

test("a manual-only environment is not checked for reviewers, because it never deploys automatically", async () => {
  const reader = repositoryReader({
    directories: {
      projects: [{ name: "alpha", type: "dir", size: 0 }],
      "projects/alpha": [{ name: "deploy.json", type: "file", size: 400 }],
    },
    files: {
      "projects/alpha/deploy.json": {
        ...alphaManifest,
        environments: { manual: {} },
      },
    },
    environments: {},
  });
  assert.deepEqual(
    await automaticDeployTargets(reader, "fongap-labs/example", sha, controlRepository),
    []
  );
});
