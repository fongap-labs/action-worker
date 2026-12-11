import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { managedRepositoryRulesets } from "../scripts/apply-repository-settings.ts";
import { mergeQueueRule } from "../scripts/branch-publication-policy.ts";
import { protectedMergeRuleset } from "../scripts/dev-merge-execution.ts";

const policy: unknown = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
const grants = (
  JSON.parse(readFileSync("policies/repository-access.json", "utf8")) as {
    grants: Record<string, string[]>;
  }
).grants;
const control = "fongap-labs/action-worker";

test("main merge queue follows the explicit capability for every main writer", () => {
  const pilot = {
    ...grants,
    "fongap-labs/example": ["pr", "merge-queue"],
    "fongap-labs/dev-example": ["pr", "dev", "merge-queue"],
    "fongap-labs/dev-only": ["pr", "dev", "dev-merge-queue"],
  };
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", "main", pilot)?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", "dev", pilot), undefined);
  assert.equal(mergeQueueRule(policy, "fongap-labs/example", "next", pilot)?.type, "merge_queue");
  assert.ok(mergeQueueRule(policy, "fongap-labs/dev-example", "main", pilot));
  assert.ok(mergeQueueRule(policy, "fongap-labs/dev-example", "dev", pilot));
  assert.ok(mergeQueueRule(policy, "fongap-labs/dev-example", "next", pilot));
  assert.equal(mergeQueueRule(policy, "fongap-labs/dev-only", "main", pilot), undefined);
  assert.equal(mergeQueueRule(policy, "fongap-labs/dev-only", "next", pilot), undefined);
  assert.ok(mergeQueueRule(policy, "fongap-labs/dev-only", "dev", pilot));
  for (const branch of ["main", "dev", "next"] as const) {
    assert.ok(mergeQueueRule(policy, "fongap-labs/plugins", branch, pilot), branch);
  }
  assert.equal(mergeQueueRule(policy, "fongap-labs/internal-vault", "main", pilot), undefined);
  assert.equal(mergeQueueRule(policy, control, "main", pilot), undefined);
  assert.equal(grants[control]?.includes("merge-queue"), false);
});

test("only the main and next rulesets of a queued repository carry the native queue", () => {
  const repository = "fongap-labs/ai-gateway";
  const queue = mergeQueueRule(policy, repository, "main", grants);
  assert.ok(queue);
  assert.deepEqual(mergeQueueRule(policy, repository, "next", grants), queue);
  const rules = managedRepositoryRulesets(policy, repository, control, true, grants);
  const main = rules.find((rule) => rule.name === "Protect Main Branch");
  assert.equal(protectedMergeRuleset(main, "main", false, queue), true);
  assert.equal(protectedMergeRuleset(main, "main"), false);
  const next = rules.find((rule) => rule.name === "Protect Next Branch");
  const nextQueues = (next?.rules ?? []).filter(
    (rule) => (rule as { type?: string }).type === "merge_queue"
  );
  assert.deepEqual(nextQueues, [queue]);
  assert.match(JSON.stringify(next?.rules), /validate-merge-next/);
  const queued = new Set(["Protect Main Branch", "Protect Next Branch"]);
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
  const plain = unqueued.find((rule) => rule.name === "Protect Main Branch");
  assert.equal(protectedMergeRuleset(plain, "main"), true);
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

test("queued main and next merges publish the gate only through the verified executor", () => {
  const source = readFileSync("scripts/auto-merge-pr.ts", "utf8");
  assert.match(source, /isPullMergeQueueEnabled\(/);
  assert.match(source, /executeVerifiedQueue\(/);
  assert.match(source, /signedStatusDescription\(status\)/);
  assert.match(source, /await usesMergeQueue\(pull, repository, readToken, targetBranch\)/);
  assert.doesNotMatch(source, /targetBranch === "main" && \(await usesMergeQueue/);
  const executor = readFileSync("scripts/merge-queue-execution.ts", "utf8");
  assert.match(executor, /branch !== "next"/);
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
      /if: needs\.govern\.outputs\.target_branch == 'main' \|\| needs\.govern\.outputs\.target_branch == 'next'/,
      id
    );
  }
});

test("authorized transfers enter the target queue and keep the released tip gate", () => {
  const source = readFileSync("scripts/branch-transfer-execution.ts", "utf8");
  assert.match(source, /targetQueue\n\s+\? await executeVerifiedQueue\(/);
  assert.match(source, /!targetQueue &&/);
  assert.match(source, /sha !== scope\.mergeSha && sha !== writeSha/);
  assert.doesNotMatch(source, /scope\.targetBranch === "dev"\n\s+\? await executeVerifiedQueue/);
  const workflow = readFileSync(".github/workflows/authorize-branch-transfer.yml", "utf8");
  const job = workflow.slice(workflow.indexOf("\n  transfer-execute:\n"));
  assert.match(job, /AW_DISPATCH_API_TOKEN: \$\{\{ steps\.wake_app\.outputs\.token \}\}/);
  assert.match(job, /timeout-minutes: 40/);
});
