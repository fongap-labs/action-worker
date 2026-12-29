import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { publicAuditSummary, type AuditResult } from "../scripts/audit-main-writes.ts";
import { publicScheduledDeployReport, type ScheduledDeploy } from "../scripts/dispatch-scheduled-deploys.ts";
import { publicScheduledTaskReport, type ScheduledTask } from "../scripts/dispatch-scheduled-tasks.ts";
import { GithubHttpError } from "../scripts/github-api.ts";
import { isVerifiedPublicRepository, publicControlFailure } from "../scripts/public-control-log.ts";
import { CliError } from "../scripts/runtime-command.ts";

const privateRepository = "fictional-org/confidential-work";
const publicRepository = "fictional-org/documentation";
const unknownRepository = "fictional-org/unverified-work";
const privateSha = "a".repeat(40);
const publicSha = "b".repeat(40);
const project = "confidential-project";
const slot = "2030-03-04T12:34Z";
const incident = "private incident #314159";
const details = `${privateRepository}@${privateSha} ${project} ${incident}`;
const sensitive = [privateRepository, unknownRepository, privateSha, project, slot, incident];
const assertNoPrivateData = (text: string) => {
  for (const value of sensitive) assert.ok(!text.includes(value), "public output includes sensitive fixture");
};

test("visibility is explicitly verified and fails closed on missing or inconsistent metadata", () => {
  assert.equal(isVerifiedPublicRepository({full_name: publicRepository, private: false, visibility: "public"}, publicRepository), true);
  assert.equal(isVerifiedPublicRepository({full_name: publicRepository, private: false}, publicRepository), false); // absent visibility is not public proof
  for (const metadata of [
    undefined, {}, {private: false}, {full_name: publicRepository},
    {full_name: publicRepository, private: true, visibility: "public"},
    {full_name: publicRepository, private: false, visibility: "internal"},
    {full_name: privateRepository, private: false, visibility: "public"},
  ]) assert.equal(isVerifiedPublicRepository(metadata, publicRepository), false);
});

test("main-write summary exposes verified public identifiers but no raw details, including private failures", () => {
  const results: AuditResult[] = [
    {repository: publicRepository, main_sha: publicSha, state: "success", detail: details},
    {repository: privateRepository, main_sha: privateSha, state: "failure", detail: details},
    {repository: unknownRepository, main_sha: privateSha, state: "pending", detail: details},
    {repository: privateRepository, main_sha: privateSha, state: "success", detail: details},
  ];
  const summary = publicAuditSummary(results, new Set([publicRepository])).join("\n");
  assertNoPrivateData(summary);
  assert.match(summary, /fictional-org\/documentation/);
  assert.match(summary, new RegExp(publicSha));
  assert.match(summary, /1 verified, 1 rejected, 1 pending/);
  assert.equal(results[1]?.detail, details); // internal result untouched
});

test("scheduled task and deploy JSON only expose aggregates (including skipped and blocked sources)", () => {
  const now = new Date("2030-03-04T15:00:00Z");
  const task: ScheduledTask = {repository: privateRepository, head_sha: privateSha, project, slot};
  const deploy: ScheduledDeploy = {...task, product: project, environment: "confidential-environment", schedule: ["34 12 * * *"], slot_time: new Date(slot)};
  const taskReport = publicScheduledTaskReport(now, 720, [task,task,task], 1, 1, 1);
  const deployReport = publicScheduledDeployReport(now, 720, [deploy,deploy,deploy], 1, 1, 1, 2);
  const reports = JSON.stringify([taskReport, deployReport]);
  assertNoPrivateData(reports);
  assert.doesNotMatch(reports, /confidential-environment|34 12 \* \* \*/);
  assert.equal(taskReport.due, 3);
  assert.equal(taskReport.blocked_source, 1);
  assert.equal(deployReport.deduplicated, 1);
  assert.equal(deployReport.beta_push_dispatched, 2);
  assert.equal(task.repository, privateRepository);
  assert.equal(deploy.head_sha, privateSha);
});

test("public failure classification retains HTTP/exit semantics without arbitrary error details", () => {
  const outputs = [
    publicControlFailure(new GithubHttpError(403, undefined, {path: `repos/${privateRepository}/commits/${privateSha}`, kind: "permission"})),
    publicControlFailure(new CliError(details, 75)),
    publicControlFailure(new Error(details)),
    publicControlFailure(details),
  ];
  assertNoPrivateData(outputs.join("\n"));
  assert.deepEqual(outputs, ["HTTP 403 (permission)", "exit 75", "unexpected error", "unexpected error"]);
});

test("command boundary keeps original nonzero exit without logging the thrown message", () => {
  const run = spawnSync(process.execPath, [
    "--input-type=module", "-e",
    `import {handlePublicControlError} from './scripts/public-control-log.ts'; import {CliError} from './scripts/runtime-command.ts'; handlePublicControlError(new CliError(${JSON.stringify(details)},75), 'Scheduled task delivery');`,
  ], {encoding: "utf8"});
  assert.equal(run.status, 75);
  assertNoPrivateData(run.stdout + run.stderr);
  assert.match(run.stderr, /Scheduled task delivery did not complete \(exit 75\)/);
});

test("verification traces omit raw evidence including secret paths, run IDs, and SHAs", () => {
  const run = spawnSync(process.execPath, [
    "--input-type=module", "-e",
    `import {verificationRecorder} from './scripts/ci-evidence.ts'; const recorder=verificationRecorder('Main Write Guard'); recorder.trace('run-mismatch',{reason:${JSON.stringify(details)}}); recorder.trace('verified',{}); console.log(recorder.lastFailure());`,
  ], {encoding: "utf8"});
  assert.equal(run.status, 0);
  assertNoPrivateData(run.stdout + run.stderr);
  assert.match(run.stdout, /verification Main Write Guard run-mismatch/);
  assert.match(run.stdout, /verification Main Write Guard verified/);
});
