import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import {
  applyScopedTransition,
  classifyScopedTransition,
  rulesetFingerprint,
  scopedTransitions,
} from "../scripts/apply-repository-settings.ts";

const repository = "fongap-labs/delta";
const branch = "engine/dah";
const settingsPaths = [
  ".github/workflows/apply-repository-settings.yml",
  ".github/workflows/intake.yml",
  "policies/rulesets.json",
  "policies/gate-contract.json",
  "scripts/apply-repository-settings.ts",
  "tests/scoped-ruleset-transition.test.ts",
  "tests/resolve-dev-settings.test.ts",
  "tests/signing-bootstrap-isolation.test.ts",
  "tests/audit-dependency-inventory.test.ts",
  "tests/dsh-upstream-discovery.test.ts",
];

function fixture() {
  const after = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
  const afterGates = JSON.parse(readFileSync("policies/gate-contract.json", "utf8"));
  const before = structuredClone(after);
  delete before.repositories[repository].governed_branches[branch];
  const beforeGates = structuredClone(afterGates);
  delete beforeGates.branch_status_contexts[repository][branch];
  const plan = classifyScopedTransition(before, after, beforeGates, afterGates, settingsPaths)!;
  return { before, after, beforeGates, afterGates, plan };
}

test("exact authorized DAH enrollment produces one existing ruleset change and no other policy changes", () => {
  const { before, after, beforeGates, afterGates, plan } = fixture();
  assert.equal(plan.id, 29888312);
  assert.equal(plan.repository, repository);
  assert.equal(plan.branch, branch);
  assert.equal(plan.previousSnapshot, "df31fda891b2ee9f30ac3bea0e9f137d32ec7329e8b2db4df6f7ef8779eff66f");
  assert.equal(plan.expectedSnapshot, "e2ba8024a2498c816610aa6b1b6c42afb383633e2511ee374e0029b7aa7b8a73");
  assert.deepEqual(plan.desired.conditions, { ref_name: { exclude: [], include: ["refs/heads/engine/dah"] } });
  assert.deepEqual(plan.desired.bypass_actors, []);
  assert.equal(plan.desired.enforcement, "active");
  assert.deepEqual(plan.desired.rules.map((rule) => (rule as {type:string}).type),
    ["deletion", "non_fast_forward", "pull_request", "required_status_checks"]);
  assert.equal(scopedTransitions(before, beforeGates).length, 0);
  assert.equal(scopedTransitions(after, afterGates).length, 1);
  assert.equal(classifyScopedTransition(after, after, afterGates, afterGates, settingsPaths), undefined);
});

test("unrelated policy changes, multiple enrollments, and existing transition edits fail closed", () => {
  const { before, after, beforeGates, afterGates } = fixture();
  assert.throws(() => classifyScopedTransition(before, after, beforeGates, afterGates, [...settingsPaths, "policies/repository-access.json"]));
  const changed = structuredClone(after);
  changed.repositories["fongap-labs/ai-gateway"].release_key = "other";
  assert.throws(() => classifyScopedTransition(before, changed, beforeGates, afterGates, settingsPaths));
  const changedGates = structuredClone(afterGates);
  changedGates.branch_status_contexts["fongap-labs/ai-gateway"].main.ci_evidence = "changed";
  assert.throws(() => classifyScopedTransition(before, after, beforeGates, changedGates, settingsPaths));
  const duplicate = structuredClone(after);
  duplicate.repositories[repository].governed_branches["another/branch"] =
    structuredClone(duplicate.repositories[repository].governed_branches[branch]);
  assert.throws(() => classifyScopedTransition(before, duplicate, beforeGates, afterGates, settingsPaths));
  const edited = structuredClone(after);
  edited.repositories[repository].governed_branches[branch].ruleset.transition.id = 123;
  assert.throws(() => classifyScopedTransition(after, edited, afterGates, afterGates, settingsPaths));
  assert.throws(() => classifyScopedTransition(after, before, afterGates, beforeGates, settingsPaths));
});

function fake(mode: "old" | "new" | "drift" | "race" | "wrong-repo" | "wrong-id" | "missing" | "bad-readback" | "unprotected" | "missing-bypass") {
  const { plan } = fixture();
  const { branch: _branch, ...desired } = plan.desired;
  const identity = { id: plan.id, source: repository, source_type: "Repository" };
  const previous = { ...desired, ...identity, rules: ["deletion", "non_fast_forward", "update"].map((type) => ({ type })) };
  assert.equal(rulesetFingerprint(previous), plan.previousSnapshot);
  let state: Record<string, unknown> = mode === "new" ? { ...desired, ...identity } : previous;
  let reads = 0;
  const calls: string[] = [];
  const writes: unknown[] = [];
  const request = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", endpoint: string, _token: string, input?: unknown): Promise<unknown> => {
    calls.push(method + " " + endpoint);
    if (method === "GET" && endpoint === "repos/" + repository) return {
      full_name: mode === "wrong-repo" ? "another/repo" : repository,
      private: false, archived: false, default_branch: "main",
    };
    if (method === "GET" && endpoint.includes("/branches/")) return {
      name: branch, protected: mode !== "unprotected", commit: { sha: "a".repeat(40) },
    };
    if (method === "GET" && endpoint.includes("rulesets?")) return mode === "missing" ? [] : [{ id: plan.id, name: desired.name }];
    if (method === "GET" && endpoint.includes("/rulesets/" + plan.id)) {
      reads += 1;
      if (mode === "wrong-id") return { ...state, id: 123 };
      if (mode === "missing-bypass") {
        const result = { ...state };
        delete result.bypass_actors;
        return result;
      }
      if (mode === "drift" || (mode === "race" && reads > 1)) return { ...state, bypass_actors: [{ actor_id: 1 }] };
      if (mode === "bad-readback" && writes.length) return previous;
      return state;
    }
    if (method === "PUT") {
      assert.equal(endpoint, "repos/" + repository + "/rulesets/29888312");
      writes.push(input);
      assert.deepEqual(input, desired);
      state = { ...desired, ...identity };
      return state;
    }
    throw new Error("Unexpected API path: " + method + " " + endpoint);
  };
  return { plan, request, calls, writes };
}

test("only a single in-place PUT is performed; duplicate runs and ordinary read-only reconciliation never write", async () => {
  const { plan, request, calls, writes } = fake("old");
  assert.equal(await applyScopedTransition(plan, "test", request), "updated");
  assert.equal(await applyScopedTransition(plan, "test", request), "unchanged");
  assert.equal(await applyScopedTransition(plan, "test", request, true), "unchanged");
  assert.equal(writes.length, 1);
  assert.ok(calls.every((call) => call.startsWith("GET repos/" + repository) || call === "PUT repos/" + repository + "/rulesets/29888312"));
  const old = fake("old");
  await assert.rejects(applyScopedTransition(old.plan, "test", old.request, true));
  assert.equal(old.writes.length, 0);
});

test("identity, complete old snapshot or race mismatch prevents every write", async () => {
  for (const mode of ["drift", "race", "wrong-repo", "wrong-id", "missing", "unprotected", "missing-bypass"] as const) {
    const f = fake(mode);
    await assert.rejects(applyScopedTransition(f.plan, "test", f.request), mode);
    assert.equal(f.writes.length, 0, mode);
  }
  const bad = fake("bad-readback");
  await assert.rejects(applyScopedTransition(bad.plan, "test", bad.request));
  assert.equal(bad.writes.length, 1); // never repair, delete, or perform another write after readback failure
});

test("every broad settings job is gated behind general mode; only one scoped admin entry exists", () => {
  const workflow = parse(readFileSync(".github/workflows/apply-repository-settings.yml", "utf8"));
  assert.equal(workflow.jobs["scope-settings"].environment, undefined);
  assert.equal(workflow.jobs["apply-scoped"].if, "needs.scope-settings.outputs.mode == 'scoped'");
  assert.equal(workflow.jobs["apply-scoped"].needs, "scope-settings");
  assert.match(JSON.stringify(workflow.jobs["apply-scoped"]), /--apply-scoped/);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "scope-settings" || name === "apply-scoped") continue;
    assert.match(String((job as {if?:string}).if), /needs\.scope-settings\.outputs\.mode == 'general'/, name);
  }
});

test("scoped policy push suppresses only broad intake, preserving every routine schedule and event", () => {
  const workflow = parse(readFileSync(".github/workflows/intake.yml", "utf8"));
  assert.equal(workflow.jobs["scope-intake"].if, "github.event_name == 'push' && github.ref_name == github.event.repository.default_branch");
  assert.equal(workflow.jobs["scope-intake"].environment, undefined);
  assert.match(JSON.stringify(workflow.jobs["scope-intake"]), /apply-repository-settings.ts --scope/);
  for (const name of ["pull-requests", "main-ci", "main-writes", "skill-admissions", "readme-badges", "state-recovery"]) {
    const job = workflow.jobs[name];
    assert.equal(job.needs, "scope-intake", name);
    assert.match(job.if, /!cancelled\(\)/, name);
    assert.match(job.if, /needs.scope-intake.outputs.mode == 'general'/, name);
    assert.match(job.if, name === "state-recovery" ? /'schedule'.*'repository_dispatch'/ : /github.event_name != 'push'/, name);
    if (name !== "state-recovery") assert.match(job.if, /github.event_name != 'workflow_dispatch'/, name);
  }
  for (const name of ["task-sources", "task-schedules", "deploy-schedules"]) {
    assert.equal(workflow.jobs[name].if, "github.event_name != 'push' && github.event_name != 'workflow_dispatch'", name);
    assert.equal(workflow.jobs[name].needs, undefined, name);
  }
  assert.deepEqual(workflow.on.repository_dispatch.types, ["run-intake", "run-state-recovery"]);
  assert.deepEqual(workflow.on.schedule.map((item: {cron:string}) => item.cron), [
    "17 * * * *", "17 3 * * 1", "0 20 * * 6",
  ]);
});
