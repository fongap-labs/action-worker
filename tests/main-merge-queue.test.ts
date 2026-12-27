import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { managedRepositoryRulesets, readQueueConfiguration } from "../scripts/apply-repository-settings.ts";
import {
  defaultBranch,
  governedBranch,
  mergeQueueRule,
  repositoryBranches,
  supportsChannel,
} from "../scripts/branch-publication-policy.ts";

const policy: unknown = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
const grants = (
  JSON.parse(readFileSync("policies/repository-access.json", "utf8")) as {
    grants: Record<string, string[]>;
  }
).grants;
const control = "fongap-labs/action-worker";

function channelBranch(repository: string, channel: "stable" | "beta"): string {
  const record = repositoryBranches(repository).find((item) =>
    supportsChannel(repository, item.branch, channel)
  );
  assert.ok(record, `${repository} declares a ${channel} branch`);
  return record.branch;
}

const queueRepository = "fongap-labs/ai-gateway";
const stableBranch = defaultBranch(queueRepository);
const betaBranch = channelBranch(queueRepository, "beta");

test("queue parameters follow visibility, explicit overrides and platform support", () => {
  const repository = queueRepository;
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
  const repository = queueRepository;
  const managed = managedRepositoryRulesets(policy, repository, control, { [repository]: ["pr", "merge-queue"] });
  const stable = managed.find((rule) => rule.branch === stableBranch)!;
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
  assert.equal(queue.archived, false);
  assert.deepEqual([...queue.branches], [stableBranch]);
  const rules = managedRepositoryRulesets(policy, repository, control, { [repository]: ["pr", "merge-queue"] }, undefined, queue.visibility, queue.branches);
  assert.ok(rules.find((rule) => rule.branch === stableBranch)?.rules.some((rule) => (rule as { type: string }).type === "merge_queue"));
  assert.equal(rules.find((rule) => rule.branch === betaBranch)?.rules.some((rule) => (rule as { type: string }).type === "merge_queue"), false);
});

test("archived repositories are reported without reading repository rulesets", async () => {
  const repository = queueRepository;
  const managed = managedRepositoryRulesets(policy, repository, control, { [repository]: ["pr"] });
  const requested: string[] = [];
  const request = async (
    _method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string
  ): Promise<unknown> => {
    requested.push(path);
    if (path === `repos/${repository}`) {
      return { full_name: repository, private: true, visibility: "private", archived: true };
    }
    throw new Error(`Unexpected path ${path}`);
  };
  const queue = await readQueueConfiguration(repository, "test", managed, request);
  assert.equal(queue.visibility, "private");
  assert.equal(queue.archived, true);
  assert.deepEqual([...queue.branches], []);
  assert.deepEqual(requested, [`repos/${repository}`]);
});

function strictRequiredChecks(rule: { rules?: unknown } | undefined): unknown {
  const rules = Array.isArray(rule?.rules) ? rule.rules : [];
  return rules.find(
    (item: { type?: string }) => item.type === "required_status_checks"
  )?.parameters?.strict_required_status_checks_policy;
}

test("merge queue follows the explicit capability for each governed branch", () => {
  const pilot = {
    ...grants,
    [queueRepository]: ["pr", "merge-queue"],
    "fongap-labs/internal-vault": ["pr"],
  };
  assert.equal(mergeQueueRule(policy, queueRepository, stableBranch, pilot)?.type, "merge_queue");
  assert.equal(mergeQueueRule(policy, queueRepository, betaBranch, pilot)?.type, "merge_queue");
  const plainRepository = "fongap-labs/internal-vault";
  assert.equal(mergeQueueRule(policy, plainRepository, defaultBranch(plainRepository), pilot), undefined);
  assert.equal(mergeQueueRule(policy, plainRepository, channelBranch(plainRepository, "beta"), pilot), undefined);
  for (const branch of [stableBranch, betaBranch]) {
    assert.equal(mergeQueueRule(policy, "fongap-labs/plugins", branch, pilot), undefined);
  }
  assert.equal(mergeQueueRule(policy, plainRepository, stableBranch, pilot), undefined);
  assert.equal(mergeQueueRule(policy, control, stableBranch, pilot), undefined);
  assert.equal(grants[control]?.includes("merge-queue"), false);
});

test("only the queued governed branches of a repository carry the native queue", () => {
  const repository = queueRepository;
  const queue = mergeQueueRule(policy, repository, stableBranch, grants);
  assert.ok(queue);
  assert.deepEqual(mergeQueueRule(policy, repository, betaBranch, grants), queue);
  const rules = managedRepositoryRulesets(policy, repository, control, grants);
  const stableName = governedBranch(repository, stableBranch)!.rulesetName;
  const betaName = governedBranch(repository, betaBranch)!.rulesetName;
  const stable = rules.find((rule) => rule.name === stableName);
  assert.equal(strictRequiredChecks(stable), false);
  const beta = rules.find((rule) => rule.name === betaName);
  const betaQueues = (beta?.rules ?? []).filter(
    (rule) => (rule as { type?: string }).type === "merge_queue"
  );
  assert.deepEqual(betaQueues, [queue]);
  assert.match(JSON.stringify(beta?.rules), /validate-merge-next/);
  const queued = new Set([stableName, betaName]);
  for (const rule of rules.filter((item) => !queued.has(item.name))) {
    assert.equal(JSON.stringify(rule.rules).includes("merge_queue"), false, rule.name);
  }
  const unqueuedRepository = "fongap-labs/internal-vault";
  const unqueued = managedRepositoryRulesets(
    policy,
    unqueuedRepository,
    control,
    grants
  );
  const plain = unqueued.find(
    (rule) => rule.name === governedBranch(unqueuedRepository, defaultBranch(unqueuedRepository))!.rulesetName
  );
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

test("queue credential steps follow the governed target branch without a role gate", () => {
  const workflow = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  const job = workflow.slice(
    workflow.indexOf("\n  auto-merge:\n"),
    workflow.indexOf("\n  # Control domain.")
  );
  assert.match(job, /timeout-minutes: 10/);
  assert.match(job, /AW_STATUS_API_TOKEN: \$\{\{ steps\.queue_status_app\.outputs\.token \}\}/);
  assert.match(job, /AW_DISPATCH_API_TOKEN: \$\{\{ steps\.wake_app\.outputs\.token \}\}/);
  assert.match(job, /AW_PR_TARGET_BRANCH: \$\{\{ needs\.govern\.outputs\.target_branch \}\}/);
  // Branch records replaced the stable/beta role gate; any governed target is accepted.
  assert.doesNotMatch(job, /target_role/);
  for (const id of ["queue_status_app", "wake_app"]) {
    const step = job.slice(job.lastIndexOf("- name:", job.indexOf(`id: ${id}`)));
    assert.match(step, new RegExp(`id: ${id}`));
    assert.doesNotMatch(step.split("\n").slice(0, 4).join("\n"), /^\s+if:/m, id);
  }
});
