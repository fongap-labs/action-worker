import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { managedRepositoryRulesets } from "../scripts/apply-repository-settings.ts";
import {
  branchNameForRole,
  branchRulesetName,
  mergeQueueRule,
} from "../scripts/branch-publication-policy.ts";
import { protectedMergeRuleset } from "../scripts/dev-merge-execution.ts";

const policy: unknown = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
const grants = (
  JSON.parse(readFileSync("policies/repository-access.json", "utf8")) as {
    grants: Record<string, string[]>;
  }
).grants;
const control = "fongap-labs/action-worker";
const stableBranch = branchNameForRole("stable", policy);
const developmentBranch = branchNameForRole("development", policy);
const betaBranch = branchNameForRole("beta", policy);

test("stable merge queue follows the explicit capability for each branch role", () => {
  const pilot = {
    ...grants,
    "fongap-labs/example": ["pr", "merge-queue"],
    "fongap-labs/dev-example": ["pr", "dev", "merge-queue"],
    "fongap-labs/dev-only": ["pr", "dev", "dev-merge-queue"],
  };
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", stableBranch, pilot)?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", developmentBranch, pilot), undefined);
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", betaBranch, pilot)?.type, "merge_queue");
  for (const branch of [stableBranch, developmentBranch, betaBranch]) {
    assert.ok(mergeQueueRule(policy, "fongap-labs/dev-example", branch, pilot));
  }
  assert.equal(mergeQueueRule(policy, "fongap-labs/dev-only", stableBranch, pilot), undefined);
  assert.equal(mergeQueueRule(policy, "fongap-labs/dev-only", betaBranch, pilot), undefined);
  assert.ok(mergeQueueRule(policy, "fongap-labs/dev-only", developmentBranch, pilot));
  for (const branch of [stableBranch, betaBranch]) {
    assert.ok(mergeQueueRule(policy, "fongap-labs/plugins", branch, pilot), branch);
  }
  assert.equal(
    mergeQueueRule(policy, "fongap-labs/plugins", developmentBranch, pilot),
    undefined
  );
  assert.equal(mergeQueueRule(policy, "fongap-labs/internal-vault", stableBranch, pilot), undefined);
  assert.equal(mergeQueueRule(policy, control, stableBranch, pilot), undefined);
  assert.equal(grants[control]?.includes("merge-queue"), false);
});

test("only the stable and beta rulesets of a queued repository carry the native queue", () => {
  const repository = "fongap-labs/ai-gateway";
  const queue = mergeQueueRule(policy, repository, stableBranch, grants);
  assert.ok(queue);
  assert.deepEqual(mergeQueueRule(policy, repository, betaBranch, grants), queue);
  const rules = managedRepositoryRulesets(policy, repository, control, true, grants);
  const stable = rules.find((rule) => rule.name === branchRulesetName("stable", policy));
  assert.equal(protectedMergeRuleset(stable, stableBranch, false, queue), true);
  assert.equal(protectedMergeRuleset(stable, stableBranch), false);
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
    true,
    grants
  );
  const plain = unqueued.find((rule) => rule.name === branchRulesetName("stable", policy));
  assert.equal(protectedMergeRuleset(plain, stableBranch), true);
  for (const rule of unqueued) {
    assert.equal(JSON.stringify(rule.rules).includes("merge_queue"), false, rule.name);
  }
  const controller = managedRepositoryRulesets(policy, control, control, true, {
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
    workflow.indexOf("\n  dev-merge:\n")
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
