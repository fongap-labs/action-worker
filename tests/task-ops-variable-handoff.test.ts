import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

const sourceRepository = "fongap-labs/internal-vault";

test("task ops Job is bound to one protected Environment, no credential outputs", () => {
  const workflow = parse(readFileSync(".github/workflows/handle-task-dispatch.yml", "utf8")) as {
    jobs: Record<string, Record<string, unknown>>;
  };
  const ops = workflow.jobs.task_ops_vars;
  const execute = workflow.jobs.execute;
  assert.ok(ops && execute);
  assert.deepEqual(ops.environment, { name: "internal-vault-ops", deployment: false });
  assert.deepEqual(ops.permissions, { contents: "read" });
  assert.deepEqual(ops.needs, "validate");
  assert.deepEqual(Object.keys(ops.outputs as Record<string, unknown>), ["account_id"]);
  const gate = String(ops.if);
  assert.match(gate, /fongap-labs\/internal-vault/);
  assert.match(gate, /CLOUDFLARE_ACCOUNT_ID_PRIMARY == ''/);
  assert.match(gate, /private_isolation_mode != 'true'/);
  const projectList = gate.match(/fromJSON\('(\[[^']+\])'\)/)?.[1];
  assert.ok(projectList);
  const policy = JSON.parse(readFileSync("policies/task-secrets.json", "utf8")) as {
    tasks: Record<string, Record<string, { variable_sources?: string[] }>>;
  };
  const approved = Object.entries(policy.tasks[sourceRepository] ?? {})
    .filter(([, value]) => value.variable_sources?.includes("CLOUDFLARE_ACCOUNT_ID_PRIMARY"))
    .map(([name]) => name)
    .sort();
  assert.deepEqual((JSON.parse(projectList) as string[]).sort(), approved);
  const steps = ops.steps as Array<{ name: string; env?: Record<string, string>; run?: string }>;
  const outputStep = steps.find((x) => x.name.includes("Validate and export"));
  assert.match(outputStep?.run ?? "", /aw-engine" task-ops-variable-handoff export/);
  assert.deepEqual(Object.keys(outputStep?.env ?? {}).sort(), [
    "CLOUDFLARE_ACCOUNT_ID_PRIMARY",
    "PROJECT",
    "TASK_SOURCE_REPOSITORY",
  ]);
  assert.doesNotMatch(JSON.stringify(ops), /secrets\.|AW_ADMIN_TOKEN|permission-secrets/);
  assert.deepEqual(execute.needs, ["validate", "task_ops_vars"]);
  assert.match(String(execute.if), /!cancelled\(\)/);
  assert.match(String(execute.if), /needs\.task_ops_vars\.result == 'skipped'/);
  const importStep = (execute.steps as Array<{ run?: string; env?: Record<string, string> }>).find(
    (x) => /aw-engine" task-ops-variable-handoff import/.test(x.run ?? "")
  );
  assert.equal(
    importStep?.env?.AW_TASK_ACCOUNT_ID_FROM_OPS,
    "${{ needs.task_ops_vars.outputs.account_id }}"
  );
});
