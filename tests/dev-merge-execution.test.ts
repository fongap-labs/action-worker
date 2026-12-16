import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { managedRepositoryRulesets } from "../scripts/apply-repository-settings.ts";
import {
  branchNameForRole,
  devMergeQueueRule,
} from "../scripts/branch-publication-policy.ts";
import { isClosedDevProtection } from "../scripts/dev-bootstrap-authorization.ts";
import {
  authorizeDevMerge,
  devMergePolicyEnabled,
  executeDevMerge,
  protectedMergeRuleset,
  requireLiveProtection,
} from "../scripts/dev-merge-execution.ts";
import { GithubHttpError } from "../scripts/github-api.ts";
import { completeQueuedMerge } from "../scripts/merge-queue-execution.ts";

const policy: Record<string, unknown> = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
const stableBranch = branchNameForRole("stable");
const developmentBranch = branchNameForRole("development");
const betaBranch = branchNameForRole("beta");
const repositoryPolicy = {
  ...(
    JSON.parse(readFileSync("policies/repository-access.json", "utf8")) as {
      grants: Record<string, string[]>;
    }
  ).grants,
  "fongap-labs/example": ["pr", "dev"],
  "fongap-labs/queue-example": ["pr", "dev", "dev-merge-queue"],
};
const closedPolicy = { ...policy, dev_merge_mode: "closed" };
const identity = {
  repository: "fongap-labs/example",
  prNumber: 7,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  runUrl: "https://github.com/fongap-labs/action-worker/actions/runs/51",
  controlRepository: "fongap-labs/action-worker",
};

test("closed versioned dev protection withholds all merge writes and even live reads", async () => {
  const reader = {
    async get(): Promise<unknown> {
      return assert.fail("closed policy must not read or write target");
    },
  };
  assert.equal(
    devMergePolicyEnabled(
      closedPolicy,
      identity.repository,
      identity.controlRepository,
      repositoryPolicy
    ),
    false
  );
  assert.equal(
    await authorizeDevMerge(reader, closedPolicy, identity, repositoryPolicy),
    undefined
  );
  await assert.rejects(
    executeDevMerge(
      reader,
      closedPolicy,
      identity,
      async () => assert.fail("merge must not be attempted"),
      async () => assert.fail("receipt must not be published"),
      repositoryPolicy
    ),
    /disabled by central policy/
  );
});

test("only a confirmed private platform plan restriction permits compensating merge admission", async () => {
  const reader = (error: GithubHttpError) => ({
    async get(): Promise<unknown> {
      throw error;
    },
  });
  const restriction = reader(new GithubHttpError(403, undefined, { kind: "plan-restriction" }));
  await requireLiveProtection(restriction, identity.repository, identity.controlRepository, true);
  await assert.rejects(
    requireLiveProtection(restriction, identity.repository, identity.controlRepository)
  );
  for (const error of [
    new GithubHttpError(403, undefined, { kind: "permission" }),
    new GithubHttpError(429),
    new GithubHttpError(404),
  ]) {
    await assert.rejects(
      requireLiveProtection(reader(error), identity.repository, identity.controlRepository, true)
    );
  }
});

test("development protection requires strict independent status and no bypass", () => {
  const main = (policy as { rulesets: Array<Record<string, unknown>> }).rulesets[0]!;
  const dev = {
    ...main,
    name: "Protect Development Branch",
    conditions: { ref_name: { exclude: [], include: [`refs/heads/${developmentBranch}`] } },
    rules: [
      { type: "creation" },
      ...(main.rules as Array<Record<string, unknown>>).map((rule) =>
        rule.type === "required_status_checks"
          ? {
              ...rule,
              parameters: {
                strict_required_status_checks_policy: true,
                required_status_checks: [
                  { context: "validate-merge-dev", integration_id: 5609149 },
                ],
              },
            }
          : rule
      ),
    ],
  };
  assert.equal(protectedMergeRuleset(dev, developmentBranch), true);
  assert.equal(protectedMergeRuleset(dev, stableBranch), false);
  assert.equal(
    protectedMergeRuleset({ ...dev, bypass_actors: [{ actor_id: 1 }] }, developmentBranch),
    false
  );
  assert.equal(
    protectedMergeRuleset(
      { ...dev, rules: [...dev.rules, { type: "update" }] },
      developmentBranch
    ),
    false
  );
});

test("automatic dev policy follows explicit repository capabilities", () => {
  for (const repository of ["fongap-labs/example"]) {
    const selected = managedRepositoryRulesets(
      policy,
      repository,
      identity.controlRepository,
      true,
      repositoryPolicy
    );
    const queue = devMergeQueueRule(policy, repository, repositoryPolicy);
    const selectedDev = selected.find((rule) => rule.name === "Protect Development Branch");
    assert.ok(selectedDev);
    assert.equal(protectedMergeRuleset(selectedDev, developmentBranch, false, queue), true);
    const selectedCheck = (
      selectedDev.rules as Array<{ type: string; parameters?: Record<string, unknown> }>
    ).find((rule) => rule.type === "required_status_checks");
    assert.equal(selectedCheck?.parameters?.strict_required_status_checks_policy, queue === undefined);
    assert.equal(
      devMergePolicyEnabled(policy, repository, identity.controlRepository, repositoryPolicy),
      true
    );
    const unready = managedRepositoryRulesets(
      policy,
      repository,
      identity.controlRepository,
      false,
      repositoryPolicy
    );
    assert.equal(
      isClosedDevProtection(unready.find((rule) => rule.name === "Protect Development Branch")),
      true
    );
  }
  for (const repository of [
    "fongap-labs/app-source",
    "fongap-labs/delta-suite",
    "fongap-labs/delta",
    "fongap-labs/plugins",
  ]) {
    assert.equal(
      devMergePolicyEnabled(policy, repository, identity.controlRepository, repositoryPolicy),
      false
    );
  }
  assert.equal(
    devMergePolicyEnabled(
      policy,
      "fongap-labs/new-repo",
      identity.controlRepository,
      repositoryPolicy
    ),
    false
  );
  const ungranted = managedRepositoryRulesets(
    policy,
    "fongap-labs/new-repo",
    identity.controlRepository,
    true,
    repositoryPolicy
  );
  assert.equal(
    isClosedDevProtection(ungranted.find((rule) => rule.name === "Protect Development Branch")),
    true
  );
  assert.equal(
    devMergePolicyEnabled(policy, "outside/example", identity.controlRepository, repositoryPolicy),
    false
  );
  const controller = managedRepositoryRulesets(
    policy,
    identity.controlRepository,
    identity.controlRepository,
    true,
    repositoryPolicy
  );
  const main = controller.find((rule) => rule.name === "Protect Stable Branch");
  const next = controller.find((rule) => rule.name === "Protect Beta Branch");
  assert.equal(protectedMergeRuleset(main, stableBranch, true), true);
  assert.equal(protectedMergeRuleset(main, stableBranch), false);
  assert.ok(next);
  assert.deepEqual(next.conditions.ref_name, {
    exclude: [],
    include: [`refs/heads/${betaBranch}`],
  });
  assert.equal(next.enforcement, "active");
  const nextRules = next.rules as Array<{ type: string }>;
  assert.ok(nextRules.some((rule) => rule.type === "pull_request"));
  assert.equal(
    nextRules.some((rule) => rule.type === "update"),
    false
  );
  assert.equal(
    controller.some((rule) => rule.name === "Protect Reserved Branches"),
    false
  );
  for (const repository of [
    "fongap-labs/action-worker",
    "fongap-labs/ai-gateway",
    "fongap-labs/external-vault",
    "fongap-labs/internal-vault",
    "fongap-labs/mcp-hub",
  ]) {
    assert.equal(
      devMergePolicyEnabled(policy, repository, identity.controlRepository, repositoryPolicy),
      false
    );
    const selected = managedRepositoryRulesets(
      policy,
      repository,
      identity.controlRepository,
      true,
      repositoryPolicy
    );
    const selectedNext = selected.find((rule) => rule.name === "Protect Beta Branch");
    assert.ok(selectedNext);
    const nextCheck = (
      selectedNext.rules as Array<{ type: string; parameters?: Record<string, unknown> }>
    ).find((rule) => rule.type === "required_status_checks");
    assert.deepEqual(nextCheck?.parameters?.required_status_checks, [
      {
        context: "validate-merge-next",
        integration_id: repository === identity.controlRepository ? 15368 : 5609149,
      },
    ]);
    assert.equal(
      isClosedDevProtection(selected.find((rule) => rule.name === "Protect Development Branch")),
      true
    );
    assert.equal(
      selected.some((rule) => rule.name === "Protect Reserved Branches"),
      false
    );
  }
  assert.throws(() =>
    managedRepositoryRulesets(
      { ...policy, dev_disabled_repositories: ["outside/example"] },
      identity.repository,
      identity.controlRepository,
      true,
      repositoryPolicy
    )
  );
  assert.throws(() =>
    managedRepositoryRulesets(
      { ...policy, dev_merge_mode: "invalid" },
      identity.repository,
      identity.controlRepository,
      true,
      repositoryPolicy
    )
  );
});

test("merge queue requires an explicit repository capability and retains native protection", () => {
  const queuePolicy = policy.merge_queue as Record<string, unknown>;
  const withoutQueueGrant = {
    ...repositoryPolicy,
    "fongap-labs/queue-example": ["pr", "dev"],
  };
  assert.equal(devMergeQueueRule(policy, "fongap-labs/queue-example", withoutQueueGrant), undefined);
  assert.equal(devMergeQueueRule(closedPolicy, "fongap-labs/queue-example", repositoryPolicy), undefined);
  assert.equal(
    devMergePolicyEnabled(
      closedPolicy,
      "fongap-labs/queue-example",
      identity.controlRepository,
      repositoryPolicy
    ),
    false
  );
  assert.deepEqual(Object.keys(queuePolicy), ["parameters"]);
  const queue = devMergeQueueRule(policy, "fongap-labs/queue-example", repositoryPolicy);
  const rules = managedRepositoryRulesets(
    policy,
    "fongap-labs/queue-example",
    identity.controlRepository,
    true,
    repositoryPolicy
  );
  const dev = rules.find((rule) => rule.name === "Protect Development Branch");
  assert.ok(dev);
  assert.ok(queue);
  assert.equal(protectedMergeRuleset(dev, developmentBranch, false, queue), true);
  assert.equal(protectedMergeRuleset(dev, developmentBranch), false);
  const devCheck = (
    dev.rules as Array<{ type: string; parameters?: Record<string, unknown> }>
  ).find((rule) => rule.type === "required_status_checks");
  assert.equal(devCheck?.parameters?.strict_required_status_checks_policy, false);
  // The shared merge-queue capability also enrolls an enabled dev branch.
  assert.ok(devMergeQueueRule(policy, "fongap-labs/queue-example", repositoryPolicy));
  assert.equal(
    devMergeQueueRule(policy, "fongap-labs/queue-example", {
      ...repositoryPolicy,
      "fongap-labs/queue-example": ["pr", "dev"],
    }),
    undefined
  );
  assert.equal(
    devMergePolicyEnabled(
      policy,
      "fongap-labs/queue-example",
      identity.controlRepository,
      repositoryPolicy
    ),
    true
  );
});

test("queue admission is not merge success and unverified groups cannot pass", async () => {
  let isApproved = false;
  let isMerged = false;
  let entry = "";
  const sha = "e".repeat(40);
  const transport = {
    enqueue: async () => {
      entry = "entry";
      return entry;
    },
    entry: async () => entry,
    runs: async () => ["untrusted", "verified"],
    approve: async (run: unknown) => {
      if (run !== "verified") return false;
      isApproved = true;
      return true;
    },
    result: async () => (isMerged ? { merged: true as const, sha } : undefined),
    wait: async () => {
      assert.equal(isApproved, true);
      entry = "";
      isMerged = true;
    },
  };
  assert.deepEqual(await completeQueuedMerge(transport, 2), { merged: true, sha });
  isMerged = false;
  isApproved = false;
  entry = "";
  await assert.rejects(
    completeQueuedMerge({ ...transport, approve: async () => false, wait: async () => {} }, 2),
    /bounded validation window/
  );
  isMerged = true;
  await assert.rejects(completeQueuedMerge(transport, 2), /before central approval/);
});

test("a rebuilt merge queue group requires a fresh verdict instead of failing", async () => {
  let entry = "entry-1";
  let isMerged = false;
  let approvals = 0;
  const sha = "e".repeat(40);
  const transport = {
    enqueue: async () => entry,
    entry: async () => entry,
    runs: async () => ["verified"],
    approve: async () => {
      approvals += 1;
      return true;
    },
    result: async () => (isMerged ? { merged: true as const, sha } : undefined),
    wait: async () => {
      if (approvals === 1) entry = "entry-2";
      else if (approvals >= 2) isMerged = true;
    },
  };
  assert.deepEqual(await completeQueuedMerge(transport, 5), { merged: true, sha });
  assert.equal(approvals, 2);
});
