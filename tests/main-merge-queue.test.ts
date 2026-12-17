import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { managedRepositoryRulesets, readQueueConfiguration } from "../scripts/apply-repository-settings.ts";
import {
  branchNameForRole,
  branchRulesetName,
  mergeQueueRule,
} from "../scripts/branch-publication-policy.ts";

const policy: unknown = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
const grants = (
  JSON.parse(readFileSync("policies/repository-access.json", "utf8")) as {
    grants: Record<string, string[]>;
  }
).grants;
const control = "fongap-labs/action-worker";
const stableBranch = branchNameForRole("stable", policy);
const betaBranch = branchNameForRole("beta", policy);

test("queue parameters follow visibility, explicit overrides and platform support", () => {
  const repository = "fongap-labs/example";
  const authorization = { [repository]: ["pr", "merge-queue"] };
  const configured = structuredClone(policy) as { merge_queue: { public_parameters: Record<string, number>; repository_overrides: Record<string, unknown> } };
  configured.merge_queue.public_parameters = { max_entries_to_build: 3, max_entries_to_merge: 5 };
  const publicQueue = mergeQueueRule(configured, repository, stableBranch, authorization, "public");
  assert.equal(publicQueue?.parameters.max_entries_to_build, 3);
  assert.equal(publicQueue?.parameters.max_entries_to_merge, 5);
  for (const visibility of ["private", "internal"] as const) {
    const queue = mergeQueueRule(configured, repository, stableBranch, authorization, visibility);
    assert.equal(queue?.parameters.max_entries_to_build, 1);
    assert.equal(queue?.parameters.max_entries_to_merge, 1);
  }
  assert.equal(mergeQueueRule(policy, repository, stableBranch, authorization, "public", false), undefined);
  const override = structuredClone(configured);
  override.merge_queue.repository_overrides[repository] = { max_entries_to_build: 2 };
  assert.equal(mergeQueueRule(override, repository, stableBranch, authorization, "public")?.parameters.max_entries_to_build, 2);
  assert.throws(() => mergeQueueRule(override, repository, stableBranch, authorization, "private"));
  override.merge_queue.repository_overrides[repository] = { max_entries_to_build: 0 };
  assert.throws(() => mergeQueueRule(override, repository, stableBranch, authorization, "public"));
});

test("synchronization only selects existing active queues on the matching branch", async () => {
  const repository = "fongap-labs/example";
  const managed = managedRepositoryRulesets(policy, repository, control, { [repository]: ["pr", "merge-queue"] });
  const stable = managed.find((rule) => rule.branch_role === "stable")!;
  const request = async (_method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string): Promise<unknown> => {
    if (path === `repos/${repository}`) return { full_name: repository, private: false, visibility: "public" };
    if (path.includes("/rulesets?")) return [{ id: 1, name: stable.name }];
    if (path.includes("/rulesets/1?")) return {
      enforcement: "active", conditions: { ref_name: { include: [`refs/heads/${stableBranch}`] } },
      rules: [{ type: "merge_queue" }],
    };
    throw new Error(`Unexpected path ${path}`);
  };
  const queue = await readQueueConfiguration(repository, "test", managed, request);
  assert.equal(queue.visibility, "public");
  assert.deepEqual([...queue.branches], [stableBranch]);
  const rules = managedRepositoryRulesets(policy, repository, control, { [repository]: ["pr", "merge-queue"] }, undefined, queue.visibility, queue.branches);
  assert.ok(rules.find((rule) => rule.branch_role === "stable")?.rules.some((rule) => (rule as { type: string }).type === "merge_queue"));
  assert.equal(rules.find((rule) => rule.branch_role === "beta")?.rules.some((rule) => (rule as { type: string }).type === "merge_queue"), false);
});

function strictRequiredChecks(rule: { rules?: unknown } | undefined): unknown {
  const rules = Array.isArray(rule?.rules) ? rule.rules : [];
  return rules.find(
    (item: { type?: string }) => item.type === "required_status_checks"
  )?.parameters?.strict_required_status_checks_policy;
}

test("stable merge queue follows the explicit capability for each branch role", () => {
  const pilot = {
    ...grants,
    "fongap-labs/example": ["pr", "merge-queue"],
    "fongap-labs/plain-example": ["pr"],
  };
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", stableBranch, pilot)?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", betaBranch, pilot)?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, "fongap-labs/plain-example", stableBranch, pilot), undefined);
  assert.equal(mergeQueueRule(policy, "fongap-labs/plain-example", betaBranch, pilot), undefined);
  for (const branch of [stableBranch, betaBranch]) {
    assert.ok(mergeQueueRule(policy, "fongap-labs/plugins", branch, pilot), branch);
  }
  assert.equal(mergeQueueRule(policy, "fongap-labs/internal-vault", stableBranch, pilot), undefined);
  assert.equal(mergeQueueRule(policy, control, stableBranch, pilot), undefined);
  assert.equal(grants[control]?.includes("merge-queue"), false);
});

test("only the stable and beta rulesets of a queued repository carry the native queue", () => {
  const repository = "fongap-labs/ai-gateway";
  const queue = mergeQueueRule(policy, repository, stableBranch, grants);
  assert.ok(queue);
  assert.deepEqual(mergeQueueRule(policy, repository, betaBranch, grants), queue);
  const rules = managedRepositoryRulesets(policy, repository, control, grants);
  const stable = rules.find((rule) => rule.name === branchRulesetName("stable", policy));
  assert.equal(strictRequiredChecks(stable), false);
  const beta = rules.find((rule) => rule.name === branchRulesetName("beta", policy));
  const betaQueues = (beta?.rules ?? []).filter(
    (rule) => (rule as { type?: string }).type === "merge_queue"
  );
  assert.deepEqual(betaQueues, [queue]);
  assert.match(JSON.stringify(beta?.rules), /validate-merge-next/);
  const queued = new Set([branchRulesetName("stable", policy), branchRulesetName("beta", policy)]);
  for (const rule of rules.filter((item) => !queued.has(item.name))) {
    assert.equal(JSON.stringify(rule.rules).includes("merge_queue"), false, rule.name);
  }
  const unqueued = managedRepositoryRulesets(
    policy,
    "fongap-labs/internal-vault",
    control,
    grants
  );
  const plain = unqueued.find((rule) => rule.name === branchRulesetName("stable", policy));
  assert.equal(strictRequiredChecks(plain), true);
  for (const rule of unqueued) {
    assert.equal(JSON.stringify(rule.rules).includes("merge_queue"), false, rule.name);
  }
  const controller = managedRepositoryRulesets(policy, control, control, {
    ...grants,
    [control]: [...(grants[control] ?? []), "merge-queue"],
  });
  for (const rule of controller) {
    assert.equal(JSON.stringify(rule.rules).includes("merge_queue"), false, rule.name);
  }
});

test("stable and beta queue credential steps are limited to their branch roles", () => {
  const workflow = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  const job = workflow.slice(
    workflow.indexOf("\n  auto-merge:\n"),
    workflow.indexOf("\n  # Control domain.")
  );
  assert.match(job, /timeout-minutes: 40/);
  assert.match(job, /AW_STATUS_API_TOKEN: \$\{\{ steps\.queue_status_app\.outputs\.token \}\}/);
  assert.match(job, /AW_DISPATCH_API_TOKEN: \$\{\{ steps\.wake_app\.outputs\.token \}\}/);
  for (const id of ["queue_status_app", "wake_app"]) {
    const step = job.slice(job.lastIndexOf("- name:", job.indexOf(`id: ${id}`)));
    assert.match(
      step.split("\n").slice(0, 3).join("\n"),
      /if: needs\.govern\.outputs\.target_role == 'stable' \|\| needs\.govern\.outputs\.target_role == 'beta'/,
      id
    );
  }
});
