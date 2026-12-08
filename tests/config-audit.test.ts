import assert from "node:assert/strict";
import { test } from "node:test";
import {
  auditSources,
  deploySourceManifest,
  parseSecretNames,
  policyDeclarationCheck,
  sourceManifest,
} from "../scripts/config-audit.ts";

test("manifest parser only scans explicit source declarations", () => {
  assert.deepEqual(sourceManifest("projects/demo/.secrets.required"), {
    project: "demo",
    dataClass: "secret",
    kind: "required",
  });
  assert.equal(sourceManifest("tests/fixtures/projects/demo/.secrets.required"), null);
  assert.deepEqual(sourceManifest("projects/demo/.vars.allowed"), {
    project: "demo",
    dataClass: "variable",
    kind: "allowed",
  });
  assert.equal(sourceManifest("projects/demo/secret.txt"), null);
  assert.deepEqual(deploySourceManifest(".github/deploy.secrets.required"), {
    project: "__repository__",
    dataClass: "secret",
    kind: "required",
  });
  assert.deepEqual(deploySourceManifest("projects/demo/deploy.vars.allowed"), {
    project: "demo",
    dataClass: "variable",
    kind: "allowed",
  });
  assert.equal(deploySourceManifest("projects/demo/.secrets.allowed"), null);
});

test("declarations reject reserved and duplicate names", () => {
  assert.deepEqual(parseSecretNames("KEY_A\nKEY_A\nAW_ADMIN_TOKEN\nKEY_B # note\n"), {
    names: ["KEY_A", "KEY_B"],
    invalid: 2,
  });
});

test("policy ceiling is not expanded by discovered source manifests", () => {
  const policy = {
    tasks: {
      "fongap-labs/example": {
        demo: {
          required: ["KEY_A"],
          allowed: [],
          aliases: { CLOUDFLARE_ACCESS_KEY: "CLOUDFLARE_API_TOKEN_PRIMARY" },
        },
      },
    },
  };
  assert.deepEqual(
    policyDeclarationCheck(["KEY_A", "KEY_B"], policy, "fongap-labs/example", "demo"),
    { excess: 1, typeReview: 1 }
  );
  assert.deepEqual(policyDeclarationCheck(["KEY_A"], policy, "fongap-labs/example", "other"), {
    excess: 1,
    typeReview: 0,
  });
});

test("audit reads fixed tree and blobs without modifying GitHub configuration", async () => {
  const calls: string[] = [];
  const sha = "a".repeat(40);
  const blob = "b".repeat(40);
  const variableBlob = "c".repeat(40);
  const deployBlob = "d".repeat(40);
  const reader = {
    async get(path: string): Promise<unknown> {
      calls.push(path);
      if (path === "repos/fongap-labs/demo/commits/release%2Fcurrent") {
        return { sha, commit: { tree: { sha } } };
      }
      if (path === `repos/fongap-labs/demo/git/trees/${sha}?recursive=1`) {
        return {
          truncated: false,
          tree: [
            { type: "blob", path: "projects/test/.secrets.required", sha: blob },
            { type: "blob", path: "projects/test/.vars.allowed", sha: variableBlob },
            { type: "blob", path: ".github/deploy.secrets.required", sha: deployBlob },
          ],
        };
      }
      if (path === `repos/fongap-labs/demo/git/blobs/${blob}`) {
        return { encoding: "base64", content: Buffer.from("TEST_KEY\n").toString("base64") };
      }
      if (path === `repos/fongap-labs/demo/git/blobs/${variableBlob}`) {
        return { encoding: "base64", content: Buffer.from("PUBLIC_ENDPOINT\n").toString("base64") };
      }
      if (path === `repos/fongap-labs/demo/git/blobs/${deployBlob}`) {
        return { encoding: "base64", content: Buffer.from("DEPLOY_KEY\n").toString("base64") };
      }
      throw new Error("Unexpected request");
    },
  };
  const summary = await auditSources(
    reader,
    [
      {
        id: 123,
        fullName: "fongap-labs/demo",
        isPrivate: true,
        isArchived: false,
        defaultBranch: "release/current",
      },
    ],
    { tasks: { "fongap-labs/demo": { test: { required: ["TEST_KEY"] } } } }
  );
  assert.equal(summary.repositories_scanned, 1);
  assert.equal(summary.private_repositories, 1);
  assert.equal(summary.declared_secret_names, 1);
  assert.equal(summary.declared_variable_names, 1);
  assert.equal(summary.declared_deploy_secret_names, 1);
  assert.equal(summary.deploy_source_manifests, 1);
  assert.equal(summary.deploy_policy_status, "not-verified");
  assert.equal(summary.variable_policy_status, "not-defined-by-task-secret-policy");
  assert.equal(summary.policy_excess_names, 0);
  assert.equal(summary.storage_presence, "unverified");
  assert.equal(summary.automatic_writes, false);
  assert.ok(calls.includes("repos/fongap-labs/demo/commits/release%2Fcurrent"));
  assert.ok(!calls.includes("repos/fongap-labs/demo"));
  assert.ok(
    calls.every(
      (path) =>
        !path.includes("/actions/secrets") &&
        !path.includes("/actions/variables") &&
        !path.includes("/environments")
    )
  );
});

test("truncated GitHub tree fails closed", async () => {
  const sha = "a".repeat(40);
  await assert.rejects(
    auditSources(
      {
        async get(path: string): Promise<unknown> {
          if (path.endsWith("/commits/main")) return { sha, commit: { tree: { sha } } };
          return { truncated: true, tree: [] };
        },
      },
      [
        {
          id: 124,
          fullName: "fongap-labs/demo",
          isPrivate: false,
          isArchived: false,
          defaultBranch: "main",
        },
      ],
      {}
    ),
    /incomplete/
  );
});
