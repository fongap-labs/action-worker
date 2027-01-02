import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { nonProductionDeployments } from "../scripts/prune-nonproduction-deployments.ts";

test("deployment history pruning never selects production", () => {
  const created_at = "2026-11-01T00:00:00Z";
  assert.deepEqual(
    nonProductionDeployments([
      { id: 1, environment: "production", created_at },
      { id: 2, environment: "admin-ops", created_at },
      { id: 3, environment: "mcp-hub-ops", created_at },
      { id: 4, environment: "staging", created_at },
      { id: 5, environment: "any-future-environment", created_at },
    ]).map(({ id, environment }) => ({ id, environment })),
    [
      { id: 2, environment: "admin-ops" },
      { id: 3, environment: "mcp-hub-ops" },
      { id: 4, environment: "staging" },
      { id: 5, environment: "any-future-environment" },
    ]
  );
});

test("deployment history pruning rejects incomplete or malformed inventory", () => {
  for (const invalid of [
    null,
    {},
    [{ id: 0, environment: "admin-ops", created_at: "2026-11-01T00:00:00Z" }],
    [{ id: 1, environment: "", created_at: "2026-11-01T00:00:00Z" }],
    [{ id: 1, environment: "production" }],
  ]) {
    assert.throws(() => nonProductionDeployments(invalid));
  }
});

test("deployment backlog is automatically retried on a low-frequency schedule without repeating daily maintenance", () => {
  const workflow = parse(readFileSync(".github/workflows/prune-stale-state.yml", "utf8")) as {
    on: { push: { paths: string[] }; schedule: Array<{ cron: string }> };
    jobs: Record<string, { if?: string }>;
  };
  assert.deepEqual(workflow.on.schedule, [
    { cron: "31 5 * * *" },
    { cron: "17 */6 * * *" },
    // Daily guarded aw-state capacity and history maintenance.
    { cron: "23 4 * * *" },
  ]);
  for (const script of ["scripts/state-history-audit.ts", "scripts/state-history-compact.ts"]) {
    assert.ok(workflow.on.push.paths.includes(script), `Maintenance push is missing ${script}`);
  }
  assert.match(workflow.jobs["state-capacity"]?.if ?? "", /github\.event\.schedule == '23 4 \* \* \*'/);
  assert.match(workflow.jobs["state-capacity"]?.if ?? "", /github\.event_name == 'push'.*github\.ref_name == github\.event\.repository\.default_branch/);
  assert.match(
    workflow.jobs.deployments?.if ?? "",
    /github\.event\.schedule == '17 \*\/6 \* \* \*'.*github\.ref_name == github\.event\.repository\.default_branch/
  );
  for (const job of [workflow.jobs.branches, workflow.jobs.runs]) {
    assert.match(job?.if ?? "", /github\.event\.schedule == '31 5 \* \* \*'/);
    assert.match(job?.if ?? "", /github\.ref_name == github\.event\.repository\.default_branch/);
  }
});

test("approved state compaction defaults to guarded apply and explicit overrides remain read-only", () => {
  const workflow = parse(readFileSync(".github/workflows/prune-stale-state.yml", "utf8")) as {
    jobs: Record<string, { steps?: Array<{ name?: string; if?: string }> }>;
  };
  const steps = workflow.jobs["state-capacity"]?.steps ?? [];
  const maintenance = steps.find((step) => step.name === "Maintain aw-state history when due");
  const rehearsal = steps.find((step) => step.name === "Rehearse aw-state history compaction");
  assert.equal(maintenance?.if, "vars.AW_STATE_HISTORY_COMPACTION == '' || vars.AW_STATE_HISTORY_COMPACTION == 'apply-v2'");
  assert.match(rehearsal?.if ?? "", /!= 'apply-v2'/);
  assert.equal(rehearsal?.if, "vars.AW_STATE_HISTORY_COMPACTION != '' && vars.AW_STATE_HISTORY_COMPACTION != 'apply-v2'");
});
