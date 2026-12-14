import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type ChangedFile,
  centralOwnershipComparisonBase,
  filterReviewedNpmLockBootstrap,
  filterVerifiedPluginUiMigrationChanges,
  inspectEngineeringOwnership,
  isPinnedPluginRenameCandidate,
  isPinnedPluginUiMigrationCandidate,
  PLUGIN_RENAME_BASES,
  PLUGIN_UI_MIGRATION_BASE,
  parseChangedFiles,
  parseOwnershipPolicy,
  runOwnershipGate,
} from "../scripts/central-engineering-gate.ts";

const policy = parseOwnershipPolicy(
  JSON.parse(readFileSync("policies/engineering-ownership.json", "utf8")) as unknown
);
const pinnedPolicy = parseOwnershipPolicy({
  ...policy,
  private_workflow_pins: [
    {
      repository: "fongap-labs/private-fixture",
      path: ".github/workflows/private-release-build.yml",
      blob_sha: "b".repeat(40),
      reason: "Test-only reviewed blob used to verify exact workflow pinning.",
    },
  ],
});
const ciPath = ".github/workflows/ci.yml";
const notifyPath = ".github/workflows/notify-action-worker.yml";
const ciTemplate = readFileSync("templates/bridge/dispatch-central-ci.yml", "utf8");
const notifyTemplate = readFileSync("templates/bridge/notify-action-worker.yml", "utf8");
const files = new Map([
  [ciPath, ciTemplate],
  [notifyPath, notifyTemplate],
]);
const readFile = (path: string) => files.get(path) ?? "";
const template = (path: string) => readFileSync(path, "utf8");
const inspect = (repository: string, changes: ChangedFile[]) =>
  inspectEngineeringOwnership(policy, repository, changes, readFile, template);
const inspectPinned = (repository: string, changes: ChangedFile[]) =>
  inspectEngineeringOwnership(pinnedPolicy, repository, changes, readFile, template);

test("central ownership policy rejects malformed, duplicate and insufficiently justified exceptions", () => {
  assert.equal(policy.control_repository, "fongap-labs/action-worker");
  assert.throws(() => parseOwnershipPolicy({ ...policy, schema_version: 2 }));
  assert.throws(
    () =>
      parseOwnershipPolicy({
        ...policy,
        local_test_exceptions: [...policy.local_test_exceptions, policy.local_test_exceptions[0]],
      }),
    /Duplicate/
  );
  assert.throws(
    () =>
      parseOwnershipPolicy({
        ...policy,
        local_test_exceptions: [
          {
            repository: "fongap-labs/delta",
            path_prefix: "../tests/",
            reason: "Must not allow unsafe path traversal.",
          },
        ],
      }),
    /Invalid/
  );
});

test("new project-local tests are rejected, while unchanged historical suites can be modified", () => {
  const findings = inspect("fongap-labs/plugins", [
    { status: "A", path: "tests/new-feature.test.mjs" },
    { status: "A", path: "packages/dsh-delta-code/src/new.spec.ts" },
    { status: "A", path: "tests/helpers/fixture.js" },
    { status: "M", path: "tests/existing-feature.test.mjs" },
  ]);
  assert.deepEqual(
    findings.map((f) => f.code),
    ["new-local-test", "new-local-test", "new-local-test"]
  );
  assert.deepEqual(
    inspect("fongap-labs/mcp-hub", [
      { status: "A", path: "src/test_helpers.py" },
      { status: "A", path: "tests/auth.test.js" },
    ]).map((x) => x.code),
    ["new-local-test", "new-local-test"]
  );
});

test("central exceptions apply only to the specified repository and subtree", () => {
  assert.deepEqual(
    inspect("fongap-labs/app-source", [
      { status: "A", path: "projects/SecurePigeon/crates/core/tests/check.rs" },
    ]),
    []
  );
  assert.deepEqual(
    inspect("fongap-labs/delta-suite", [
      { status: "A", path: "tests/foundation_runtime_e2e/test_engine.py" },
    ]),
    []
  );
  assert.deepEqual(
    inspect("fongap-labs/plugins", [
      { status: "A", path: "projects/SecurePigeon/crates/core/tests/check.rs" },
    ]).map((x) => x.code),
    ["new-local-test"]
  );
  assert.deepEqual(
    inspect("fongap-labs/action-worker", [{ status: "A", path: "tests/new-control.test.ts" }]),
    []
  );
});

test("workflow changes must be byte-exact approved central templates", () => {
  assert.deepEqual(
    inspect("fongap-labs/ai-gateway", [
      { status: "M", path: ciPath },
      { status: "A", path: notifyPath },
    ]),
    []
  );
  assert.deepEqual(
    inspect("fongap-labs/ai-gateway", [
      { status: "A", path: ".github/workflows/own-ci.yml" },
      { status: "M", path: ".github/workflows/custom-build.yml" },
    ]).map((f) => f.code),
    ["workflow-outside-control", "workflow-outside-control"]
  );
  const changedContent = (path: string) =>
    path === ciPath ? ciTemplate + "\n# extra" : readFile(path);
  assert.deepEqual(
    inspectEngineeringOwnership(
      policy,
      "fongap-labs/ai-gateway",
      [{ status: "M", path: ciPath }],
      changedContent,
      template
    ).map((f) => f.code),
    ["workflow-template-mismatch"]
  );
});

test("private source workflow pins require an exact reviewed blob and never accept plain templates", () => {
  const pin = pinnedPolicy.private_workflow_pins[0];
  assert.ok(pin);
  assert.deepEqual(policy.private_workflow_pins, []);
  const accepted = [{ status: "M" as const, path: pin.path, sha: pin.blob_sha }];
  assert.deepEqual(inspectPinned(pin.repository, accepted), []);
  assert.deepEqual(
    inspectPinned(pin.repository, [{ status: "M", path: pin.path, sha: "a".repeat(40) }]).map(
      (x) => x.code
    ),
    ["private-workflow-blob-mismatch"]
  );
  assert.deepEqual(
    inspectPinned(pin.repository, [{ status: "M", path: pin.path }]).map((x) => x.code),
    ["private-workflow-blob-mismatch"]
  );
  assert.deepEqual(
    inspectPinned(pin.repository, [{ status: "A", path: pin.path, sha: pin.blob_sha }]).map(
      (x) => x.code
    ),
    ["private-workflow-blob-mismatch"]
  );
  assert.deepEqual(
    inspectPinned("fongap-labs/mcp-hub", accepted).map((x) => x.code),
    ["workflow-outside-control"]
  );
  assert.deepEqual(
    inspectPinned(pin.repository, [{ status: "D", path: pin.path }]).map((x) => x.code),
    ["required-workflow-deleted"]
  );
  assert.deepEqual(
    inspectPinned(pin.repository, [
      { status: "A", path: ".github/workflows/private-release-bypass.yml" },
    ]).map((x) => x.code),
    ["workflow-outside-control"]
  );
});

test("reviewed npm bootstrap only accepts the pinned launcher with an added lockfile", () => {
  const repository = "fongap-labs/mcp-hub";
  const base = "8e642c2ca6dfab47fc33e06e70879b9b1801686d";
  const launcher: ChangedFile = {
    status: "M",
    path: ".github/scripts/central-ci.sh",
    sha: "65c41e1dba641922ff7a9a36531fe913b0990cff",
  };
  const lock: ChangedFile = { status: "A", path: "package-lock.json" };
  const changes = [launcher, lock];
  assert.deepEqual(filterReviewedNpmLockBootstrap(repository, base, changes, true), [lock]);
  assert.deepEqual(filterReviewedNpmLockBootstrap(repository, base, [launcher], true), [launcher]);
  assert.deepEqual(filterReviewedNpmLockBootstrap(repository, base, changes, false), changes);
  assert.deepEqual(
    filterReviewedNpmLockBootstrap(repository, "a".repeat(40), changes, true),
    changes
  );
  assert.deepEqual(
    filterReviewedNpmLockBootstrap("fongap-labs/other", base, changes, true),
    changes
  );
  const modified = [{ ...launcher, sha: "b".repeat(40) }, lock];
  assert.deepEqual(filterReviewedNpmLockBootstrap(repository, base, modified, true), modified);
});

test("private Windows control reviews bind an existing launcher to exact private revisions", () => {
  const repository = "fongap-labs/private-fixture";
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const review = {
    repository,
    base_sha: base,
    head_sha: head,
    reason: "Reviewed exact Windows launcher revision for independent builds.",
  };
  const reviewed = parseOwnershipPolicy({ ...policy, private_windows_control_reviews: [review] });
  const path = ".github/scripts/central-ci.ps1";
  const changes: ChangedFile[] = [{ status: "M", path }];
  const check = (revision?: { base: string; head: string }, repo = repository) =>
    inspectEngineeringOwnership(reviewed, repo, changes, readFile, template, revision);
  assert.deepEqual(check({ base, head }), []);
  for (const revision of [undefined, { base: head, head }, { base, head: base }]) {
    assert.equal(check(revision)[0]?.code, "project-owned-ci-control-modified");
  }
  assert.equal(
    check({ base, head }, "fongap-labs/other")[0]?.code,
    "project-owned-ci-control-modified"
  );
  assert.deepEqual(
    inspectEngineeringOwnership(
      reviewed,
      repository,
      [
        { status: "A", path },
        { status: "M", path: ".github/scripts/central-ci.sh" },
      ],
      readFile,
      template,
      { base, head }
    ).map((finding) => finding.code),
    ["new-local-ci-runner", "project-owned-ci-control-modified"]
  );
  assert.throws(
    () => parseOwnershipPolicy({ ...policy, private_windows_control_reviews: [review, review] }),
    /Duplicate private Windows control review/
  );
});

test("private workflow pins reject duplicate, invalid and overlapping ownership", () => {
  const pin = pinnedPolicy.private_workflow_pins[0];
  assert.ok(pin);
  assert.throws(
    () => parseOwnershipPolicy({ ...policy, private_workflow_pins: [pin, pin] }),
    /Duplicate private workflow blob pin/
  );
  assert.throws(
    () =>
      parseOwnershipPolicy({
        ...policy,
        private_workflow_pins: [{ ...pin, blob_sha: "not-a-git-blob" }],
      }),
    /Invalid private workflow blob pin/
  );
  assert.throws(
    () =>
      parseOwnershipPolicy({
        ...policy,
        private_workflow_pins: [{ ...pin, path: ".github/workflows/ci.yml" }],
      }),
    /Invalid private workflow blob pin/
  );
  assert.throws(
    () =>
      parseOwnershipPolicy({
        ...policy,
        private_workflow_pins: [{ ...pin, path: ".github/../secret.yml" }],
      }),
    /Invalid private workflow blob pin/
  );
  assert.throws(
    () =>
      parseOwnershipPolicy({
        ...policy,
        private_workflow_pins: [{ ...pin, repository: policy.control_repository }],
      }),
    /Invalid private workflow blob pin/
  );
  assert.throws(
    () => parseOwnershipPolicy({ ...policy, private_workflow_pins: undefined }),
    /Invalid central engineering ownership policy/
  );
});

test("same-path JavaScript to TypeScript migrations are not new local runners or tests", () => {
  assert.deepEqual(
    inspect("fongap-labs/ai-gateway", [
      { status: "D", path: "scripts/check-gateway.mjs" },
      { status: "A", path: "scripts/check-gateway.ts" },
      { status: "D", path: "tests/legacy-suite.js" },
      { status: "A", path: "tests/legacy-suite.ts" },
    ]),
    []
  );
  assert.deepEqual(
    inspect("fongap-labs/ai-gateway", [
      { status: "D", path: "scripts/check-gateway.mjs" },
      { status: "A", path: "scripts/check-gateway.ts" },
      { status: "A", path: "scripts/build-new.ts" },
    ]).map((finding) => finding.path),
    ["scripts/build-new.ts"]
  );
  assert.deepEqual(
    inspect("fongap-labs/ai-gateway", [
      { status: "D", path: "scripts/central-ci.mjs" },
      { status: "A", path: "scripts/central-ci.ts" },
    ]).map((finding) => finding.code),
    ["project-owned-ci-control-modified"]
  );
  assert.deepEqual(
    inspect("fongap-labs/ai-gateway", [
      { status: "D", path: "scripts/check-gateway.js" },
      { status: "D", path: "scripts/check-gateway.mjs" },
      { status: "A", path: "scripts/check-gateway.ts" },
    ]).map((finding) => finding.code),
    ["new-local-ci-runner"]
  );
});

test("adding a separate CI runner is blocked, project-specific configs remain permitted", () => {
  assert.deepEqual(
    inspect("fongap-labs/mcp-hub", [
      { status: "A", path: ".github/scripts/central-ci.sh" },
      { status: "A", path: "scripts/central-ci-windows.mjs" },
      { status: "A", path: "scripts/build-release.mjs" },
      { status: "A", path: "scripts/check-gateway.mjs" },
      { status: "A", path: "tsconfig.json" },
      { status: "A", path: "packages/desktop/build-config.json" },
    ]).map((f) => f.code),
    ["new-local-ci-runner", "new-local-ci-runner", "new-local-ci-runner", "new-local-ci-runner"]
  );
});

test("changes to legacy CI control and deletion of mandatory workflow cannot bypass the gate", () => {
  assert.deepEqual(
    inspect("fongap-labs/plugins", [
      { status: "M", path: ".github/scripts/central-ci.sh" },
      { status: "D", path: ciPath },
      { status: "D", path: notifyPath },
      { status: "D", path: ".github/execution-manifest.json" },
      { status: "D", path: ".github/workflows/legacy-local-build.yml" },
    ]).map((f) => f.code),
    [
      "project-owned-ci-control-modified",
      "required-workflow-deleted",
      "required-workflow-deleted",
      "execution-manifest-deleted",
    ]
  );
});

test("git change parser fails closed on invalid, truncated or ambiguous records", () => {
  assert.deepEqual(parseChangedFiles("A\0tests/new.test.mjs\0M\0src/index.ts\0"), [
    { status: "A", path: "tests/new.test.mjs" },
    { status: "M", path: "src/index.ts" },
  ]);
  assert.deepEqual(parseChangedFiles("D\0.github/workflows/ci.yml\0"), [
    { status: "D", path: ".github/workflows/ci.yml" },
  ]);
  assert.deepEqual(parseChangedFiles(""), []);
  assert.throws(() => parseChangedFiles("A\0src/x"), /incomplete/);
  assert.throws(() => parseChangedFiles("X\0src/x\0"), /invalid/);
  assert.throws(
    () => inspect("fongap-labs/mcp-hub", [{ status: "A", path: "tests/../src/bypass.test.ts" }]),
    /Invalid git change/
  );
});

test("real git rename into a local tests directory is not mistaken for an allowed modification", () => {
  const root = mkdtempSync(join(tmpdir(), "aw-engineering-gate-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Governance test");
    git("config", "user.email", "governance.invalid");
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "sample.mjs"), "export default 1;\n");
    git("add", ".");
    git("commit", "-m", "baseline");
    const base = git("rev-parse", "HEAD");
    mkdirSync(join(root, "tests"), { recursive: true });
    git("mv", "docs/sample.mjs", "tests/new.test.mjs");
    git("commit", "-m", "move into local suite");
    const head = git("rev-parse", "HEAD");
    assert.throws(
      () => runOwnershipGate(root, base, head, "fongap-labs/mcp-hub"),
      /new-local-test/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("central engineering ownership is checked before either platform sandbox starts", () => {
  const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  const security = workflow.slice(
    workflow.indexOf("  security:"),
    workflow.indexOf("\n  windows:")
  );
  const policyStep = security.indexOf("- name: Enforce central engineering ownership");
  const fastScreen = security.indexOf("- name: Fast source syntax screen");
  assert.ok(fastScreen >= 0 && policyStep > fastScreen);
  assert.match(security, /node scripts\/central-engineering-gate\.ts/);
  assert.match(security, /POLICY_BASE_SHA: \$\{\{ needs\.prepare\.outputs\.diff_base_sha \}\}/);
  assert.match(security, /POLICY_HEAD_SHA: \$\{\{ needs\.prepare\.outputs\.head_sha \}\}/);
  for (const job of ["linux", "windows"]) {
    const jobStart = workflow.indexOf(`  ${job}:\n`);
    const jobEnd = workflow.indexOf(job === "linux" ? "\n  security:" : "\n  finalize:", jobStart);
    const section = workflow.slice(jobStart, jobEnd);
    assert.match(section, /needs: \[prepare, security\]/);
  }
});

test("Delta desktop builder has valid shell syntax", () => {
  if (process.platform === "win32") return;
  execFileSync("bash", ["-n", "tests/packs/delta/desktop-build-ci.sh"]);
});

test("Delta diagnostics smoke is conditional on the source module", () => {
  const build = readFileSync("tests/packs/delta/desktop-build-ci.sh", "utf8");
  assert.ok(build.includes("if [[ -f apps/desktop/src/local-diagnostics.ts ]]; then"));
  assert.match(build, /local-diagnostics-smoke\.mjs"\nfi/);
});

test("Delta desktop builder compiles referenced libraries before package-local TypeScript", () => {
  const build = readFileSync("tests/packs/delta/desktop-build-ci.sh", "utf8");
  const install = build.indexOf("pnpm install --frozen-lockfile");
  const references = build.indexOf("pnpm run build:lib:host");
  assert.equal(build.includes("pnpm run build:lib\n"), false);
  const desktop = build.indexOf("pnpm run build:desktop");
  assert.ok(install > 0);
  assert.ok(references > install);
  assert.ok(desktop > references);
});

test("the local ownership gate uses only exact centrally pinned source imports", () => {
  const bootstrap = "7556dc8dfede03053e35359f2b55dd299da1f3ee";
  const upstream = "2e39e70496aa02986ca6a820c5d497e816b69d7e";
  assert.equal(centralOwnershipComparisonBase(bootstrap), upstream);
  assert.equal(
    centralOwnershipComparisonBase("3effeb139e9af5198bfa5d380b1d3457caea4fcb"),
    "4b399c39a6d1479cd84ca591b4d7c88e24d38a96"
  );
  assert.equal(centralOwnershipComparisonBase(upstream), upstream);
  assert.equal(centralOwnershipComparisonBase("0".repeat(40)), "0".repeat(40));
});

test("plugin rename proof candidates are limited to existing paths and the two CI controls", () => {
  const allowed = [
    { status: "A" as const, path: "tests/delta-code-routing.test.mjs" },
    { status: "A" as const, path: "tests/delta-suite-native.test.mjs" },
    { status: "M" as const, path: ".github/scripts/central-ci.sh" },
    { status: "M" as const, path: "scripts/central-ci-windows.mjs" },
  ];
  const blocked = [
    { status: "A" as const, path: "tests/new-feature.test.mjs" },
    { status: "A" as const, path: "scripts/central-ci-windows.mjs" },
    { status: "M" as const, path: "tests/delta-code-routing.test.mjs" },
    { status: "A" as const, path: "tests/delta-other.test.mjs" },
  ];
  assert.ok(allowed.every(isPinnedPluginRenameCandidate));
  assert.ok(blocked.every((item) => !isPinnedPluginRenameCandidate(item)));
});

test("plugin rename allowance pins only the two verified main baselines", () => {
  assert.deepEqual(
    [...PLUGIN_RENAME_BASES],
    ["f6f265ae211cfa99830d214c3fba3319e5a5ce1c", "094ad41c4948155419eb12a53be6709d88272c3d"]
  );
  assert.equal(PLUGIN_RENAME_BASES.has("0".repeat(40)), false);
});

test("pinned Delta UI product migration accepts only exact central CI path updates", () => {
  assert.equal(PLUGIN_UI_MIGRATION_BASE, "3e40b5238293d20644dcba07b1115114512cc1fa");
  const baseFiles = new Map([
    [
      ".github/scripts/central-ci.ps1",
      "throw 'Missing Delta Suite Windows CI entrypoint.'\nthrow \"Delta Suite Windows CI failed.\"\n",
    ],
    [
      ".github/scripts/central-ci.sh",
      "HOST_TSCONFIGS=(\n  packages/delta-code/tsconfig.json\n  packages/delta-suite/tsconfig.json\n)\nCLIENT_TSCONFIG=packages/delta-suite/tsconfig.client.json",
    ],
    [
      "scripts/central-ci-windows.mjs",
      "const configurations = [\n  'packages/shared/tsconfig.json',\n  'packages/delta-code/tsconfig.json',\n  'packages/delta-suite/tsconfig.json',\n  'packages/delta-suite/tsconfig.client.json',\n]\nexecute(process.execPath, ['packages/delta-suite/scripts/finalize-client.mjs'],\n  'finalize Delta client')",
    ],
  ]);
  const headFiles = new Map([
    [
      ".github/scripts/central-ci.ps1",
      "throw 'Missing Delta UI Windows CI entrypoint.'\nthrow \"Delta UI Windows CI failed.\"\n",
    ],
    [
      ".github/scripts/central-ci.sh",
      "HOST_TSCONFIGS=(\n  packages/delta-code/tsconfig.json\n  packages/delta-ui/tsconfig.json\n  packages/delta-suite/tsconfig.json\n)\nCLIENT_TSCONFIG=packages/delta-ui/tsconfig.client.json",
    ],
    [
      "scripts/central-ci-windows.mjs",
      "const configurations = [\n  'packages/shared/tsconfig.json',\n  'packages/delta-code/tsconfig.json',\n  'packages/delta-ui/tsconfig.json',\n  'packages/delta-suite/tsconfig.json',\n  'packages/delta-ui/tsconfig.client.json',\n]\nexecute(process.execPath, ['packages/delta-ui/scripts/finalize-client.mjs'],\n  'finalize Delta client')",
    ],
  ]);
  const changes = [...baseFiles.keys()].map((path) => ({ status: "M" as const, path }));
  assert.ok(changes.every(isPinnedPluginUiMigrationCandidate));
  const readAtRevision = (revision: "base" | "head", path: string) =>
    Buffer.from((revision === "base" ? baseFiles : headFiles).get(path) ?? "");
  assert.deepEqual(filterVerifiedPluginUiMigrationChanges(changes, readAtRevision), []);

  const tampered = new Map(headFiles);
  tampered.set(
    ".github/scripts/central-ci.sh",
    (tampered.get(".github/scripts/central-ci.sh") ?? "") + "\n# unreviewed change"
  );
  const readTampered = (revision: "base" | "head", path: string) =>
    Buffer.from((revision === "base" ? baseFiles : tampered).get(path) ?? "");
  assert.deepEqual(
    filterVerifiedPluginUiMigrationChanges(changes, readTampered).map((file) => file.path),
    [".github/scripts/central-ci.sh"]
  );
  assert.equal(
    isPinnedPluginUiMigrationCandidate({ status: "A", path: ".github/scripts/central-ci.sh" }),
    false
  );
});

test("private main ref ownership accepts only security-approved historical workflow bytes", () => {
  const path = ".github/workflows/private-source-ci.yml";
  const trusted = readFileSync("templates/bridge/private-source-ci.yml", "utf8");
  const historical = trusted
    .replace(
      /private-source-ci\.yml@[a-f0-9]{40}/,
      "private-source-ci.yml@5355b7de15c7b84096a924fc3b41999fdea7e658"
    )
    .replace(
      /action_worker_sha: [a-f0-9]{40}/,
      "action_worker_sha: 5355b7de15c7b84096a924fc3b41999fdea7e658"
    );
  const historicalBridge = notifyTemplate + "# previous approved bridge\n";
  const security = JSON.parse(template("policies/security.json"));
  const readPolicy = (name: string): string =>
    name === "policies/security.json"
      ? JSON.stringify({
          ...security,
          approved_workflows: [
            ...security.approved_workflows,
            {
              path: notifyPath,
              sha256: createHash("sha256").update(historicalBridge).digest("hex"),
            },
          ],
        })
      : template(name);
  const revision = { base: "a".repeat(40), head: "b".repeat(40) };
  for (const [workflow, contents] of [
    [path, historical],
    [notifyPath, historicalBridge],
  ] as const) {
    for (const status of ["A", "M"] as const) {
      const change: ChangedFile[] = [{ status, path: workflow }];
      assert.deepEqual(
        inspectEngineeringOwnership(
          policy,
          "fongap-labs/private-fixture",
          change,
          () => contents,
          readPolicy,
          revision,
          true
        ),
        []
      );
      assert.equal(
        inspectEngineeringOwnership(
          policy,
          "fongap-labs/private-fixture",
          change,
          () => contents,
          readPolicy,
          revision
        )[0]?.code,
        "workflow-template-mismatch"
      );
      assert.equal(
        inspectEngineeringOwnership(
          policy,
          "fongap-labs/private-fixture",
          change,
          () => contents + "# changed\n",
          readPolicy,
          revision,
          true
        )[0]?.code,
        "workflow-template-mismatch"
      );
    }
  }
});
