import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";


test("audit continuation reuses settings workflow and never expands repository permissions", () => {
  const workflow = readFileSync(".github/workflows/apply-repository-settings.yml", "utf8");
  assert.match(workflow, /workflows: \["自动 · 总控调度"\]/);
  assert.match(workflow, /github\.ref_name == github\.event\.repository\.default_branch/);
  assert.match(workflow, /aw-engine" resolve-dev-settings/);
  assert.match(workflow, /steps\.dev_settings\.outputs\.repositories/);
  assert.match(workflow, /permission-statuses: read/);
  assert.doesNotMatch(
    workflow,
    /permission-contents: write[^\n]*\n[^\n]*permission-statuses: write/
  );
});

test("changed dev protection wakes the existing intake, while unchanged settings do not", () => {
  const workflow = readFileSync(".github/workflows/apply-repository-settings.yml", "utf8");
  const settings = parse(workflow);
  const steps = settings.jobs["apply-managed"].steps;
  const mint = steps.find((step: { id?: string }) => step.id === "wake_app");
  const wake = steps.find(
    (step: { name?: string }) => step.name === "Wake PR intake after dev protection changes"
  );
  assert.equal(mint.if, "steps.applied.outputs.dev_protection_changed == 'true'");
  assert.equal(wake.if, mint.if);
  assert.equal(mint.with.repositories, "${{ github.event.repository.name }}");
  assert.equal(mint.with["permission-contents"], "write");
  assert.match(wake.run, /event_type:"run-intake"/);
  const intake = parse(readFileSync(".github/workflows/intake.yml", "utf8"));
  assert.match(intake.jobs["pull-requests"].if, /github\.event_name != 'workflow_run'/);
  assert.match(
    intake.jobs["pull-requests"].if,
    /github\.ref_name == github\.event\.repository\.default_branch/
  );
});

test("the controller uses the same single settings writer as every managed repository", () => {
  const workflow = readFileSync(".github/workflows/apply-repository-settings.yml", "utf8");
  assert.equal(workflow.match(/node scripts\/apply-repository-settings\.ts/g)?.length, 1);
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
