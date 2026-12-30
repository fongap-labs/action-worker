import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";


test("settings reconciliation runs from policy changes or a low-frequency drift schedule without workflow loops", () => {
  const source = readFileSync(".github/workflows/apply-repository-settings.yml", "utf8");
  const workflow = parse(source) as {
    on: {
      push?: { branches?: string[]; paths?: string[] };
      workflow_run?: unknown;
      schedule?: { cron: string }[];
    };
  };
  assert.deepEqual(workflow.on.push?.branches, ["main"]);
  assert.equal(workflow.on.workflow_run, undefined);
  assert.equal(workflow.on.schedule?.length, 1);
  assert.doesNotMatch(source, /resolve-dev-settings/);
  assert.doesNotMatch(source, /workflow_run/);
});

test("retired dev protection wake path stays absent from settings reconciliation", () => {
  const workflow = readFileSync(".github/workflows/apply-repository-settings.yml", "utf8");
  const settings = parse(workflow);
  const steps = settings.jobs["apply-managed"].steps;
  assert.equal(
    steps.some((step: { id?: string }) => step.id === "wake_app"),
    false
  );
  assert.doesNotMatch(workflow, /dev_protection_changed/);
  const intakeSource = readFileSync(".github/workflows/intake.yml", "utf8");
  const intake = parse(intakeSource);
  // Central reconciliation is event-driven with a low-frequency fallback; no run loop.
  assert.doesNotMatch(intakeSource, /workflow_run/);
  assert.match(
    intake.jobs["pull-requests"].if,
    /github\.ref_name == github\.event\.repository\.default_branch/
  );
  assert.deepEqual(intake.on.push.branches, ["main"]);
  assert.deepEqual(intake.on.push.paths, ["policies/**", "contracts/**", ".github/workflows/intake.yml", "scripts/dsh-mirror-reconcile.ts", "scripts/dsh-upstream-discovery.ts", "scripts/dsh-upstream-pr.ts", "scripts/dsh-upstream-report-consumer.ts", "scripts/resolve-dsh-target-scope.ts"]);
  const recovery = parse(intakeSource).jobs["state-recovery"];
  assert.match(recovery.if, /github\.event\.schedule == '17 \* \* \* \*'/);
  assert.match(recovery.if, /github\.event\.action == 'run-state-recovery'/);
});

test("the controller uses the same single settings writer as every managed repository", () => {
  const workflow = readFileSync(".github/workflows/apply-repository-settings.yml", "utf8");
  assert.equal(workflow.match(/node scripts\/apply-repository-settings\.ts/g)?.length, 3);
  assert.equal(workflow.match(/node scripts\/apply-repository-settings\.ts --apply-scoped/g)?.length, 1);
  assert.equal(workflow.match(/node scripts\/apply-repository-settings\.ts --scope/g)?.length, 1);
  const settings = parse(workflow);
  const steps = settings.jobs["apply-managed"].steps;
  const writer = steps.find((step: { id?: string }) => step.id === "applied");
  assert.equal(writer.env.AW_STATUS_KEYRING, "${{ secrets.AW_STATUS_KEYRING }}");
  assert.equal(writer.env.TARGET_REPOSITORY, "${{ matrix.repository }}");
  assert.match(
    settings.jobs["resolve-managed"].outputs.repositories,
    /steps\.policy\.outputs\.repositories/
  );
});
