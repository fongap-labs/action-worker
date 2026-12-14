import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseOwnershipPolicy } from "../scripts/central-engineering-gate.ts";
import {
  checkGithubEngineeringOwnership,
  engineeringOwnershipDiffBase,
  filterInheritedWorkflowDeletions,
  filterVerifiedPluginNameOnlyChanges,
  inventoryImmutableGitTrees,
  isPinnedPluginUiMigrationRequest,
  parseCompareFiles,
} from "../scripts/engineering-gate-api.ts";

const policy = parseOwnershipPolicy(
  JSON.parse(readFileSync("policies/engineering-ownership.json", "utf8")) as unknown
);
const privateFixturePolicy = parseOwnershipPolicy({
  ...policy,
  private_workflow_pins: [
    {
      repository: "fongap-labs/private-fixture",
      path: ".github/workflows/private-release-build.yml",
      blob_sha: "c".repeat(40),
      reason: "Test-only reviewed blob for private workflow boundary verification.",
    },
  ],
});
const base = "a".repeat(40);
const head = "b".repeat(40);
const compare = (files: unknown[]) => ({
  base_commit: { sha: base },
  // Exact GitHub REST compare response: there is no head_commit field.
  commits: [{ sha: head }],
  total_commits: 1,
  files,
});
const templatePath = "templates/bridge/dispatch-central-ci.yml";

test("comparison parser expands renames into deleted and added paths", () => {
  assert.deepEqual(
    parseCompareFiles(
      compare([
        {
          filename: "tests/old.test.ts",
          previous_filename: "tests/legacy.test.ts",
          status: "renamed",
        },
        {
          filename: "scripts/check-gateway.ts",
          previous_filename: "scripts/check-gateway.mjs",
          status: "renamed",
        },
        { filename: "src/index.ts", status: "modified" },
        { filename: "src/deleted.ts", status: "removed" },
      ])
    ),
    [
      { status: "D", path: "tests/legacy.test.ts" },
      { status: "A", path: "tests/old.test.ts" },
      { status: "D", path: "scripts/check-gateway.mjs" },
      { status: "A", path: "scripts/check-gateway.ts" },
      { status: "M", path: "src/index.ts" },
      { status: "D", path: "src/deleted.ts" },
    ]
  );
  assert.throws(
    () => parseCompareFiles(compare([{ filename: "scripts/check-gateway.ts", status: "renamed" }])),
    /missing its previous filename/
  );
  assert.throws(
    () => parseCompareFiles({ files: Array(300).fill({ filename: "x", status: "added" }) }),
    /file limit/
  );
  assert.throws(
    () => parseCompareFiles({ files: [{ status: "unknown", filename: "a" }] }),
    /unsupported/
  );
  assert.throws(() => parseCompareFiles({}), /file inventory/);
});

test("central ownership permits only same-path script extension migrations", async () => {
  const renamedScript = {
    filename: "scripts/check-gateway.ts",
    previous_filename: "scripts/check-gateway.mjs",
    status: "renamed",
  };
  const get = (files: unknown[]) => async () => compare(files);
  await assert.doesNotReject(
    checkGithubEngineeringOwnership(
      "fongap-labs/ai-gateway",
      base,
      head,
      policy,
      get([renamedScript]),
      (path) => readFileSync(path, "utf8")
    )
  );
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/ai-gateway",
      base,
      head,
      policy,
      get([renamedScript, { filename: "scripts/build-new.ts", status: "added" }]),
      (path) => readFileSync(path, "utf8")
    ),
    /new-local-ci-runner/
  );
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/ai-gateway",
      base,
      head,
      policy,
      get([
        {
          filename: "tests/new-feature.test.ts",
          previous_filename: "tests/old-feature.test.ts",
          status: "renamed",
        },
      ]),
      (path) => readFileSync(path, "utf8")
    ),
    /new-local-test/
  );
});

test("compare revision identity accepts GitHub REST commits but rejects incomplete snapshots", async () => {
  const files = [{ filename: "src/index.ts", status: "modified" }];
  const get = (payload: unknown) => async () => payload;
  await assert.doesNotReject(
    checkGithubEngineeringOwnership(
      "fongap-labs/ai-gateway",
      base,
      head,
      policy,
      get(compare(files)),
      (path) => readFileSync(path, "utf8")
    )
  );
  for (const invalid of [
    { ...compare(files), base_commit: { sha: head } },
    { ...compare(files), commits: [{ sha: base }] },
    { ...compare(files), commits: [] },
    { ...compare(files), total_commits: 2 },
    { ...compare(files), head_commit: { sha: base } },
    { ...compare(files), commits: Array(251).fill({ sha: head }), total_commits: 251 },
  ]) {
    await assert.rejects(
      checkGithubEngineeringOwnership(
        "fongap-labs/ai-gateway",
        base,
        head,
        policy,
        get(invalid),
        (path) => readFileSync(path, "utf8")
      ),
      /immutable CI revision/
    );
  }
});

test("privileged API gate blocks new tests without checking out private source", async () => {
  const requested: string[] = [];
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/mcp-hub",
      base,
      head,
      policy,
      async (path) => {
        requested.push(path);
        return compare([{ filename: "tests/new-feature.test.js", status: "added" }]);
      },
      (path) => readFileSync(path, "utf8")
    ),
    /new-local-test/
  );
  assert.deepEqual(requested, ["repos/fongap-labs/mcp-hub/compare/" + base + "..." + head]);
});

test("privileged API gate permits only exact centrally approved workflow templates", async () => {
  const source = readFileSync(templatePath, "utf8");
  const entries = [{ filename: ".github/workflows/ci.yml", status: "modified" }];
  const reads: string[] = [];
  await checkGithubEngineeringOwnership(
    "fongap-labs/ai-gateway",
    base,
    head,
    policy,
    async (path) => {
      reads.push(path);
      return path.includes("/compare/")
        ? compare(entries)
        : { encoding: "base64", content: Buffer.from(source).toString("base64") };
    },
    (path) => readFileSync(path, "utf8")
  );
  assert.equal(reads.length, 2);
  assert.match(reads[1] ?? "", /contents\/\.github\/workflows\/ci\.yml\?ref=/);
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/ai-gateway",
      base,
      head,
      policy,
      async (path) =>
        path.includes("/compare/")
          ? compare(entries)
          : { encoding: "base64", content: Buffer.from("modified").toString("base64") },
      (path) => readFileSync(path, "utf8")
    ),
    /workflow-template-mismatch/
  );
});

test("private workflow ownership checks commit-bound blobs without downloading private source", async () => {
  const pin = privateFixturePolicy.private_workflow_pins[0];
  assert.ok(pin);
  const calls: string[] = [];
  const fetch = async (path: string) => {
    calls.push(path);
    if (path.includes("/compare/")) {
      return compare([{ filename: pin.path, status: "modified", sha: pin.blob_sha }]);
    }
    throw new Error("Private source file must never be downloaded by the public control gate.");
  };
  await checkGithubEngineeringOwnership(
    pin.repository,
    base,
    head,
    privateFixturePolicy,
    fetch,
    () => {
      throw new Error("Private workflow must not become a public template.");
    }
  );
  assert.deepEqual(calls, ["repos/" + pin.repository + "/compare/" + base + "..." + head]);
  for (const sha of [undefined, "b".repeat(40)]) {
    await assert.rejects(
      checkGithubEngineeringOwnership(
        pin.repository,
        base,
        head,
        privateFixturePolicy,
        async () => compare([{ filename: pin.path, status: "modified", ...(sha ? { sha } : {}) }]),
        () => {
          throw new Error("Untrusted private workflow read.");
        }
      ),
      /private-workflow-blob-mismatch/
    );
  }
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/dsh-plugin",
      base,
      head,
      privateFixturePolicy,
      async () => compare([{ filename: pin.path, status: "modified", sha: pin.blob_sha }]),
      () => {
        throw new Error("No cross-repository template read.");
      }
    ),
    /workflow-outside-control/
  );
});

test("privileged CI blocks deleting central workflow and manifest even without source checkout", async () => {
  for (const pathname of [".github/workflows/ci.yml", ".github/execution-manifest.json"]) {
    const requests: string[] = [];
    await assert.rejects(
      checkGithubEngineeringOwnership(
        "fongap-labs/dsh-plugin",
        base,
        head,
        policy,
        async (path) => {
          requests.push(path);
          return compare([{ filename: pathname, status: "removed" }]);
        },
        (path) => readFileSync(path, "utf8")
      ),
      /(?:required-workflow-deleted|execution-manifest-deleted)/
    );
    assert.deepEqual(requests, ["repos/fongap-labs/dsh-plugin/compare/" + base + "..." + head]);
  }
});

test("control repo is exempt; invalid input fails closed", async () => {
  await checkGithubEngineeringOwnership(
    "fongap-labs/action-worker",
    base,
    head,
    policy,
    async () => {
      throw new Error("Control repo must not query itself.");
    },
    (path) => readFileSync(path, "utf8")
  );
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "outside/example",
      base,
      head,
      policy,
      async () => compare([]),
      (path) => readFileSync(path, "utf8")
    ),
    /Invalid immutable/
  );
});

test("central preparation gate covers Linux and native-private CI before dispatch", () => {
  const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  const position = workflow.indexOf(
    "- name: Enforce central engineering ownership before CI routing"
  );
  assert.ok(position > workflow.indexOf("- name: Validate requested revision"));
  assert.ok(position < workflow.indexOf("native-private-pilot:"));
  assert.ok(position < workflow.indexOf("linux:"));
  assert.match(workflow, /node scripts\/engineering-gate-api\.ts/);
});

test("only the pinned Delta import uses the trusted upstream tree", () => {
  const bootstrap = "7556dc8dfede03053e35359f2b55dd299da1f3ee";
  const upstream = "2e39e70496aa02986ca6a820c5d497e816b69d7e";
  assert.equal(engineeringOwnershipDiffBase(bootstrap), upstream);
  assert.equal(
    engineeringOwnershipDiffBase("3effeb139e9af5198bfa5d380b1d3457caea4fcb"),
    "4b399c39a6d1479cd84ca591b4d7c88e24d38a96"
  );
  assert.equal(engineeringOwnershipDiffBase(head), head);
  assert.equal(engineeringOwnershipDiffBase("0".repeat(40)), "0".repeat(40));
});

test("full Git inventory detects changes and also unchanged active workflows", async () => {
  const root = mkdtempSync(join(tmpdir(), "aw-ownership-full-git-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Governance fixture");
    git("config", "user.email", "test.invalid");
    mkdirSync(join(root, "tests"), { recursive: true });
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, "tests", "inherited.test.ts"), "test('old', () => {});\n");
    writeFileSync(join(root, ".github", "workflows", "own.yml"), "name: Untrusted\n");
    git("add", "-A");
    git("commit", "-m", "upstream");
    const previous = git("rev-parse", "HEAD");

    writeFileSync(join(root, "tests", "custom.test.ts"), "test('new', () => {});\n");
    git("add", "-A");
    git("commit", "-m", "custom");
    const current = git("rev-parse", "HEAD");
    const inventory = await inventoryImmutableGitTrees(root, previous, current);
    assert.deepEqual(inventory, [
      { status: "A", path: "tests/custom.test.ts" },
      { status: "A", path: ".github/workflows/own.yml" },
    ]);
    await assert.rejects(
      inventoryImmutableGitTrees(root, "0".repeat(40), current),
      /fatal|unknown|invalid|Needed a single revision/i
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("large public comparison reads complete pinned trees; private remains fail closed", async () => {
  const template = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");
  const calls: string[] = [];
  const mockDiff = async (repo: string, comparisonBase: string, revision: string) => {
    calls.push(repo + "@" + comparisonBase + "..." + revision);
    return [
      { status: "A" as const, path: "src/delta-entry.ts" },
      { status: "A" as const, path: ".github/workflows/notify-action-worker.yml" },
    ];
  };
  await checkGithubEngineeringOwnership(
    "fongap-labs/delta",
    "7556dc8dfede03053e35359f2b55dd299da1f3ee",
    head,
    policy,
    async (path) => {
      assert.match(path, /\/contents\/\.github\/workflows\/notify-action-worker.yml\?ref=/);
      return { encoding: "base64", content: Buffer.from(template).toString("base64") };
    },
    (path) => readFileSync(path, "utf8"),
    mockDiff,
    true
  );
  assert.deepEqual(calls, ["fongap-labs/delta@2e39e70496aa02986ca6a820c5d497e816b69d7e..." + head]);
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/delta",
      "7556dc8dfede03053e35359f2b55dd299da1f3ee",
      head,
      policy,
      async () => {
        throw new Error("Private source must not be fetched");
      },
      (path) => readFileSync(path, "utf8"),
      mockDiff,
      false
    ),
    /verified public target/
  );
  const large = compare(
    Array.from({ length: 300 }, (_, i) => ({
      filename: "src/file-" + i + ".ts",
      status: "added",
    }))
  );
  await checkGithubEngineeringOwnership(
    "fongap-labs/mcp-hub",
    base,
    head,
    policy,
    async () => large,
    (path) => readFileSync(path, "utf8"),
    async (repo, comparisonBase, revision) => {
      assert.equal(repo, "fongap-labs/mcp-hub");
      assert.equal(comparisonBase, base);
      assert.equal(revision, head);
      return [{ status: "M", path: "src/existing.ts" }];
    },
    true
  );
  await assert.rejects(
    checkGithubEngineeringOwnership(
      "fongap-labs/mcp-hub",
      base,
      head,
      policy,
      async () => large,
      (path) => readFileSync(path, "utf8"),
      mockDiff,
      false
    ),
    /private inventory file limit/
  );
});

test("pinned import ignores upstream-only workflow deletions but preserves managed ownership", async () => {
  const bootstrap = "7556dc8dfede03053e35359f2b55dd299da1f3ee";
  const treeSha = "a".repeat(40);
  const calls: string[] = [];
  const get = async (path: string): Promise<unknown> => {
    calls.push(path);
    if (path.endsWith("/git/commits/" + bootstrap)) {
      return { sha: bootstrap, tree: { sha: treeSha } };
    }
    if (path.endsWith("/git/trees/" + treeSha + "?recursive=1")) {
      return {
        sha: treeSha,
        truncated: false,
        tree: [
          { path: ".github", type: "tree" },
          { path: ".github/workflows", type: "tree" },
          { path: ".github/workflows/notify-action-worker.yml", type: "blob" },
        ],
      };
    }
    throw new Error("Unexpected bootstrap identity read");
  };
  const files = [
    { status: "D" as const, path: ".github/workflows/ci.yml" },
    { status: "D" as const, path: ".github/workflows/notify-action-worker.yml" },
    { status: "D" as const, path: ".github/workflows/unmanaged.yml" },
  ];
  const result = await filterInheritedWorkflowDeletions(
    "fongap-labs/delta",
    bootstrap,
    files,
    policy,
    get
  );
  assert.deepEqual(result, files.slice(1));
  assert.equal(calls.length, 2);
  await assert.rejects(
    filterInheritedWorkflowDeletions("fongap-labs/delta", bootstrap, files, policy, async (path) =>
      path.includes("/commits/")
        ? { sha: bootstrap, tree: { sha: treeSha } }
        : { sha: treeSha, truncated: true, tree: [] }
    ),
    /incomplete/
  );
  assert.deepEqual(
    await filterInheritedWorkflowDeletions(
      "fongap-labs/delta",
      bootstrap,
      [{ status: "A", path: "src/index.ts" }],
      policy,
      async () => {
        throw new Error("No need to read bootstrap for non-workflow changes");
      }
    ),
    [{ status: "A", path: "src/index.ts" }]
  );
});

test("Delta desktop host tests remain package-local and build runner is central", () => {
  assert.ok(
    policy.local_test_exceptions.some(
      (item) =>
        item.repository === "fongap-labs/delta" && item.path_prefix === "apps/desktop-host/tests/"
    )
  );
  const runner = readFileSync("tests/packs/delta/desktop-build-ci.sh", "utf8");
  assert.match(runner, /node scripts\/delta-verify\.mjs/);
  assert.match(runner, /pnpm install --frozen-lockfile/);
  assert.match(runner, /pnpm run build:desktop/);
});

test("Delta first import executes central product CI after safety gates with pinned tooling", () => {
  const workflow = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
  const dispatch = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  const builder = readFileSync("tests/packs/delta/desktop-build-ci.sh", "utf8");
  assert.match(workflow, /node-version: \$\{\{ steps\.runtime\.outputs\.node \}\}/);
  assert.match(workflow, /PNPM_VERSION: \$\{\{ steps\.runtime\.outputs\.pnpm \}\}/);
  assert.match(workflow, /"pnpm@\$PNPM_VERSION"/);
  assert.match(workflow, /"pnpm@\$env:PNPM_VERSION"/);
  const security = dispatch.slice(
    dispatch.indexOf("  security:"),
    dispatch.indexOf("\n  windows:")
  );
  const scan = security.indexOf("- name: Scan the change for secrets");
  const gate = security.indexOf("- name: Enforce central engineering ownership");
  const linux = dispatch.slice(dispatch.indexOf("  linux:"), dispatch.indexOf("\n  security:"));
  assert.ok(scan >= 0 && scan < gate);
  assert.match(linux, /needs: \[prepare, security\]/);
  const build = workflow.indexOf("- name: Run trusted Linux CI");
  assert.ok(build >= 0);
  const step = workflow.slice(build);
  assert.match(step, /TARGET_REPOSITORY.*fongap-labs\/delta/);
  assert.match(step, /3effeb139e9af5198bfa5d380b1d3457caea4fcb/);
  assert.match(step, /TARGET_PRIVATE.*false/);
  assert.match(step, /CENTRAL_CI_SHARD.*all/);
  assert.match(step, /tests\/packs\/delta\/desktop-build-ci\.sh/);
  assert.match(builder, /node scripts\/delta-verify\.mjs/);
  assert.match(builder, /pnpm install --frozen-lockfile/);
  assert.match(builder, /pnpm run build:desktop/);
});

test("pinned plugin rename permits only byte-exact legacy-prefix substitutions", () => {
  const tests = [
    { status: "A" as const, path: "tests/delta-code-routing.test.mjs" },
    { status: "A" as const, path: "tests/delta-code-unrelated.test.mjs" },
    { status: "M" as const, path: ".github/scripts/central-ci.sh" },
    { status: "M" as const, path: "scripts/central-ci-windows.mjs" },
    { status: "A" as const, path: "tests/new-unrelated.test.mjs" },
  ];
  const old = new Map([
    ["tests/dsh-delta-code-routing.test.mjs", 'import "@fongap-labs/dsh-delta-code";\\n'],
    ["tests/dsh-delta-code-unrelated.test.mjs", "test('baseline', () => {});\\n"],
    [".github/scripts/central-ci.sh", "pnpm --filter dsh-delta-code test\\n"],
    ["scripts/central-ci-windows.mjs", 'const name = "dsh-delta-suite"\\n'],
  ]);
  const changed = new Map([
    ["tests/delta-code-routing.test.mjs", 'import "@fongap-labs/delta-code";\\n'],
    ["tests/delta-code-unrelated.test.mjs", "test('unexpected', () => {});\\n"],
    [".github/scripts/central-ci.sh", "pnpm --filter delta-code test\\n"],
    ["scripts/central-ci-windows.mjs", 'const name = "delta-suite"\\n'],
  ]);
  const observed = filterVerifiedPluginNameOnlyChanges(tests, (rev, path) => {
    const found = (rev === "base" ? old : changed).get(path);
    if (!found) throw new Error("Unknown immutable Git object: " + path);
    return Buffer.from(found);
  });
  assert.deepEqual(observed, [tests[1], tests[4]]);
  // Nothing except a canonical filename or the two fixed CI paths is eligible.
  assert.deepEqual(
    filterVerifiedPluginNameOnlyChanges(
      [
        { status: "A", path: "tests/random.test.mjs" },
        { status: "M", path: "scripts/build-release.mjs" },
      ],
      () => {
        throw new Error("No Git read allowed");
      }
    ),
    [
      { status: "A", path: "tests/random.test.mjs" },
      { status: "M", path: "scripts/build-release.mjs" },
    ]
  );
});

test("pinned Delta UI migration request is limited to the exact public plugin baseline", () => {
  const files = [
    { status: "M" as const, path: ".github/scripts/central-ci.ps1" },
    { status: "M" as const, path: ".github/scripts/central-ci.sh" },
    { status: "M" as const, path: "scripts/central-ci-windows.mjs" },
  ];
  assert.equal(
    isPinnedPluginUiMigrationRequest(
      "fongap-labs/plugins",
      "3e40b5238293d20644dcba07b1115114512cc1fa",
      files,
      true
    ),
    true
  );
  assert.equal(
    isPinnedPluginUiMigrationRequest("fongap-labs/plugins", "0".repeat(40), files, true),
    false
  );
  assert.equal(
    isPinnedPluginUiMigrationRequest(
      "fongap-labs/plugins",
      "3e40b5238293d20644dcba07b1115114512cc1fa",
      files,
      false
    ),
    false
  );
  assert.equal(
    isPinnedPluginUiMigrationRequest(
      "fongap-labs/plugins",
      "3e40b5238293d20644dcba07b1115114512cc1fa",
      [{ status: "A", path: ".github/scripts/central-ci.sh" }],
      true
    ),
    false
  );
});
