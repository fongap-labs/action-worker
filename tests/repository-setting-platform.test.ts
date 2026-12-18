import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  applyRulesets,
  isUnsupportedPrivateRuleset,
  managedRepositoryRulesets,
  rulesetPayloads,
  settingMatchesPlatform,
  settingsPayload,
} from "../scripts/apply-repository-settings.ts";
import { CliError } from "../scripts/runtime-command.ts";
import {
  governedBranch,
  repositoryBranches,
  supportsChannel,
} from "../scripts/branch-publication-policy.ts";

const policyRepository = "fongap-labs/ai-gateway";
const betaBranch = repositoryBranches(policyRepository).find((record) =>
  supportsChannel(policyRepository, record.branch, "beta")
)!.branch;

test("private GitHub Free repository may not support the native auto-merge toggle", () => {
  assert.equal(settingMatchesPlatform("allow_auto_merge", true, false, true), true);
  assert.equal(settingMatchesPlatform("allow_auto_merge", true, true, true), true);
});

test("public or unrelated mismatches remain hard errors", () => {
  assert.equal(settingMatchesPlatform("allow_auto_merge", true, false, false), false);
  assert.equal(settingMatchesPlatform("allow_auto_merge", false, true, true), false);
  assert.equal(settingMatchesPlatform("allow_squash_merge", true, false, true), false);
  assert.equal(settingMatchesPlatform("delete_branch_on_merge", true, false, true), false);
  assert.equal(
    settingMatchesPlatform("required_status_checks", "validate-merge", "none", true),
    false
  );
});

test("managed settings keep the configured branch merge behavior", () => {
  const policy = { schema_version: 1, delete_branch_on_merge: true, allow_squash_merge: true };
  assert.deepEqual(settingsPayload(policy), {
    delete_branch_on_merge: true,
    allow_squash_merge: true,
  });
});

test("private ruleset exclusion requires a real plan restriction, never visibility alone", () => {
  const restriction = new CliError(
    "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)"
  );
  assert.equal(isUnsupportedPrivateRuleset(restriction, true), true);
  assert.equal(isUnsupportedPrivateRuleset(restriction, false), false);
  for (const error of [
    new CliError("gh: Resource not accessible by integration (HTTP 403)"),
    new CliError("gh: API rate limit exceeded (HTTP 403)"),
    new CliError("gh: Not Found (HTTP 404)"),
    new CliError(
      "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 500)"
    ),
  ]) {
    assert.equal(isUnsupportedPrivateRuleset(error, true), false);
  }
});

test("ruleset writes are verified by an independent read before reporting success", async () => {
  const repository = "fongap-labs/example";
  const desired = {
    name: "Protect Beta Branch",
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: [`refs/heads/${betaBranch}`], exclude: [] } },
    rules: [{ type: "creation" }],
  };
  for (const isExisting of [true, false]) {
    for (const isDrifted of [true, false]) {
      const methods: string[] = [];
      let hasWritten = false;
      const request = async (method: string, endpoint: string): Promise<unknown> => {
        methods.push(method);
        if (endpoint.includes("per_page=100")) {
          return isExisting ? [{ id: 42, name: desired.name }] : [];
        }
        if (method === "GET") {
          return hasWritten && !isDrifted ? desired : { ...desired, enforcement: "disabled" };
        }
        hasWritten = true;
        return { id: 42 };
      };
      const pending = applyRulesets(repository, "test-token", false, [desired], request);
      if (isDrifted) {
        await assert.rejects(pending, /read-back does not match/);
      } else {
        assert.equal((await pending).protectionApplied, true);
      }
      assert.deepEqual(methods, isExisting ? ["GET", "GET", "PUT", "GET"] : ["GET", "POST", "GET"]);
    }
  }
});

test("ambiguous managed rulesets never permit reconciliation", async () => {
  await assert.rejects(
    applyRulesets("fongap-labs/example", "test-token", false, [], async () => [
      { id: 42, name: "Protect Stable Branch" },
      { id: 43, name: "Protect Stable Branch" },
    ]),
    /duplicate names/
  );
});

test("GitHub rule order alone does not trigger repeated writes or read-back failures", async () => {
  const policy: unknown = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
  const desired = rulesetPayloads(policy, policyRepository).find((rule) => rule.name === "Protect Stable Branch")!;
  const reordered = { ...desired, rules: desired.rules.toReversed() };
  for (const isExisting of [true, false]) {
    const methods: string[] = [];
    const result = await applyRulesets(
      "fongap-labs/example",
      "test-token",
      false,
      [desired],
      async (method, endpoint) => {
        methods.push(method);
        if (endpoint.includes("per_page=100")) {
          return isExisting ? [{ id: 42, name: desired.name }] : [];
        }
        if (method === "POST") return { id: 42 };
        assert.equal(method, "GET");
        return reordered;
      }
    );
    assert.equal(result.protectionApplied, true);
    assert.deepEqual(methods, isExisting ? ["GET", "GET"] : ["GET", "POST", "GET"]);
  }
  const drifted = {
    ...reordered,
    rules: reordered.rules.map((rule) =>
      typeof rule === "object" &&
      rule !== null &&
      "type" in rule &&
      rule.type === "required_status_checks"
        ? { ...rule, parameters: { required_status_checks: [] } }
        : rule
    ),
  };
  for (const actual of [
    drifted,
    { ...reordered, rules: [...reordered.rules, reordered.rules[0]] },
    {
      ...reordered,
      bypass_actors: [{ actor_id: 5609149, actor_type: "Integration", bypass_mode: "always" }],
    },
    {
      ...reordered,
      conditions: { ref_name: { include: [`refs/heads/${betaBranch}`], exclude: [] } },
    },
    { ...reordered, enforcement: "disabled" },
  ]) {
    await assert.rejects(
      applyRulesets(
        "fongap-labs/example",
        "test-token",
        false,
        [desired],
        async (method, endpoint) => {
          if (endpoint.includes("per_page=100")) return [{ id: 42, name: desired.name }];
          return method === "GET" ? actual : {};
        }
      ),
      /read-back does not match/
    );
  }
});

test("superseded legacy branch rulesets are removed only from the configured obsolete list", async () => {
  const repository = policyRepository;
  const desired = {
    name: "Protect Stable Branch",
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
    rules: [{ type: "deletion" }],
  };
  const legacy = { ...desired, name: "Protect Main Branch" };
  const state = new Map<number, Record<string, unknown>>([
    [1, { ...desired, id: 1 }],
    [2, { ...legacy, id: 2 }],
    [3, { ...desired, id: 3, name: "Unrelated Ruleset" }],
  ]);
  const deleted: number[] = [];
  const request = async (method: string, endpoint: string): Promise<unknown> => {
    if (endpoint.includes("per_page=100")) {
      return [...state.entries()].map(([id, rule]) => ({ id, name: rule.name }));
    }
    const id = Number(/rulesets\/(\d+)/.exec(endpoint)?.[1]);
    if (method === "DELETE") {
      deleted.push(id);
      state.delete(id);
      return undefined;
    }
    assert.equal(method, "GET");
    return state.get(id);
  };
  const result = await applyRulesets(
    repository,
    "token",
    false,
    [desired],
    request,
    [{ name: "Protect Main Branch", ref: "refs/heads/main" }]
  );
  assert.equal(result.protectionApplied, true);
  assert.deepEqual(deleted, [2]);
  assert.equal(state.has(3), true);

  const unexpected = new Map<number, Record<string, unknown>>([
    [2, {
      ...legacy,
      id: 2,
      conditions: { ref_name: { include: ["refs/heads/protected-other"], exclude: [] } },
    }],
  ]);
  await assert.rejects(
    applyRulesets(
      repository,
      "token",
      false,
      [],
      async (_method, endpoint) =>
        endpoint.includes("per_page=100")
          ? [...unexpected.entries()].map(([id, rule]) => ({ id, name: rule.name }))
          : unexpected.get(Number(/rulesets\/(\d+)/.exec(endpoint)?.[1])),
      [{ name: "Protect Main Branch", ref: "refs/heads/main" }]
    ),
    /unexpected configuration/
  );
});

test("retired rulesets are removed only when their declared branch is absent", async () => {
  const repository = "fongap-labs/example";
  const retired = {
    id: 2, name: "Retired", target: "branch", enforcement: "active", bypass_actors: [],
    conditions: { ref_name: { include: ["refs/heads/retired"], exclude: [] } },
    rules: [{ type: "update" }],
  };
  const entry = [{ name: "Retired", ref: "refs/heads/retired" }];
  for (const outcome of ["exists", "forbidden", "missing", "prefix", "invalid"] as const) {
    let removed = false;
    const request = async (method: string, endpoint: string): Promise<unknown> => {
      if (endpoint.includes("/git/matching-refs/heads/retired")) {
        if (outcome === "exists") return [{ ref: "refs/heads/retired" }];
        if (outcome === "missing") return [];
        if (outcome === "prefix") return [{ ref: "refs/heads/retired-other" }];
        if (outcome === "invalid") return [{}];
        throw new CliError("GitHub request failed (HTTP 403)");
      }
      if (endpoint.includes("per_page=100")) return removed ? [] : [{ id: 2, name: "Retired" }];
      if (method === "DELETE") { removed = true; return {}; }
      return retired;
    };
    const operation = applyRulesets(repository, "token", false, [], request, entry);
    if (outcome === "missing" || outcome === "prefix") {
      await operation;
      assert.equal(removed, true);
    } else {
      await assert.rejects(operation);
      assert.equal(removed, false);
    }
  }
});

test("reserved branch reconciliation never closes or removes the open next ruleset", async () => {
  const policy = JSON.parse(readFileSync("policies/rulesets.json", "utf8")) as Record<
    string,
    unknown
  >;
  const repo = "fongap-labs/action-worker";
  const repositoryPolicy = { "fongap-labs/action-worker": ["pr"] };
  policy.reserved_branch_rulesets = [
    { name: "Protect Reserved Branches", ref: "refs/heads/archive" },
  ];
  const desired = managedRepositoryRulesets(policy, repo, repo, true, repositoryPolicy);
  const nextBranch = repositoryBranches(repo).find((record) =>
    supportsChannel(repo, record.branch, "beta")
  )!.branch;
  const next = desired.find((rule) => rule.name === governedBranch(repo, nextBranch)!.rulesetName);
  assert.ok(next);
  const state = new Map<number, unknown>(
    desired.map((rule, index) => [index + 1, { ...rule, id: index + 1 }])
  );
  const methods: string[] = [];
  const result = await applyRulesets(repo, "token", false, desired, async (method, endpoint) => {
    methods.push(method);
    if (endpoint.includes("per_page=100")) {
      return [...state.entries()].map(([id, rule]) => ({
        id,
        name: (rule as { name: string }).name,
      }));
    }
    const id = Number(endpoint.split("/").at(-1)?.split("?")[0]);
    if (method === "DELETE") {
      throw new Error("active branch rulesets must not be deleted");
    }
    assert.equal(method, "GET");
    return state.get(id);
  });
  assert.equal(result.protectionApplied, true);
  assert.equal(methods.includes("DELETE"), false);
  const storedNext = [...state.entries()].find(
    ([, rule]) => (rule as { name: string }).name === next.name
  );
  assert.ok(storedNext);
  assert.deepEqual(storedNext[1], { ...next, id: storedNext[0] });

  assert.throws(
    () =>
      managedRepositoryRulesets(
        {
          ...policy,
          reserved_branch_rulesets: [{ name: "Reserve Next", ref: `refs/heads/${nextBranch}` }],
        },
        repo,
        repo,
        true,
        repositoryPolicy
      ),
    /Invalid or duplicate branch/
  );
});
