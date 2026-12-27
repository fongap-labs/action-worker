import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type Step = { name: string; id?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { steps: Step[]; outputs?: Record<string, string>; env?: Record<string, string>; permissions?: Record<string, string> };
async function workflow(): Promise<Record<string, Job>> {
  return parse(await readFile(".github/workflows/handle-task-dispatch.yml", "utf8")).jobs;
}
function step(job: Job, name: string): Step {
  const found = job.steps.find((item) => item.name === name);
  assert.ok(found, name);
  return found;
}

test("public task receives same-run admission only after verified live visibility", async () => {
  const jobs = await workflow();
  const validate = jobs.validate!;
  const admit = step(validate, "Admit verified public task under global operation control");
  assert.equal(admit.if, "steps.visibility.outputs.is_private == 'false'");
  assert.ok(validate.steps.indexOf(step(validate, "Resolve task source visibility")) < validate.steps.indexOf(admit));
  assert.equal(admit.run, "node scripts/global-operation-control.ts admit-dispatch task-execution");
  assert.equal(validate.outputs?.public_task_control_receipt, "${{ steps.operation_task.outputs.receipt }}");
  assert.deepEqual(Object.keys(admit.env ?? {}), ["AW_GLOBAL_CONTROL_READ_TOKEN"]);

  const execute = jobs.execute!;
  const recheck = step(execute, "Recheck public task immediately before downstream execution");
  const downstream = step(execute, "Execute downstream task");
  assert.equal(recheck.if, "needs.validate.outputs.is_private == 'false'");
  assert.equal(recheck.run, "node scripts/global-operation-control.ts recheck task-execution");
  assert.equal(execute.steps.indexOf(recheck) + 1, execute.steps.indexOf(downstream));
  assert.equal(recheck.env?.AW_GLOBAL_CONTROL_RECEIPT, "${{ needs.validate.outputs.public_task_control_receipt }}");
  assert.doesNotMatch(JSON.stringify(downstream), /GLOBAL_CONTROL|public_task_control_receipt/);
  assert.doesNotMatch(JSON.stringify(execute.env), /GLOBAL_CONTROL|public_task_control_receipt/);
  assert.deepEqual(execute.steps.filter((item) => item.env?.AW_GLOBAL_CONTROL_READ_TOKEN), [recheck]);
});

test("isolated public run stays credentialless and fails closed before execution when enforced", async () => {
  const jobs = await workflow();
  const guard = step(jobs.prepare_isolated!, "Refuse unfenced isolated public execution under enforced control");
  assert.equal(guard.env?.PUBLIC_TASK_CONTROL_RECEIPT, "${{ needs.validate.outputs.public_task_control_receipt }}");
  assert.match(guard.run ?? "", /GLOBAL_OPERATION_CONTROL=BLOCKED/);
  for (const [receipt, expected] of [["staged", 0], ["active-receipt", 75], ["", 75]] as const) {
    const result = spawnSync("bash", ["-c", guard.run!], {
      encoding: "utf8", env: { PATH: "/usr/bin:/bin", PUBLIC_TASK_CONTROL_RECEIPT: receipt },
    });
    assert.equal(result.status, expected);
  }
  assert.ok(jobs.prepare_isolated!.steps.indexOf(guard) <
    jobs.prepare_isolated!.steps.indexOf(step(jobs.prepare_isolated!, "Refuse all historical state and produce bounded new-task input")));
  for (const name of ["prepare_isolated", "run_isolated", "finalize_isolated",
    "prepare_private_isolated", "run_private_isolated", "finalize_private_isolated", "task_ops_vars"]) {
    assert.doesNotMatch(JSON.stringify(jobs[name]), /AW_GLOBAL_CONTROL_READ_TOKEN|AW_GLOBAL_CONTROL_RECEIPT/);
  }
});

test("trusted public publisher checks each mutation, preserving private dispatch behavior", async () => {
  const jobs = await workflow();
  const publish = jobs.publish!;
  const mint = step(publish, "Mint target publication App token");
  const recheck = step(publish, "Recheck public task before minting publication write credentials");
  assert.equal(recheck.if, "needs.validate.outputs.is_private == 'false'");
  assert.ok(publish.steps.indexOf(recheck) < publish.steps.indexOf(mint));
  const publication = step(publish, "Publish staged artifact");
  for (const key of ["AW_GLOBAL_CONTROL_READ_TOKEN", "AW_GLOBAL_CONTROL_RECEIPT"]) {
    assert.match(publication.env?.[key] ?? "", /needs\.validate\.outputs\.is_private == 'false' && /);
  }
  const shell = publication.run!;
  assert.match(shell, /recheck_public_task_publication\s+git -C "\$WORK_DIR\/target" push/);
  assert.match(shell, /recheck_public_task_publication\s+pr_number="\$\(basename "\$\(gh pr create/);
  assert.match(shell, /recheck_public_task_publication\s+if ! GH_TOKEN="\$AW_DISPATCH_API_TOKEN" gh api --method POST/);
  const guardPrefix = shell.slice(0, shell.indexOf('PUBLISH_ROOT='));
  assert.equal(spawnSync("bash", ["-n"], { input: shell }).status, 0);

  for (const [visibility, outcome, expectedStatus, expectedOutput] of [
    ["false", "allow", 0, "check\nexternal\n"],
    ["false", "deny", 75, "check\n"],
    ["true", "deny", 0, "external\n"],
  ] as const) {
    // Execute the actual trusted preamble and fence function without production transport.
    const result = spawnSync("bash", ["-c", guardPrefix + `
node() {
    test "$AW_GLOBAL_CONTROL_READ_TOKEN" = "read-token"
    test "$AW_GLOBAL_CONTROL_RECEIPT" = "receipt"
    test "$*" = "scripts/global-operation-control.ts recheck task-execution"
    echo check
    if [ "$OUTCOME" = "deny" ]; then return 75; fi
}
recheck_public_task_publication
bash -c 'test -z "\${AW_GLOBAL_CONTROL_READ_TOKEN+x}"; test -z "\${AW_GLOBAL_CONTROL_RECEIPT+x}"; test -z "\${control_read_token+x}"; test -z "\${control_receipt+x}"; echo external'
`], { encoding: "utf8", env: {
      PATH: "/usr/bin:/bin", TASK_SOURCE_PRIVATE: visibility, OUTCOME: outcome,
      AW_GLOBAL_CONTROL_READ_TOKEN: "read-token", AW_GLOBAL_CONTROL_RECEIPT: "receipt",
    } });
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.equal(result.stdout, expectedOutput);
  }
});
