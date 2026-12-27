import assert from "node:assert/strict";
import { test } from "node:test";
import { rulesetPayloads, rulesetsForRepository } from "../scripts/apply-repository-settings.ts";
import { defaultBranch, readBranchPolicy, repositoryBranches } from "../scripts/branch-publication-policy.ts";
import {
  type ControlBranchEvent,
  verifyControlBranchIdentity,
} from "../scripts/control-branch-identity.ts";
import {
  observeConfigurationAuditController,
  verifyConfigurationAuditController,
} from "../scripts/config-storage-audit.ts";
import { isJsonRecord } from "../scripts/github-api.ts";

const repository = "fongap-labs/action-worker";
const repositoryPath = `repos/${repository}`;
const id = 101;
const sha = "a".repeat(40);
const tree = "b".repeat(40);
const policy = readBranchPolicy();
const currentDefault = defaultBranch(repository, policy);
const alternate = repositoryBranches(repository, policy).find((item) => !item.isDefault)!.branch;

type PolicyFixture = { repositories: Record<string, { default_branch: string }> };
function switchDefault(): unknown {
  const changed = structuredClone(policy) as PolicyFixture;
  changed.repositories[repository]!.default_branch = alternate;
  return changed;
}

function eventFor(branch: string, eventName = "push"): ControlBranchEvent {
  return {
    eventName, repository, ref: `refs/heads/${branch}`, refType: "branch",
    defaultBranch: branch, refProtected: true,
  };
}

function fixture(declaredPolicy = policy) {
  const branch = defaultBranch(repository, declaredPolicy);
  const expected = rulesetsForRepository(
    rulesetPayloads(declaredPolicy, repository), repository, repository
  ).find((item) => item.branch === branch)!;
  const { branch: _branch, ...ruleset } = expected;
  const metadata = { full_name: repository, default_branch: branch, archived: false, disabled: false };
  const branchValue = {
    name: branch, protected: true,
    // GitHub's classic branch protection can be off when a ruleset protects it.
    protection: { enabled: false },
    commit: { sha, commit: { tree: { sha: tree } } },
  };
  const detail = {
    id, source_type: "Repository", source: repository, ...ruleset,
  };
  const paths = {
    repo: repositoryPath,
    branch: `${repositoryPath}/branches/${branch}`,
    list: `${repositoryPath}/rulesets?includes_parents=false&per_page=100`,
    detail: `${repositoryPath}/rulesets/${id}?includes_parents=false`,
  };
  const values = new Map<string, unknown>([
    [paths.repo, metadata], [paths.branch, branchValue],
    [paths.list, [{ id, name: ruleset.name }]], [paths.detail, detail],
  ]);
  const requests: string[] = [];
  const reader = {
    get: async (path: string) => {
      requests.push(path);
      assert.ok(values.has(path), `unexpected lookup: ${path}`);
      return values.get(path);
    },
  };
  function verify(event = eventFor(branch)) {
    return verifyControlBranchIdentity(reader, repository, event, declaredPolicy);
  }
  return { branch, paths, values, metadata, branchValue, detail, requests, reader, verify };
}

test("protected default-branch control events use only exact repository and ruleset GETs", async () => {
  for (const eventName of ["push", "schedule", "workflow_dispatch", "repository_dispatch", "workflow_run"]) {
    const f = fixture();
    assert.deepEqual(await f.verify(eventFor(f.branch, eventName)), {
      repository, branch: f.branch, ref: `refs/heads/${f.branch}`, sha, tree, rulesetId: id,
    });
    assert.deepEqual(f.requests, [f.paths.repo, f.paths.branch, f.paths.list, f.paths.detail, f.paths.repo]);
  }
});

test("default branch switch uses the updated policy and live reference, never a fixed branch name", async () => {
  const f = fixture(switchDefault());
  assert.notEqual(f.branch, currentDefault);
  assert.equal((await f.verify()).branch, alternate);
  f.requests.length = 0;
  await assert.rejects(f.verify(eventFor(currentDefault)), /unverified/);
  assert.deepEqual(f.requests, []);
});

test("event identity, unsupported event, tag, protection and case mismatches fail without API reads", async () => {
  const base = eventFor(currentDefault);
  for (const event of [
    { ...base, repository: "fongap-labs/other" },
    { ...base, repository: repository.toUpperCase() },
    { ...base, ref: `refs/heads/${currentDefault.toUpperCase()}` },
    { ...base, ref: `refs/heads/${alternate}` },
    { ...base, ref: `refs/tags/${currentDefault}`, refType: "tag" },
    { ...base, refType: "tag" },
    { ...base, ref: currentDefault },
    { ...base, refProtected: false },
    { ...base, defaultBranch: alternate },
    { ...base, defaultBranch: "" },
    { ...base, eventName: "pull_request_target" },
    { ...base, eventName: "pull_request" },
    { ...base, eventName: "pull_request_review" },
    { ...base, eventName: "merge_group" },
  ]) {
    const f = fixture();
    await assert.rejects(f.verify(event), /unverified/);
    assert.deepEqual(f.requests, []);
  }
});

test("live default, repository identity, archive and switch races fail closed", async () => {
  for (const metadata of [
    { full_name: repository, default_branch: alternate },
    { full_name: repository, default_branch: "undeclared" },
    { full_name: repository, default_branch: currentDefault.toUpperCase() },
    { full_name: "fongap-labs/other", default_branch: currentDefault },
    { full_name: repository, default_branch: currentDefault, archived: true },
    { full_name: repository, default_branch: currentDefault, disabled: true },
    {},
  ]) {
    const f = fixture();
    f.values.set(f.paths.repo, metadata);
    await assert.rejects(f.verify());
    assert.deepEqual(f.requests, [f.paths.repo]);
  }
  const f = fixture();
  const reader = {
    get: async (path: string) => {
      if (path === f.paths.repo && f.requests.includes(path)) {
        return { ...f.metadata, default_branch: alternate };
      }
      return await f.reader.get(path);
    },
  };
  await assert.rejects(verifyControlBranchIdentity(reader, repository, eventFor(f.branch), policy), /changed during verification/);
});

test("legacy branch protection alone, spoofed branch, malformed snapshot and omitted proof are insufficient", async () => {
  const f = fixture();
  for (const value of [
    { ...f.branchValue, protected: false, protection: { enabled: true } },
    { ...f.branchValue, protected: undefined },
    { ...f.branchValue, name: f.branch.toUpperCase() },
    { ...f.branchValue, commit: { sha: "bad", commit: { tree: { sha: tree } } } },
    { ...f.branchValue, commit: { sha, commit: { tree: { sha: "bad" } } } },
  ]) {
    f.values.set(f.paths.branch, value);
    f.requests.length = 0;
    await assert.rejects(f.verify());
    assert.deepEqual(f.requests, [f.paths.repo, f.paths.branch]);
  }
});

test("missing, ambiguous, truncated and malformed ruleset inventory fails closed", async () => {
  const f = fixture();
  const match = { id, name: f.detail.name };
  for (const value of [
    [], [match, { ...match, id: id + 1 }],
    [{ ...match, id: "101" }], [{ ...match, id: 0 }], [match, { id, name: "other" }],
    Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `rule-${i}` })), {},
  ]) {
    f.values.set(f.paths.list, value);
    f.requests.length = 0;
    await assert.rejects(f.verify(), /unverified/);
    assert.deepEqual(f.requests, [f.paths.repo, f.paths.branch, f.paths.list]);
  }
});

test("actual protected flag is insufficient without exact active no-bypass controller ruleset and gate", async () => {
  const f = fixture();
  const ruleTypes = (rule: unknown) => isJsonRecord(rule) ? rule.type : undefined;
  const invalidRules = f.detail.rules.map((rule) => {
    if (!isJsonRecord(rule) || rule.type !== "required_status_checks" || !isJsonRecord(rule.parameters)) return rule;
    return { ...rule, parameters: { ...rule.parameters, required_status_checks: [{ context: "other", integration_id: 1 }] } };
  });
  for (const detail of [
    { ...f.detail, enforcement: "disabled" },
    { ...f.detail, target: "tag" },
    { ...f.detail, id: id + 1 },
    { ...f.detail, source_type: "Organization" },
    { ...f.detail, source: "fongap-labs/other" },
    { ...f.detail, source_type: undefined },
    { ...f.detail, bypass_actors: [{}] },
    { ...f.detail, bypass_actors: undefined },
    { ...f.detail, current_user_can_bypass: "always" },
    { ...f.detail, conditions: { ref_name: { include: ["refs/heads/**"], exclude: [] } } },
    { ...f.detail, conditions: { ref_name: { include: [`refs/heads/${f.branch}`], exclude: [`refs/heads/${f.branch}`] } } },
    { ...f.detail, rules: f.detail.rules.filter((rule) => ruleTypes(rule) !== "pull_request") },
    { ...f.detail, rules: invalidRules },
    { ...f.detail, rules: [...f.detail.rules, f.detail.rules[0]] },
    { ...f.detail, rules: undefined },
  ]) {
    f.values.set(f.paths.detail, detail);
    await assert.rejects(f.verify(), /live controller ruleset does not prove/);
  }
  // Ordering in a GitHub ruleset response does not alter its effective rules.
  f.values.set(f.paths.detail, { ...f.detail, rules: [...f.detail.rules].reverse() });
  await assert.doesNotReject(f.verify());
});

test("unreadable API evidence is never converted to success or a weaker fallback", async () => {
  for (const failAt of ["repo", "branch", "list", "detail"] as const) {
    const f = fixture();
    const reader = {
      get: async (path: string) => {
        if (path === f.paths[failAt]) throw new Error("permission denied");
        return await f.reader.get(path);
      },
    };
    await assert.rejects(verifyControlBranchIdentity(reader, repository, eventFor(f.branch), policy), /permission denied/);
  }
});


test("automatic configuration audit calls the real controller verifier with existing runner identity fields", async () => {
  const f = fixture();
  const env: NodeJS.ProcessEnv = {
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: `refs/heads/${f.branch}`,
    GITHUB_REF_TYPE: "branch",
    GITHUB_REF_PROTECTED: "true",
    AW_CONFIG_AUDIT_EVENT_DEFAULT_BRANCH: f.branch,
  };
  await assert.doesNotReject(verifyConfigurationAuditController(f.reader, env));
  assert.deepEqual(f.requests, [f.paths.repo, f.paths.branch, f.paths.list, f.paths.detail, f.paths.repo]);
  for (const invalid of [
    { ...env, GITHUB_EVENT_NAME: "workflow_dispatch" },
    { ...env, GITHUB_REF_PROTECTED: "TRUE" },
    { ...env, GITHUB_REF_PROTECTED: undefined },
    { ...env, AW_CONFIG_AUDIT_EVENT_DEFAULT_BRANCH: undefined },
    { ...env, GITHUB_REF: `refs/tags/${f.branch}`, GITHUB_REF_TYPE: "tag" },
  ]) {
    f.requests.length = 0;
    await assert.rejects(verifyConfigurationAuditController(f.reader, invalid));
    assert.deepEqual(f.requests, []);
  }
});


test("observe-only audit proof remains separate from existing audit and never converts missing bypass to VERIFIED", async () => {
  const f = fixture();
  const env: NodeJS.ProcessEnv = {
    GITHUB_EVENT_NAME: "push",
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: `refs/heads/${f.branch}`,
    GITHUB_REF_TYPE: "branch",
    GITHUB_REF_PROTECTED: "true",
    AW_CONFIG_AUDIT_EVENT_DEFAULT_BRANCH: f.branch,
  };
  assert.deepEqual(await observeConfigurationAuditController(f.reader, env), {
    mode: "observe-only-control-identity", proof_status: "VERIFIED", enforced: false, reason: null,
  });
  f.values.set(f.paths.detail, { ...f.detail, bypass_actors: undefined });
  await assert.rejects(verifyConfigurationAuditController(f.reader, env));
  assert.deepEqual(await observeConfigurationAuditController(f.reader, env), {
    mode: "observe-only-control-identity", proof_status: "UNVERIFIED", enforced: false, reason: "control_identity_unverified",
  });
  const reader = { get: async () => { throw new Error("private diagnostic must never enter report"); } };
  const denied = await observeConfigurationAuditController(reader, env);
  assert.equal(denied.proof_status, "UNVERIFIED");
  assert.equal(denied.enforced, false);
  assert.doesNotMatch(JSON.stringify(denied), /private diagnostic/);
});
