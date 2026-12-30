import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { CliError } from "../scripts/runtime-command.ts";
import {
  canonicalSourceScript, collectShadowPlan, createSignedShadowReceipt, declaredCanonicalControl,
  observeSuccessfulJobs, readRunnerObservation, serializeShadowReceipt, verifySignedShadowReceipt,
  maxRecipeObservationBytes,
} from "../scripts/ci-recipe-observation.ts";
import "./attested-status-fixtures.ts";

const commit = (digit: string) => digit.repeat(40);
const packageValue = {
  scripts: {
    "validate:source": "npm run check && npm run typecheck",
    "validate:merge": "npm run validate:source",
    "validate:deploy": "npm run validate:source",
  }
};
const control = "run_phase validate-source npm run validate:source\nrun_phase check-deploy npm run check:deploy\n";
const input = {
  repository: "fongap-labs/ai-gateway",
  targetBranch: "main", branchRole: "stable", eventAction: "run-central-ci",
  baseSha: commit("1"), diffBaseSha: commit("1"), headSha: commit("2"), sourceSha: commit("3"),
  controlRef: commit("1"), centralSha: commit("4"), policyTree: commit("5"),
  runtimeCatalogDigest: "f".repeat(64), linuxShards: ["all"], hasWindows: false
};

function fixture(overrides: Record<string, unknown> = {}, pkg: unknown = packageValue) {
  const reads: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      reads.push(path);
      if (Object.hasOwn(overrides, path)) return overrides[path];
      const match = /\/git\/commits\/([a-f0-9]{40})$/.exec(path);
      if (match) {
        const sha = match[1]!;
        return { sha, tree: { sha: [commit("3"), commit("6")].includes(sha) ? commit("a") : commit("b") } };
      }
      const name = /\/contents\/(.+)\?ref=/.exec(path)?.[1];
      const encode = (sha: string, contents: string) => ({
        type: "file", sha, encoding: "base64", content: Buffer.from(contents).toString("base64"),
      });
      if (name === "package.json") return encode(commit("c"), JSON.stringify(pkg));
      if (name === ".github/scripts/central-ci.sh") return encode(commit("d"), control);
      if (name === "package-lock.json") return encode(commit("e"), "{}");
      throw new CliError("HTTP 404", 65);
    }
  };
  return { reader, reads };
}

test("canonical alias declaration is opt-in and refuses lifecycle or legacy aliases", () => {
  assert.equal(canonicalSourceScript(packageValue), packageValue.scripts["validate:source"]);
  assert.equal(canonicalSourceScript({ scripts: { "validate:merge": "npm test" } }), undefined);
  assert.equal(canonicalSourceScript({ scripts: { ...packageValue.scripts, "prevalidate:source": "exit 0" } }), undefined);
  assert.equal(canonicalSourceScript({ scripts: { ...packageValue.scripts, "validate:deploy": "npm run build" } }), undefined);
  assert.equal(declaredCanonicalControl(control), true);
  assert.equal(declaredCanonicalControl(control + control), false);
  assert.equal(declaredCanonicalControl(control + 'if [ "$CENTRAL_CI_PR_NUMBER" != 0 ]; then exit 0; fi'), false);
});

test("the split source recipe still observes both fixed tooling phases without authorizing reuse", async () => {
  const source = "npm run lint && npm run typecheck && npm run validate:source:checks";
  const pkg = { scripts: { ...packageValue.scripts, "validate:source": source,
    "validate:source:checks": "npm run check && npm run check:links" } };
  const splitControl = "run_phase biome npx --no-install biome check --max-diagnostics=200 .\n" +
    "run_phase typecheck npx --no-install tsc --noEmit\n" +
    control.replace("npm run validate:source\n", "npm run validate:source:checks\n");
  const controlFile = {
    type: "file", sha: commit("d"), encoding: "base64", content: Buffer.from(splitControl).toString("base64")
  };
  const plan = await collectShadowPlan(fixture({
    [`repos/${input.repository}/contents/.github/scripts/central-ci.sh?ref=${input.controlRef}`]: controlFile,
  }, pkg).reader, input);
  assert.ok(plan?.shared_recipe_candidate_digest);
  assert.equal(plan.authorizes_reuse, false);
  assert.equal(declaredCanonicalControl(splitControl.replace(/run_phase biome.*\n/, ""), source), false);
  assert.equal(declaredCanonicalControl(splitControl + control, source), false);
  assert.equal(canonicalSourceScript({ scripts: { ...pkg.scripts, "prevalidate:source:checks": "exit 0" } }), undefined);
});

test("observed common recipe candidate agrees on same tree/base/material, not execution context", async () => {
  const legacy = fixture({}, { scripts: { test: "npm test" } });
  assert.equal(await collectShadowPlan(legacy.reader, input), undefined);
  assert.equal(legacy.reads.length, 1);
  const pr = await collectShadowPlan(fixture().reader, input);
  const queue = await collectShadowPlan(fixture().reader, {
    ...input, eventAction: "run-central-ci-merge-group", headSha: commit("6"),
    sourceSha: commit("6"), controlRef: commit("6"),
  });
  assert.ok(pr && queue);
  assert.ok(pr.shared_recipe_candidate_digest);
  assert.equal(pr.shared_recipe_candidate_digest, queue.shared_recipe_candidate_digest);
  assert.notEqual(pr.execution_context.control_tree, queue.execution_context.control_tree);
  assert.notEqual(pr.execution_context.snapshot_identity_digest, queue.execution_context.snapshot_identity_digest);
  assert.equal(pr.authorizes_reuse, false);
  for (const altered of [
    { centralSha: commit("7") }, { baseSha: commit("7") }, { policyTree: commit("8") },
    { linuxShards: ["python"] }, { runtimeCatalogDigest: "0".repeat(64) },
    { sourceSha: commit("7") }, { hasWindows: true },
  ]) {
    const changed = await collectShadowPlan(fixture().reader, { ...input, ...altered });
    assert.ok(changed);
    assert.notEqual(changed.shared_recipe_candidate_digest, pr.shared_recipe_candidate_digest);
  }
  const oldControl = {
    type: "file", sha: commit("d"), encoding: "base64", content: Buffer.from(
      'if [ "$CENTRAL_CI_PR_NUMBER" != 0 ]; then npm run validate:merge; fi'
    ).toString("base64")
  };
  const transition = await collectShadowPlan(fixture({
    [`repos/${input.repository}/contents/.github/scripts/central-ci.sh?ref=${input.controlRef}`]: oldControl
  }).reader, input);
  assert.ok(transition);
  assert.equal(transition.shared_recipe_candidate_digest, null);
  assert.equal(transition.canonical_control_declared, false);
});

const observedLog = [
  "Current runner version: '2.338.2'", "##[group]Runner Image Provisioner", "Version: 20261111.635",
  "##[endgroup]", "##[group]Runner Image", "Image: ubuntu-24.04", "Version: 20261129.29.1",
  "##[endgroup]", "##[group]GITHUB_TOKEN Permissions", "Contents: read", "Metadata: read",
  "##[endgroup]", "Prepare workflow directory", "##[group]Run actions/setup-python@abc",
  "Successfully set up CPython (3.14.11)", "##[group]Run actions/setup-node@def",
  "Acquiring 24.24.0 - x64 from https://github.com/actions/node-versions/example",
  "##[group]Environment details", "node: v24.24.0", "npm: 11.21.3", "##[endgroup]",
  "CENTRAL_CI_SHARD: all", "central-ci: phase=validate-source status=passed",
].map((line) => "2026-12-28T16:47:23.109Z " + line).join("\n");

test("runner setup observation keeps missing architecture and later source metadata untrusted", () => {
  const runner = readRunnerObservation(observedLog + "\n" + observedLog);
  assert.equal(runner.runner_image, "ubuntu-24.04");
  assert.equal(runner.image_version, "20261129.29.1");
  assert.equal(runner.runner_arch, null);
  assert.equal(runner.installed_node, "24.24.0");
  assert.equal(runner.installed_npm, "11.21.3");
  assert.equal(runner.installed_python, "3.14.11");
  assert.equal(runner.node_distribution_arch, "x64");
  assert.deepEqual(runner.token_permissions, ["Contents: read", "Metadata: read"]);
  assert.equal(runner.source_phase_log_observed, true);
  const missing = readRunnerObservation("target printed fake details\n" + observedLog);
  assert.equal(missing.runner_image, null);
  assert.equal(missing.token_permissions, null);
});

test("only real required successful jobs of the exact run/attempt produce signed diagnostic receipt", async () => {
  const plan = await collectShadowPlan(fixture().reader, input);
  assert.ok(plan);
  const job = (id: number, name: string, steps: string[]) => ({
    id, name, run_id: 42, run_attempt: 1, head_sha: input.centralSha, status: "completed", conclusion: "success",
    steps: steps.map((name) => ({ name, status: "completed", conclusion: "success" })),
  });
  const linux = job(101, "Central CI / Linux (all) / Linux", [
    "Verify installed central Node and Python", "Verify pinned CI checkout", "Pin central test pack",
    "Run trusted Linux CI", "Run trusted overlay test pack",
  ]);
  const security = job(102, "Central CI / Security", [
    "Fast source syntax screen", "Scan the change for secrets", "Validate security gate", "Check dependency lockfile integrity",
  ]);
  const jobs = { jobs: [linux, security], total_count: 2 };
  const observe = (v: unknown) => observeSuccessfulJobs(plan, v, 42, 1, async () => observedLog);
  const actual = await observe(jobs);
  assert.ok(actual);
  assert.equal(actual.length, 2);
  assert.equal(await observe({ ...jobs, total_count: 3 }), undefined);
  for (const wrong of [
    [{ ...linux, run_attempt: 2 }, security],
    [{ ...linux, head_sha: commit("7") }, security],
    [{ ...linux, conclusion: "skipped" }, security],
    [{ ...linux, steps: linux.steps.map((step) => ({ ...step, conclusion: "skipped" })) }, security],
    [linux, { ...security, conclusion: "failure" }],
    [linux, linux],
  ]) assert.equal(await observe({ jobs: wrong, total_count: 2 }), undefined);
  const old = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ATTEMPT = "1";
  try {
    const receipt = createSignedShadowReceipt(plan, actual, input.headSha, "fongap-labs/action-worker", 42, 1);
    assert.equal(verifySignedShadowReceipt(receipt), true);
    assert.ok(Buffer.byteLength(serializeShadowReceipt(receipt), "utf8") <= maxRecipeObservationBytes);
    const oversized = { ...receipt, payload: { ...receipt.payload, extra: "x".repeat(maxRecipeObservationBytes) } };
    assert.throws(() => serializeShadowReceipt(oversized), /size limit/);
    assert.equal(verifySignedShadowReceipt(oversized), false);
    assert.equal(receipt.payload.recipe_verified, false);
    assert.equal(receipt.payload.authorizes_reuse, false);
    assert.equal(verifySignedShadowReceipt({ ...receipt, payload: { ...receipt.payload, authorizes_reuse: true } }), false);
    assert.equal(verifySignedShadowReceipt({ ...receipt, payload: { ...receipt.payload, target_head_sha: commit("7") } }), false);
    assert.equal(verifySignedShadowReceipt({ ...receipt, payload: { ...receipt.payload, platforms: [] } }), false);
  } finally {
    if (old === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = old;
  }
});

test("shadow CI observation cannot affect execution, gate or deployment and is public-only", () => {
  const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.match(workflow, /- name: Observe trusted CI recipe[\s\S]*?is_private == 'false'[\s\S]*?continue-on-error: true/);
  assert.match(workflow, /- name: Record successful CI recipe observation[\s\S]*?ci_publish.outputs.state == 'success'[\s\S]*?is_private == 'false'[\s\S]*?continue-on-error: true/);
  assert.equal((workflow.match(/needs\.prepare\.outputs\.ci_recipe_plan/g) ?? []).length, 2);
  assert.match(workflow, /- name: Store CI recipe observation[\s\S]*?if: steps\.recipe_observation\.outputs\.ready == 'true'[\s\S]*?retention-days: 14/);
});


test("shadow observation requires exact public identity from both existing visibility probes", () => {
  const workflow = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  const expression = '.full_name == $expected and .private == false and .visibility == "public"';
  assert.equal(workflow.split(expression).length - 1, 2);
  assert.match(workflow, /- name: Observe trusted CI recipe[\s\S]*?if: steps\.identity_mask\.outputs\.shadow_public_identity == 'true' && steps\.visibility\.outputs\.shadow_public_identity == 'true'/);
  assert.match(workflow, /- name: Record successful CI recipe observation[\s\S]*?needs\.prepare\.outputs\.ci_recipe_public == 'true'/);
  assert.match(workflow, /CI_RECIPE_PUBLIC_VERIFIED:.*needs\.prepare\.outputs\.ci_recipe_public/);
  for (const [metadata, verified] of [
    [{ full_name: input.repository, private: false, visibility: "public" }, true],
    [{ full_name: input.repository, private: true, visibility: "private" }, false],
    [{ full_name: input.repository, private: false }, false],
    [{ full_name: input.repository, private: false, visibility: "internal" }, false],
    [{ full_name: "outside/elsewhere", private: false, visibility: "public" }, false],
    [{ message: "rate limited" }, false],
    [null, false],
  ] as const) {
    const actual = spawnSync("jq", ["-e", "--arg", "expected", input.repository, expression], {
      input: JSON.stringify(metadata), encoding: "utf8",
    });
    assert.equal(actual.error, undefined);
    assert.equal(actual.status === 0, verified);
  }
});
