import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseDependencyPolicy } from "../scripts/dependency-version-policy.ts";
import {
  buildAgentGuideProposal,
  buildEngineeringProposal,
  buildNodeProposal,
  publishNodeProposal,
  requiresProposalAuthorization,
} from "../scripts/propose-dependency-update.ts";
import { defaultBranch, repositoryBranches } from "../scripts/branch-publication-policy.ts";

const repo = "fongap-labs/ai-gateway";
const stableBranch = defaultBranch(repo);
const betaBranch = repositoryBranches(repo).find(
  (record) => !record.isDefault && record.channels.includes("beta")
)!.branch;
const date = "2026-11-27";
const policy = parseDependencyPolicy(
  JSON.parse(readFileSync("policies/dependency-versions.json", "utf8")),
  "fongap-labs"
);
const target = policy.catalog.get("tool:node")?.version;
const record = "# 更新日志\n\n## [Unreleased]\n\n## [1.0.0]\n";
const manifest = JSON.stringify({ engines: { node: ">=22" }, dependencies: { react: "18.0.0" } });
const lock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { engines: { node: ">=22" }, dependencies: { react: "18.0.0" } },
    "node_modules/react": { version: "18.0.0", integrity: "sha512-example" },
  },
});


test("Node proposals update npm root metadata without altering resolved dependencies", () => {
  const changes = buildNodeProposal(
    policy,
    repo,
    new Map([
      ["package.json", manifest],
      ["package-lock.json", lock],
      [".node-version", "22.0.0\n"],
      ["CHANGELOG.md", record],
    ]),
    date
  );
  const output = new Map(changes.map((change) => [change.path, change.content]));
  assert.equal(output.get(".node-version"), target + "\n");
  const updated = JSON.parse(output.get("package.json") ?? "");
  const updatedLock = JSON.parse(output.get("package-lock.json") ?? "");
  assert.equal(updated.engines.node, target);
  assert.equal(updatedLock.packages[""].engines.node, target);
  assert.deepEqual(updated.dependencies, JSON.parse(manifest).dependencies);
  assert.deepEqual(
    updatedLock.packages["node_modules/react"],
    JSON.parse(lock).packages["node_modules/react"]
  );
  assert.equal(output.has("CHANGELOG.md"), false);
});

test("ambiguous lock managers and missing locks do not receive engine metadata edits", () => {
  for (const extra of [
    [],
    [
      ["package-lock.json", lock],
      ["pnpm-lock.yaml", "lock"],
    ],
  ]) {
    const files = new Map<string, string>([
      ["package.json", manifest],
      ["CHANGELOG.md", record],
    ]);
    for (const pair of extra) {
      files.set(pair[0] ?? "", pair[1] ?? "");
    }
    assert.deepEqual(buildNodeProposal(policy, repo, files, date), []);
  }
});

test("pnpm root engine metadata is updated without modifying the resolved lock", () => {
  const files = new Map([
    ["package.json", JSON.stringify({ engines: { node: ">=22" }, packageManager: "pnpm@11.28.5" })],
    ["pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies: {}\n"],
    ["CHANGELOG.md", record],
  ]);
  const changes = buildNodeProposal(policy, repo, files, date);
  assert.equal(
    changes.some((change) => change.path === "pnpm-lock.yaml"),
    false
  );
  assert.equal(
    JSON.parse(changes.find((change) => change.path === "package.json")?.content ?? "").engines
      .node,
    target
  );
});

test("an existing open proposal is reused rather than writing a duplicate branch", async () => {
  const changes = buildNodeProposal(
    policy,
    repo,
    new Map([
      [".node-version", "22.0.0"],
      ["CHANGELOG.md", record],
    ]),
    date
  );
  const result = await publishNodeProposal(
    {
      async get(path) {
        assert.ok(path.includes(`pulls?state=open&base=${stableBranch}`));
        return [
          { number: 42, head: { repo: { full_name: repo }, ref: "chore/dependency-baseline-abc" } },
        ];
      },
    },
    async () => assert.fail("Existing proposal must not trigger a write"),
    repo,
    { sha: "a".repeat(40), tree: "b".repeat(40), files: new Map() },
    changes
  );
  assert.equal(result, 42);
});

test("a closed exact proposal is not recreated, and unverifiable history blocks writes", async () => {
  const snapshot = { sha: "a".repeat(40), tree: "b".repeat(40), files: new Map<string, string>() };
  const changes = buildNodeProposal(
    policy,
    repo,
    new Map([
      [".node-version", "22.0.0"],
      ["CHANGELOG.md", record],
    ]),
    date
  );
  for (const isValid of [true, false]) {
    const result = publishNodeProposal(
      {
        async get(path) {
          if (path.includes("state=open")) return [];
          const query = new URL("https://api.github.com/" + path).searchParams;
          assert.equal(query.get("state"), "closed");
          assert.equal(query.get("base"), betaBranch);
          const head = query.get("head") ?? "";
          assert.match(head, /^fongap-labs:chore\/dependency-baseline-next-[a-f0-9]{24}$/);
          return [
            {
              number: 42,
              state: "closed",
              head: {
                repo: { full_name: repo },
                ref: isValid ? head.split(":")[1] : "unrelated",
              },
              base: { ref: betaBranch },
            },
          ];
        },
      },
      async () => assert.fail("Closed or unverifiable proposal must not trigger a write"),
      repo,
      snapshot,
      changes,
      betaBranch
    );
    if (isValid) assert.equal(await result, null);
    else await assert.rejects(result, /Closed proposal identity is invalid/);
  }
});

test("engineering proposal resolves only catalogued dev dependencies", () => {
  const packageJson = JSON.stringify({
    engines: { node: ">=22" },
    devDependencies: { typescript: "6.0.3", vite: "7.0.0", react: "18.0.0" },
  });
  const packageLock = JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": {
        engines: { node: ">=22" },
        devDependencies: { typescript: "6.0.3", vite: "7.0.0", react: "18.0.0" },
      },
      "node_modules/typescript": { version: "6.0.3", integrity: "sha512-example" },
    },
  });
  const snapshot = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    files: new Map([
      ["package.json", packageJson],
      ["package-lock.json", packageLock],
      ["CHANGELOG.md", record],
    ]),
  };
  const publicResult = buildEngineeringProposal(
    policy,
    repo,
    betaBranch,
    snapshot,
    date,
    true
  );
  const manifestResult = JSON.parse(
    publicResult.changes.find((item) => item.path === "package.json")?.content ?? ""
  );
  assert.equal(publicResult.lockPath, "package-lock.json");
  assert.equal(
    manifestResult.devDependencies.typescript,
    policy.catalog.get("npm:typescript")?.version
  );
  assert.equal(manifestResult.devDependencies.vite, policy.catalog.get("npm:vite")?.version);
  assert.equal(manifestResult.devDependencies.react, "18.0.0");
  const privateResult = buildEngineeringProposal(policy, repo, stableBranch, snapshot, date, false);
  assert.equal(privateResult.lockPath, null);
  const privateManifest = JSON.parse(
    privateResult.changes.find((item) => item.path === "package.json")?.content ?? ""
  );
  assert.equal(privateManifest.devDependencies.typescript, "6.0.3");
});

test("only changed public plans require administrator authorization and publish always does", () => {
  assert.equal(requiresProposalAuthorization("compute", 1), false);
  assert.equal(requiresProposalAuthorization("prepare", 0), false);
  assert.equal(requiresProposalAuthorization("prepare", 1), true);
  assert.equal(requiresProposalAuthorization("publish", 0), true);
  assert.equal(requiresProposalAuthorization("publish", 1), true);
});

test("removed compatibility exception requires an authorized alignment proposal", () => {
  const snapshot = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    files: new Map([
      [
        "package.json",
        JSON.stringify({
          engines: { node: target },
          packageManager: "pnpm@11.29.1",
          devDependencies: {
            typescript: "^6.0.3",
            "@typescript/native": "npm:typescript@7.0.2",
          },
        }),
      ],
      ["pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies: {}\n"],
      ["CHANGELOG.md", record],
    ]),
  };
  const expected = JSON.stringify(
    {
      engines: { node: target },
      packageManager: "pnpm@11.29.1",
      devDependencies: {
        typescript: "7.0.2",
        "@typescript/native": "npm:typescript@7.0.2",
      },
    },
    null,
    2
  );
  for (const branch of [stableBranch] as const) {
    for (const day of [date, "2027-01-01"]) {
      const result = buildEngineeringProposal(
        policy,
        "fongap-labs/delta",
        branch,
        snapshot,
        day,
        true
      );
      assert.deepEqual(result.changes, [
        { path: "package.json", mode: "100644", type: "blob", content: expected },
      ]);
      assert.equal(result.lockPath, "pnpm-lock.yaml");
      assert.equal(requiresProposalAuthorization("prepare", result.changes.length), true);
    }
  }
});

test("active compatibility exceptions still suppress alignment proposals", () => {
  const snapshot = {
    sha: "a".repeat(40),
    tree: "b".repeat(40),
    files: new Map([
      [
        "package.json",
        JSON.stringify({
          engines: { node: target },
          packageManager: "pnpm@11.29.1",
          devDependencies: { vite: "^6.4.3" },
        }),
      ],
      ["pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies: {}\n"],
      ["CHANGELOG.md", record],
    ]),
  };
  for (const branch of [stableBranch] as const) {
    for (const day of [date, "2027-01-01"]) {
      const result = buildEngineeringProposal(
        policy,
        "fongap-labs/delta",
        branch,
        snapshot,
        day,
        true
      );
      assert.deepEqual(result.changes, []);
      assert.equal(result.lockPath, null);
    }
  }
});

test("guide synchronization keeps project rules in AGENTS.md and is idempotent", () => {
  const central = readFileSync("docs/AGENT_POLICY.md", "utf8");
  const agents = readFileSync("AGENTS.md", "utf8");
  const claude = readFileSync("CLAUDE.md", "utf8");
  const files = new Map([["AGENTS.md", "# AGENTS\n- Product boundary."]]);
  const changes = buildAgentGuideProposal(central, repo, files, agents, claude);
  assert.ok(changes);
  assert.deepEqual(changes.map((change) => change.path), ["AGENTS.md", "CLAUDE.md"]);
  assert.match(changes[0]!.content, /Product boundary/);
  assert.match(changes[0]!.content, /按任务要求做到位即可/);
  assert.doesNotMatch(changes[0]!.content, /AGENT_CONTEXT\.md/);
  assert.equal(changes[1]!.content, claude);
  for (const change of changes) files.set(change.path, change.content);
  assert.deepEqual(buildAgentGuideProposal(central, repo, files, agents, claude), []);
});

test("guide synchronization defers legacy context and custom Claude files for explicit migration", () => {
  const central = readFileSync("docs/AGENT_POLICY.md", "utf8");
  const agents = readFileSync("AGENTS.md", "utf8");
  const claude = readFileSync("CLAUDE.md", "utf8");
  for (const input of [
    new Map([["AGENTS.md", "Existing rules."], ["AGENT_CONTEXT.md", "Legacy constraints."]]),
    new Map([["AGENTS.md", "See AGENT_CONTEXT.md."]]),
    new Map([["AGENTS.md", "Existing rules."], ["CLAUDE.md", "Custom constraints."]]),
  ]) {
    assert.equal(buildAgentGuideProposal(central, repo, input, agents, claude), undefined);
  }
});
