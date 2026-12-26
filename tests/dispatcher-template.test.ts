import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { dispatcherRunsOn } from "../scripts/resolve-dispatcher-runs-on.ts";
import { parseRunnerPolicy } from "../scripts/runner-policy.ts";

const templateFile = "templates/bridge/notify-action-worker.yml";

test("the approved dispatcher hash in the security policy matches the template", async () => {
  const template = await readFile(templateFile, "utf8");
  const policy = JSON.parse(await readFile("policies/security.json", "utf8")) as {
    approved_workflows: Array<{ path: string; sha256: string }>;
  };
  const hash = createHash("sha256")
    .update(template.replace(/\r\n/g, "\n"))
    .digest("hex");
  assert.ok(
    policy.approved_workflows.some(
      (item) => item.path === ".github/workflows/notify-action-worker.yml" && item.sha256 === hash
    ),
    "the current bridge template hash must be approved"
  );
});

test("the dispatcher template names no runner, checks out nothing and runs no pull request code", async () => {
  const template = await readFile(templateFile, "utf8");
  assert.match(
    template,
    /runs-on: \$\{\{ fromJSON\(vars\.AW_DISPATCH_RUNS_ON \|\| '"ubuntu-24\.04"'\) \}\}/
  );
  assert.equal(/self-hosted/.test(template.replace(/^\s*#.*$/gm, "")), false);
  assert.equal(/^\s*-?\s*uses:/m.test(template), false);
  assert.match(template, /dependabot\[bot\]/);
});

test("the bridge tells Action Worker about every change it cannot see by itself", async () => {
  const template = await readFile(templateFile, "utf8");
  const workflow = parse(template) as {
    on?: { pull_request_target?: { types?: string[] } };
  };
  assert.ok(workflow.on?.pull_request_target?.types?.includes("ready_for_review"));
  assert.match(template, /if: github\.event\.action != 'closed'/);
  assert.match(template, /  push:\n/);
  assert.match(template, /\.repository\.default_branch/);
  assert.ok(template.includes("workflow_run:"));
  assert.ok(template.includes('workflows: ["Private source CI"]'));
  assert.ok(template.includes("types: [completed]"));
  assert.ok(template.includes("workflow_run.id"));
  const mergeGroupJob = template.split("  merge-group:\n")[1]?.split("\n  pull-request:\n")[0] ?? "";
  assert.ok(mergeGroupJob.length > 0);
  assert.match(mergeGroupJob, /event_type:"run-central-ci-merge-group"/);
  for (const field of ["repository", "target_branch", "head_ref", "head_sha", "base_sha"]) {
    assert.match(mergeGroupJob, new RegExp(`--arg ${field} `), field);
  }
  assert.match(mergeGroupJob, /merge_group_base_sha:\$base_sha/);
  assert.equal(mergeGroupJob.includes("actions/checkout"), false);
  const completionJob = template.split("  private-ci-completed:\n")[1] ?? "";
  assert.ok(completionJob.length > 0);
  assert.ok(completionJob.includes("private-ci-completed-"));
  assert.ok(completionJob.includes("target_branch"));
  assert.ok(completionJob.includes("head_sha"));
  assert.ok(completionJob.includes("RUN_DISPLAY_TITLE"));
  assert.ok(completionJob.includes("pull-requests: read"));
  assert.equal(completionJob.includes("actions/checkout"), false);
  assert.equal(completionJob.includes("git clone"), false);
  assert.equal(completionJob.includes("npm ci"), false);
  for (const event of ["run-pr-governance", "cancel-pr-work", "run-intake"]) {
    assert.match(template, new RegExp(`event_type[":]+\\s*"?${event}"`), event);
  }
  const pushJob = template.split("  push:\n")[2] ?? "";
  assert.match(pushJob, /repository\.default_branch/);
  assert.match(pushJob, /GITHUB_REF_NAME" == "\$default_branch/);
  assert.match(pushJob, /event_type:"run-intake",client_payload:\{repository:\$repository\}/);
  assert.match(pushJob, /event_type:"run-central-ci-ref"/);
  assert.match(template, /^permissions: \{\}$/m);
  assert.equal([...template.matchAll(/statuses: write/g)].length, 1);
});

test("the dispatcher runner comes from central policy and never leaves the control domain", async () => {
  const base = JSON.parse(await readFile("policies/runner.json", "utf8")) as {
    profiles: Record<string, { enabled: boolean }>;
  };
  const hosted = parseRunnerPolicy(base);
  assert.equal(dispatcherRunsOn(hosted, "control-standard"), '"ubuntu-24.04"');
  assert.equal(dispatcherRunsOn(hosted, "control-self-hosted"), '"ubuntu-24.04"');

  const selfHosted = parseRunnerPolicy({
    ...base,
    profiles: {
      ...base.profiles,
      "control-self-hosted": { ...base.profiles["control-self-hosted"], enabled: true },
    },
  });
  assert.equal(
    dispatcherRunsOn(selfHosted, "control-self-hosted"),
    '["self-hosted","linux","aw-control"]'
  );

  assert.throws(() => dispatcherRunsOn(hosted, "linux-standard"), /control-domain/);
  assert.throws(() => dispatcherRunsOn(hosted, "production-deploy"), /control-domain/);
});

test("PR bridge emits the complete immutable governance identity", async () => {
  const workflow = parse(await readFile(templateFile, "utf8")) as {
    jobs: Record<string, { steps: Array<{ name: string; env: Record<string, string>; run: string }> }>;
  };
  const step = workflow.jobs["pull-request"]?.steps.find(
    (candidate) => candidate.name === "Dispatch central governance"
  );
  assert.ok(step);
  assert.equal(step.env.HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
  assert.equal(step.env.TARGET_BRANCH, "${{ github.event.pull_request.base.ref }}");
  const script = step.run.slice(step.run.lastIndexOf('payload="$(\n'), step.run.lastIndexOf('dispatch_with_diagnostics "$payload"'));
  assert.ok(script.length > 0);
  const available = spawnSync("jq", ["--version"]);
  if (available.status !== 0) {
    // The static contract is checked on all platforms; the runner executes jq.
    assert.match(script, /head_sha: \$head_sha/);
    assert.match(script, /target_branch: \$target_branch/);
    return;
  }
  for (const branch of ["main", "next"]) {
    const head = "5".repeat(40);
    const result = spawnSync("bash", ["-c", 'set -Eeuo pipefail\n' + script + 'printf "%s" "$payload"'], {
      encoding: "utf8",
      env: { ...process.env, REPOSITORY: "fongap-labs/delta", PR_NUMBER: "535",
        REQUEST_ID: "pr-535-test", HEAD_SHA: head, TARGET_BRANCH: branch },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      event_type: "run-pr-governance",
      client_payload: { schema_version: "1", request_id: "pr-535-test",
        repository: "fongap-labs/delta", pr_number: 535, head_sha: head, target_branch: branch },
    });
  }
});
