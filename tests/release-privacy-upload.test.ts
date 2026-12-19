import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";

type ReleaseStep = {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
};

type ReleaseWorkflow = {
  jobs: Record<string, { steps?: ReleaseStep[]; permissions?: Record<string, string> }>;
};

test("first release artifact upload is blocked behind a trusted privacy scanner", async () => {
  const workflow = parse(
    await readFile(".github/workflows/release-app.yml", "utf8")
  ) as ReleaseWorkflow;
  const prepare = workflow.jobs.prepare as { outputs?: Record<string, string> } | undefined;
  assert.equal(prepare?.outputs?.python_version, "${{ steps.runtime.outputs.python }}");
  const build = workflow.jobs.build;
  assert.ok(build);
  const steps = build.steps ?? [];
  const find = (name: string): number => steps.findIndex((s) => s.name === name);
  const accept = find("Run product acceptance (Node)");
  const checkout = find("Checkout trusted release privacy scanner");
  const fetch = find("Fetch release privacy scanner");
  const scan = find("Enforce build asset privacy before first upload");
  const upload = find("Upload build assets");
  assert.ok(accept >= 0 && checkout > accept && fetch > checkout);
  assert.ok(scan > fetch && upload > scan);
  assert.equal(steps[fetch]?.uses, "./aw-release-privacy/.github/actions/fetch-engine");
  assert.equal(steps[fetch]?.with?.output, "aw-release-privacy/rust-engine/target/debug/aw-engine");
  assert.match(steps[checkout]?.uses ?? "", /^actions\/checkout@[a-f0-9]{40}$/);
  assert.equal(steps[checkout]?.with?.ref, "${{ github.sha }}");
  assert.equal(steps[checkout]?.with?.["persist-credentials"], false);
  assert.match(steps[scan]?.run ?? "", /aw-engine" artifact-privacy-scan/);
  assert.match(steps[scan]?.run ?? "", /policies\/security\.json/);
  assert.match(steps[scan]?.run ?? "", /RUNNER_TEMP\/release-build/);
  assert.doesNotMatch(steps[scan]?.run ?? "", /continue-on-error|\|\| true/);
  assert.notEqual(build.permissions?.["id-token"], "write");
  assert.notEqual(build.permissions?.attestations, "write");
});

test("final release package privacy gate remains in place", async () => {
  const workflow = parse(
    await readFile(".github/workflows/release-app.yml", "utf8")
  ) as ReleaseWorkflow;
  const steps = workflow.jobs.package?.steps ?? [];
  const scan = steps.findIndex((s) => s.name === "Enforce release artifact privacy gate");
  const upload = steps.findIndex((s) => s.name === "Upload governed release artifact");
  assert.ok(scan >= 0 && upload > scan);
});

test("release engines bind to the workflow commit without restoring shared binaries", async () => {
  const workflow = parse(await readFile(".github/workflows/release-app.yml", "utf8")) as ReleaseWorkflow;
  for (const [name, count] of Object.entries({ prepare: 1, build: 2, verify: 1, package: 1 })) {
    const job = workflow.jobs[name];
    assert.ok(job);
    const steps = job.steps ?? [];
    const engines = steps.filter((step) => step.uses?.endsWith("/.github/actions/fetch-engine"));
    assert.equal(engines.length, count);
    assert.equal(job.permissions?.attestations, "read");
    for (const step of engines) {
      assert.equal(step.with?.source_repository, "${{ github.repository }}");
      assert.equal(step.with?.source_sha, "${{ github.sha }}");
      assert.equal(step.with?.use_cache, "false");
    }
    assert.ok(!steps.some((step) => step.run?.includes("cargo build --manifest-path")));
  }
});
