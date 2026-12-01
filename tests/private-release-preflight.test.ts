import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

type Step = {
  name?: string;
  shell?: string;
  run?: string;
  with?: Record<string, string | boolean>;
};
type Workflow = {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  jobs: Record<string, { steps: Step[] }>;
};

const file = ".github/workflows/private-release-preflight.yml";

test("private release preflight is read-only and runs only in the source caller", () => {
  const source = readFileSync(file, "utf8");
  const workflow = parse(source) as Workflow;
  assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), ["preflight"]);
  assert.doesNotMatch(
    source,
    /secrets\.|secrets:|environment:|id-token:|attestations:|actions\/upload-artifact|workflow_dispatch:|repository_dispatch:/
  );
  assert.doesNotMatch(source, /continue-on-error|\boutputs:|gh api|curl |::add-mask::/);
});

test("private release preflight rejects moved SHA, unsafe source and bad version", () => {
  const workflow = parse(readFileSync(file, "utf8")) as Workflow;
  const steps = workflow.jobs.preflight?.steps ?? [];
  const guard = steps[0];
  assert.equal(guard?.name, "Require private manual main release at exact SHA");
  const run = guard?.run ?? "";
  for (const required of [
    '"$EVENT" == "workflow_dispatch"',
    '"$IS_PRIVATE" == "true"',
    '"$REF" == "refs/heads/main"',
    '"$SOURCE_SHA" == "$EVENT_SHA"',
    '"$ACTION_WORKER_SHA" =~ ^[0-9a-f]{40}$',
    '"$PRODUCT" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
    '"$PRODUCT" != *..*',
    '[[ "$VERSION" =~ ^v?[0-9]+\\.[0-9]+\\.[0-9]+$ ]] || exit 65',
  ]) {
    assert.ok(run.includes(required), required);
  }
  assert.doesNotMatch(run, /-beta/);
});

test("private source and public control are pinned, credentials are not retained", () => {
  const workflow = parse(readFileSync(file, "utf8")) as Workflow;
  const steps = workflow.jobs.preflight?.steps ?? [];
  const source = steps.find((x) => x.name === "Checkout exact private main source");
  const control = steps.find((x) => x.name === "Checkout immutable public Action Worker control");
  assert.equal(source?.with?.ref, "${{ inputs.source_sha }}");
  assert.equal(control?.with?.ref, "${{ inputs.action_worker_sha }}");
  assert.equal(control?.with?.repository, "fongap-labs/action-worker");
  for (const item of [source, control]) {
    assert.equal(item?.with?.["persist-credentials"], false);
  }
  const verifier = steps.find(
    (x) => x.name === "Check immutable revisions and source-owned release manifest"
  );
  assert.match(verifier?.run ?? "", /git -C source rev-parse HEAD/);
  assert.match(verifier?.run ?? "", /git -C aw rev-parse HEAD/);
  assert.match(verifier?.run ?? "", /release\.manifest\.json/);
  assert.match(verifier?.run ?? "", /jq -e/);
  assert.doesNotMatch(
    JSON.stringify(steps),
    /release-build\.ps1|run-scoped-deploy|upload-artifact/
  );
});

test("private release caller is a pinned read-only central template", () => {
  const path = "templates/bridge/private-release-preflight.yml";
  const source = readFileSync(path, "utf8");
  const caller = parse(source);
  const policy = JSON.parse(readFileSync("policies/engineering-ownership.json", "utf8"));
  assert.equal(policy.workflow_templates[file], path);
  assert.deepEqual(Object.keys(caller.on), ["workflow_dispatch"]);
  assert.deepEqual(caller.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(caller.jobs), ["preflight"]);
  const job = caller.jobs.preflight;
  assert.match(job.if, /github\.event\.repository\.private == true/);
  assert.match(job.if, /refs\/heads\/main/);
  assert.match(
    job.uses,
    /^fongap-labs\/action-worker\/\.github\/workflows\/private-release-preflight\.yml@[a-f0-9]{40}$/
  );
  assert.equal(job.with.action_worker_sha, job.uses.split("@")[1]);
  assert.equal(job.with.source_sha, "${{ github.sha }}");
  assert.equal(job.with.product, "${{ inputs.product }}");
  assert.equal(job.with.requested_version, "${{ inputs.requested_version }}");
  assert.doesNotMatch(source, /secrets:|secrets\.|id-token:|attestations:|runs-on:|steps:|upload-artifact/);
});
