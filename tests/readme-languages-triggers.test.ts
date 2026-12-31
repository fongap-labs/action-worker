import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { preliminary } from "../governance/readme-badges/branches.ts";
import { asset, chart, rewrite } from "../governance/readme-badges/composition.ts";
import { countLanguages, git } from "../governance/readme-badges/languages.ts";
import {
  changes,
  readmeMaintenanceTitle,
  targetRepositoryMetadataError,
  targetRepositoryPolicyError,
} from "../governance/readme-badges/reconcile.ts";
import {
  manualSourceRepository,
  validateRepositoryCapability,
} from "../scripts/repository-policy.ts";

type Step = {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  "continue-on-error"?: boolean;
};

type Job = {
  name?: string;
  if?: string;
  uses?: string;
  needs?: string | string[];
  env?: Record<string, string>;
  steps?: Step[];
  environment?: unknown;
  permissions?: Record<string, unknown>;
  secrets?: string;
  concurrency?: Record<string, unknown>;
};

type Workflow = {
  on?: Record<string, unknown>;
  jobs?: Record<string, Job>;
  concurrency?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
};

type MockBranch = { name: string; sha: string };
type MockPull = {
  number: number;
  state: string;
  head: { ref: string; repo?: { full_name: string } };
  base: { ref: string };
};
type MockRepo = {
  id: number;
  full_name: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  default_branch: string;
  branches: MockBranch[];
  files?: Record<string, string>;
};
type MockState = {
  repos: Record<string, MockRepo>;
  refs: Record<string, string>;
  pulls: Record<string, MockPull[]>;
  nextNumber: number;
};
type Call = {
  type: string;
  method?: string;
  path?: string;
  body?: unknown;
  repo?: string;
  hasFixture?: boolean;
};
type ReportBranch = {
  name: string;
  sha: string;
  decision: [string, string];
  files?: string[];
  pr?: string;
};
type Report = {
  fullName?: string;
  products?: number;
  multiple?: boolean;
  skip?: string;
  error?: string;
  branches?: ReportBranch[];
};

const tempRoot = join(process.cwd(), "node_modules", ".cache", "aw-readme-languages-tests");
function testDirectory(label: string): string {
  mkdirSync(tempRoot, { recursive: true });
  return mkdtempSync(join(tempRoot, `${label}-`));
}
const preloadUrl = pathToFileURL(
  join(process.cwd(), "tests/fixtures/readme-languages/github-mock.mjs"),
).href;

async function workflow(name: string): Promise<Workflow> {
  return parse(await readFile(`.github/workflows/${name}`, "utf8")) as Workflow;
}

function requireJob(source: Workflow, name: string): Job {
  const job = source.jobs?.[name];
  assert.ok(job, `missing job ${name}`);
  return job;
}

function requireStep(job: Job, id: string): Step {
  const step = job.steps?.find((item) => item.id === id);
  assert.ok(step, `missing step ${id}`);
  return step;
}

function createRepository(t: TestContext, label: string) {
  const root = testDirectory(`repo-${label}`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["config", "user.name", "fixture"]);
  git(dir, ["config", "user.email", "fixture"]);
  const write = (relative: string, text: string) => {
    mkdirSync(dirname(join(dir, relative)), { recursive: true });
    writeFileSync(join(dir, relative), text);
  };
  const commit = (message = "fixture") => {
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", message]);
    return git(dir, ["rev-parse", "HEAD"]).trim();
  };
  const orphan = (branch: string, files: Record<string, string>) => {
    git(dir, ["checkout", "-q", "--orphan", branch]);
    git(dir, ["rm", "-rq", "-f", "."]);
    for (const [relative, text] of Object.entries(files)) write(relative, text);
    return commit(`orphan ${branch}`);
  };
  const branchSha = (branch: string) => git(dir, ["rev-parse", branch]).trim();
  return { root, dir, write, commit, orphan, branchSha };
}

type Fixture = ReturnType<typeof createRepository>;

async function settleRenderedBranch(repo: Fixture, branch: string, initialReadme: string) {
  let readme = initialReadme;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const sha = repo.branchSha(branch);
    const svg = chart(await countLanguages(repo.dir, sha));
    const plan = changes(repo.dir, sha, svg);
    if (plan["README.md"] === undefined && plan[asset] === undefined) return;
    readme = rewrite(readme, true);
    repo.write("README.md", readme);
    if (svg) repo.write(asset, svg);
    repo.commit(`render ${branch}`);
  }
  throw Error(`fixture branch ${branch} did not reach a stable language composition`);
}

async function multiProductFixture(t: TestContext, rendered: boolean) {
  const repo = createRepository(t, rendered ? "rendered" : "multi");
  const mainReadme = "# Delta main\n";
  repo.write("README.md", mainReadme);
  repo.write("package.json", '{"name":"delta-main"}\n');
  repo.write("src/app.ts", 'export const platform: string = "desktop";\n');
  repo.commit("main product");
  if (rendered) await settleRenderedBranch(repo, "main", mainReadme);
  const customReadme = "# Delta custom\n";
  repo.orphan("custom", {
    "README.md": customReadme,
    "package.json": '{"name":"delta-custom"}\n',
    "src/app.py": 'print("custom")\n',
  });
  if (rendered) await settleRenderedBranch(repo, "custom", customReadme);
  repo.orphan("engine/dsh", {
    "README.md": "# Upstream mirror\n",
    "package.json": '{"name":"dsh"}\n',
    "src/main.go": "package main\n",
  });
  const mockRepo: MockRepo = {
    id: 701,
    full_name: "fongap-labs/delta",
    private: false,
    fork: false,
    archived: false,
    default_branch: "main",
    branches: [
      { name: "main", sha: repo.branchSha("main") },
      { name: "custom", sha: repo.branchSha("custom") },
      { name: "engine/dsh", sha: repo.branchSha("engine/dsh") },
    ],
    files: {
      "README.md": rendered ? rewrite(mainReadme, true) : mainReadme,
      "package.json": '{"name":"delta-main"}\n',
      "src/app.ts": 'export const platform: string = "desktop";\n',
    },
  };
  return { repo, mockRepo };
}

function singleProductFixture(t: TestContext) {
  const repo = createRepository(t, "single");
  const readme = "# Delta\n\n![Languages](https://github.com/fongap-labs/delta/languages)\n";
  repo.write("README.md", readme);
  repo.write("package.json", '{"name":"delta"}\n');
  repo.write("src/app.ts", "export const value = 1;\n");
  const main = repo.commit("single product");
  const mockRepo: MockRepo = {
    id: 501,
    full_name: "fongap-labs/delta",
    private: false,
    fork: false,
    archived: false,
    default_branch: "main",
    branches: [{ name: "main", sha: main }],
    files: {
      "README.md": readme,
      "package.json": '{"name":"delta"}\n',
      "src/app.ts": "export const value = 1;\n",
    },
  };
  return { repo, mockRepo };
}

function createMock(t: TestContext, label: string, repos: MockRepo[]) {
  const root = testDirectory(`mock-${label}`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const statePath = join(root, "github-state.json");
  writeFileSync(
    statePath,
    JSON.stringify(
      {
        repos: Object.fromEntries(repos.map((repo) => [repo.full_name, repo])),
        refs: {},
        pulls: {},
        nextNumber: 1,
      } satisfies MockState,
      null,
      2,
    ),
  );
  let logs = 0;
  return {
    root,
    statePath,
    runLog(suffix: string) {
      logs += 1;
      return join(root, `calls-${logs}-${suffix}.jsonl`);
    },
    readState(): MockState {
      return JSON.parse(readFileSync(statePath, "utf8")) as MockState;
    },
    writeState(state: MockState) {
      writeFileSync(statePath, JSON.stringify(state, null, 2));
    },
  };
}

type RunOptions = {
  statePath: string;
  logPath: string;
  fixtures: Record<string, string>;
  scope: string;
  target?: string;
  cache?: string;
  failSubstring?: string;
  failStderr?: string;
};

function runReconcile(options: RunOptions) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GITHUB_ACTIONS;
  delete env.NODE_TEST_CONTEXT;
  delete env.AW_INTAKE_TARGET_REPOSITORY;
  Object.assign(env, {
    GITHUB_REPOSITORY_OWNER: "fongap-labs",
    GITHUB_REPOSITORY: "fongap-labs/action-worker",
    GH_TOKEN: "mock-token",
    AW_LANGUAGE_SCOPE: options.scope,
    AW_INTAKE_TARGET_REPOSITORY: options.target ?? "",
    AW_LANGUAGE_CACHE: options.cache ?? "",
    MOCK_STATE_FILE: options.statePath,
    MOCK_CALL_LOG: options.logPath,
    MOCK_FIXTURES: JSON.stringify(options.fixtures),
    MOCK_FAIL_SUBSTRING: options.failSubstring ?? "",
    MOCK_FAIL_STDERR: options.failStderr ?? "",
    MOCK_UNCHANGED_TREE: "",
  });
  const result = spawnSync(
    process.execPath,
    ["--import", preloadUrl, "governance/readme-badges/reconcile.ts", "--apply"],
    {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const calls: Call[] = existsSync(options.logPath)
    ? readFileSync(options.logPath, "utf8")
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Call)
    : [];
  const reports: Report[] = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Report);
  return { ...result, calls, reports };
}

function mutations(calls: Call[]): Call[] {
  return calls.filter((call) => call.type === "gh" && call.method !== "GET");
}

function productBranches(report: Report | undefined): ReportBranch[] {
  return (report?.branches ?? []).filter((branch) =>
    ["DEFAULT", "PRODUCT"].includes(branch.decision[0]),
  );
}

test("T01 weekly schedule runs README language reconciliation through existing intake", async () => {
  const intake = await workflow("intake.yml");
  const schedule = intake.on?.schedule as Array<{ cron: string }> | undefined;
  assert.ok(Array.isArray(schedule));
  assert.deepEqual(
    schedule.map((item) => item.cron),
    ["17 * * * *", "17 3 * * 1", "0 20 * * 6"],
    "0 20 * * 6 is Sunday 04:00 Asia/Shanghai (Saturday 20:00 UTC)",
  );
  const job = requireJob(intake, "readme-languages");
  assert.equal(job.if, "github.event_name == 'schedule' && github.event.schedule == '0 20 * * 6'");
  assert.equal(job.uses, "./.github/workflows/readme-languages.yml");
  assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
  assert.equal(job.secrets, "inherit");
  assert.equal(job.needs, undefined);

  const readme = await workflow("readme-languages.yml");
  assert.deepEqual(Object.keys(readme.on ?? {}).sort(), ["workflow_call", "workflow_dispatch"]);
  const reconcile = requireJob(readme, "reconcile");
  assert.equal(
    reconcile.if,
    "github.repository == 'fongap-labs/action-worker' && github.ref_name == github.event.repository.default_branch",
  );
  assert.deepEqual(reconcile.environment, { name: "governance-policy", deployment: false });
  assert.deepEqual(readme.permissions, { contents: "read", actions: "read" });
});

test("T02 manual single-repository dispatch validates and targets only that repository", async (t) => {
  const readme = await workflow("readme-languages.yml");
  const dispatch = readme.on?.workflow_dispatch as
    | { inputs?: Record<string, Record<string, unknown>> }
    | undefined;
  assert.ok(dispatch?.inputs?.repository);
  assert.equal(dispatch.inputs.repository.required, false);
  assert.equal(dispatch.inputs.repository.type, "string");
  const job = requireJob(readme, "reconcile");
  assert.equal(job.env, undefined, "target must not leak from a central event payload");
  const manual = requireStep(job, "manual");
  assert.equal(manual.if, "github.event_name == 'workflow_dispatch' && inputs.repository != ''");
  assert.equal(manual.env?.SOURCE_INPUT, "${{ inputs.repository }}");
  assert.equal(manual.run, "node scripts/repository-policy.ts manual-source");
  const validate = job.steps?.find((step) => step.name === "Validate manual target repository");
  assert.ok(validate);
  assert.equal(validate.if, "steps.manual.outputs.repository != ''");
  assert.equal(validate.env?.AW_REPOSITORY_POLICY, "${{ vars.AW_REPOSITORY_POLICY }}");
  assert.equal(validate.env?.TARGET_REPOSITORY, "${{ steps.manual.outputs.repository }}");
  assert.equal(
    validate.run,
    '"$GITHUB_WORKSPACE/rust-engine/target/debug/aw-engine" repository-policy validate "$TARGET_REPOSITORY" pr',
  );
  assert.equal(validate["continue-on-error"], undefined);
  const steps = job.steps ?? [];
  const manualIndex = steps.findIndex((step) => step.id === "manual");
  const validateIndex = steps.findIndex(
    (step) => step.name === "Validate manual target repository",
  );
  const scopeIndex = steps.findIndex((step) => step.id === "scope");
  const appIndex = steps.findIndex((step) => step.id === "app");
  assert.ok(
    manualIndex >= 0 &&
      manualIndex < validateIndex &&
      validateIndex < scopeIndex &&
      scopeIndex < appIndex &&
      appIndex < steps.length - 1,
    "manual normalization and validation must precede scope resolution and token minting",
  );
  const app = requireStep(job, "app");
  assert.equal(
    app.with?.repositories,
    "${{ steps.manual.outputs.repository_name || steps.scope.outputs.repositories_csv }}",
  );
  const apply = (job.steps ?? []).at(-1);
  assert.equal(apply?.env?.AW_LANGUAGE_SCOPE, "${{ steps.manual.outputs.repository_name || steps.scope.outputs.repositories_csv }}");
  assert.equal(apply?.env?.AW_INTAKE_TARGET_REPOSITORY, "${{ steps.manual.outputs.repository || '' }}");

  const output = join(createMock(t, "output", []).root, "github-output");
  writeFileSync(output, "");
  const resolved = spawnSync(process.execPath, ["scripts/repository-policy.ts", "manual-source"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GITHUB_REPOSITORY: "fongap-labs/action-worker",
      GITHUB_REPOSITORY_OWNER: "fongap-labs",
      SOURCE_INPUT: "  delta  ",
      GITHUB_OUTPUT: output,
    },
    encoding: "utf8",
  });
  assert.equal(resolved.status, 0, resolved.stderr);
  const lines = readFileSync(output, "utf8");
  assert.match(lines, /^repository=fongap-labs\/delta$/m);
  assert.match(lines, /^repository_name=delta$/m);
  assert.equal(manualSourceRepository("delta", "fongap-labs"), "fongap-labs/delta");
  assert.equal(targetRepositoryPolicyError("fongap-labs/delta", "fongap-labs", { "fongap-labs/delta": ["pr"] }), null);

  const { repo, mockRepo } = singleProductFixture(t);
  const mock = createMock(t, "t02", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("single"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls.some((call) => call.path === "repos/fongap-labs/delta/branches?per_page=100&page=1"),
  );
  assert.equal(
    result.calls.some((call) => call.path?.startsWith("orgs/")),
    false,
    "explicit targets must not fall back to organization discovery",
  );
  assert.deepEqual(mutations(result.calls), []);
});

test("T03 manual dispatch with an empty repository scans the whole organization scope", async (t) => {
  const readme = await workflow("readme-languages.yml");
  const job = requireJob(readme, "reconcile");
  const manual = requireStep(job, "manual");
  assert.match(manual.if ?? "", /inputs\.repository != ''/);
  const validate = job.steps?.find((step) => step.name === "Validate manual target repository");
  assert.match(validate?.if ?? "", /steps\.manual\.outputs\.repository != ''/);
  const app = requireStep(job, "app");
  assert.match(app.with?.repositories ?? "", /steps\.scope\.outputs\.repositories_csv/);
  const apply = (job.steps ?? []).at(-1);
  assert.equal(apply?.env?.AW_INTAKE_TARGET_REPOSITORY, "${{ steps.manual.outputs.repository || '' }}");
  assert.equal(
    apply?.env?.AW_LANGUAGE_SCOPE,
    "${{ steps.manual.outputs.repository_name || steps.scope.outputs.repositories_csv }}",
  );

  const { repo, mockRepo } = singleProductFixture(t);
  const mock = createMock(t, "t03", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("org"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.calls.some((call) => call.path === "orgs/fongap-labs/repos?per_page=100&page=1&type=all"),
  );
  assert.equal(result.reports[0]?.products, 1);
  assert.deepEqual(mutations(result.calls), []);
});

test("T04 ordinary code changes, pushes, and PR events do not trigger language reconciliation", async () => {
  const readme = await workflow("readme-languages.yml");
  assert.deepEqual(Object.keys(readme.on ?? {}).sort(), ["workflow_call", "workflow_dispatch"]);
  const intake = await workflow("intake.yml");
  const job = requireJob(intake, "readme-languages");
  assert.equal(job.if?.includes("client_payload"), false);
  assert.equal(job.if?.includes("run-intake"), false);
  assert.equal(job.if?.includes("push"), false);
  const files = (await readdir(".github/workflows")).filter((name) => name.endsWith(".yml"));
  const consumers: string[] = [];
  for (const file of files) {
    const source = await readFile(`.github/workflows/${file}`, "utf8");
    if (source.includes("readme-languages.yml")) consumers.push(file);
  }
  assert.deepEqual(consumers, ["intake.yml"]);
  const central = await readFile(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.doesNotMatch(central, /readme-languages/);
});

test("T05 language-stats pull request merges cannot retrigger reconciliation", async () => {
  const intake = await workflow("intake.yml");
  const job = requireJob(intake, "readme-languages");
  assert.equal(job.if, "github.event_name == 'schedule' && github.event.schedule == '0 20 * * 6'");
  const readmeSource = await readFile(".github/workflows/readme-languages.yml", "utf8");
  assert.doesNotMatch(readmeSource, /pull_request|pull_request_target|workflow_run|repository_dispatch/);
  assert.doesNotMatch(readmeSource, /aw-readme\//, "no PR-merge trigger exclusion remains because no PR event can run it");
  const central = await readFile(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.doesNotMatch(central, /readme-languages.yml/);
  assert.doesNotMatch(central, /run-central-ci-ref.*readme|readme.*run-central-ci-ref/);
});

test("T06 unchanged language composition creates no branch, commit, or pull request", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, true);
  const mock = createMock(t, "t06", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("noop"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(mutations(result.calls), []);
  const report = result.reports[0];
  assert.equal(report?.products, 2);
  for (const branch of productBranches(report)) {
    assert.equal(branch.files?.length ?? 0, 0);
    assert.equal(branch.pr, undefined);
  }
  const state = mock.readState();
  assert.deepEqual(state.refs, {});
  assert.deepEqual(state.pulls, {});
});

test("T07 changed language composition creates pull requests and reuses the existing branch update path", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, false);
  const mock = createMock(t, "t07", [mockRepo]);
  const fixtures = { "fongap-labs/delta": repo.dir };
  const created = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("create"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(created.status, 0, created.stderr);
  const report = created.reports[0];
  assert.equal(report?.products, 2);
  const products = productBranches(report);
  assert.deepEqual(products.map((branch) => branch.name).sort(), ["custom", "main"]);
  for (const branch of products) {
    assert.match(branch.pr ?? "", /^https:\/\/github\.com\/fongap-labs\/delta\/pull\/\d+$/);
    assert.deepEqual(branch.files?.sort(), ["README.md", asset].sort());
  }
  const pullPosts = created.calls.filter(
    (call) => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/pulls",
  );
  assert.equal(pullPosts.length, 2);
  assert.deepEqual(
    pullPosts.map((call) => (call.body as { base: string }).base).sort(),
    ["custom", "main"],
  );
  const releasePolicy = JSON.parse(readFileSync("policies/release.json", "utf8"));
  for (const call of pullPosts) {
    assert.match((call.body as { head: string }).head, /^aw-readme\/[a-f0-9]{12}-[a-f0-9]{16}$/);
    assert.equal((call.body as { title: string }).title, readmeMaintenanceTitle(false, releasePolicy));
    const payload = call.body as { base: string; body: string };
    assert.match(payload.body, /\p{Script=Han}/u);
    assert.ok(payload.body.includes(repo.branchSha(payload.base)));
  }
  const commitPosts = created.calls.filter(call => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/git/commits");
  assert.equal(commitPosts.length,2);
  for (const call of commitPosts) {
    const payload = call.body as { message: string; parents: string[] };
    const [title, body] = payload.message.split("\n\n");
    assert.equal(title, readmeMaintenanceTitle(false, releasePolicy));
    assert.match(body ?? "", /\p{Script=Han}/u);
    const corresponding = pullPosts.find(pr => repo.branchSha((pr.body as { base: string }).base) === payload.parents[0]);
    assert.ok(corresponding);
    assert.equal(body, (corresponding.body as { body: string }).body);
  }
  assert.equal(
    created.calls.filter(
      (call) => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/git/refs",
    ).length,
    2,
  );

  const state = mock.readState();
  state.pulls = {};
  mock.writeState(state);
  const updated = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("update"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(updated.status, 0, updated.stderr);
  const updateCalls = updated.calls.filter(
    (call) =>
      call.type === "gh" &&
      call.method === "PATCH" &&
      call.path?.startsWith("repos/fongap-labs/delta/git/refs/heads/aw-readme/"),
  );
  assert.equal(updateCalls.length, 2, "existing branch refs must be updated with PATCH instead of recreated");
  assert.equal(
    updated.calls.some(
      (call) =>
        call.type === "gh" &&
        call.method === "POST" &&
        call.path?.startsWith("repos/fongap-labs/delta/git/refs"),
    ),
    false,
    "no POST ref writes are allowed once existing aw-readme branches are reused",
  );
  assert.equal(
    updated.calls.filter(
      (call) => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/pulls",
    ).length,
    2,
  );
});

test("T08 an existing open reconciliation PR is reused without duplicate PRs or writes", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, false);
  const mock = createMock(t, "t08", [mockRepo]);
  const fixtures = { "fongap-labs/delta": repo.dir };
  const first = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("first"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(first.status, 0, first.stderr);
  const second = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("second"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(mutations(second.calls), []);
  for (const branch of productBranches(second.reports[0])) {
    assert.equal(branch.pr, "pending PR");
  }
  const state = mock.readState();
  assert.equal(Object.values(state.pulls).flat().length, 2);
});

test("T09 unauthorized and archived targets are rejected before any write", async (t) => {
  assert.doesNotThrow(() =>
    validateRepositoryCapability("fongap-labs/delta", { "fongap-labs/delta": ["pr"] }, "pr"),
  );
  assert.throws(
    () => validateRepositoryCapability("fongap-labs/unmanaged", { "fongap-labs/delta": ["pr"] }, "pr"),
    (error: unknown) =>
      error instanceof Error &&
      "exitCode" in error &&
      (error as { exitCode?: unknown }).exitCode === 77,
  );
  const grants = { "fongap-labs/delta": ["pr"], "other/repo": ["pr"] };
  assert.match(
    targetRepositoryPolicyError("fongap-labs/unmanaged", "fongap-labs", grants) ?? "",
    /outside/,
  );
  assert.match(
    targetRepositoryPolicyError("other/repo", "fongap-labs", grants) ?? "",
    /outside/,
  );

  const { repo, mockRepo } = await singleProductFixture(t);
  const unauthorizedMock = createMock(t, "t09-unauthorized", [mockRepo]);
  const unauthorized = runReconcile({
    statePath: unauthorizedMock.statePath,
    logPath: unauthorizedMock.runLog("unauthorized"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/unmanaged",
  });
  assert.equal(unauthorized.status, 1);
  assert.match(unauthorized.stderr, /outside the README language reconciliation policy/);
  assert.deepEqual(unauthorized.calls, []);

  const archivedMock = createMock(t, "t09-archived", [{ ...mockRepo, archived: true }]);
  const archived = runReconcile({
    statePath: archivedMock.statePath,
    logPath: archivedMock.runLog("archived"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(archived.status, 1);
  assert.equal(archived.reports[0]?.error, "Target repository is archived");
  assert.deepEqual(mutations(archived.calls), []);
});

test("T10 scheduled and manual runs share one non-cancelling concurrency group", async () => {
  const readme = await workflow("readme-languages.yml");
  assert.deepEqual(readme.concurrency, {
    group: "readme-language-reconciliation",
    "cancel-in-progress": false,
  });
  const job = requireJob(readme, "reconcile");
  assert.equal(job.concurrency, undefined);
  const intake = await workflow("intake.yml");
  assert.equal(requireJob(intake, "readme-languages").concurrency, undefined);
  assert.equal(intake.concurrency?.["cancel-in-progress"], false);
  const readmeSource = await readFile("governance/readme-badges/reconcile.ts", "utf8");
  assert.match(readmeSource, /pulls\?state=open&base=/);
  assert.match(readmeSource, /p\.head\.repo\?\.full_name === repo && p\.head\.ref\.startsWith\(prefix\)/);
  assert.match(readmeSource, /head = prefix \+ hash\(\[branch\.sha, plan\]\)/);
});

test("T11 a failed scan fails without overwriting valid content and retries are bounded", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, false);
  const fixtures = { "fongap-labs/delta": repo.dir };
  const failedMock = createMock(t, "t11-failed", [mockRepo]);
  const failed = runReconcile({
    statePath: failedMock.statePath,
    logPath: failedMock.runLog("failed"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
    failSubstring: "pulls?state=all",
    failStderr: "HTTP 500: upstream unavailable",
  });
  assert.equal(failed.status, 1);
  assert.deepEqual(mutations(failed.calls), []);
  assert.match(failed.reports[0]?.error ?? "", /HTTP 500/);
  assert.deepEqual(failedMock.readState().refs, {});
  assert.deepEqual(failedMock.readState().pulls, {});
  assert.equal(
    failed.calls.filter((call) => call.path?.includes("pulls?state=all")).length,
    1,
    "one failed read is not retried in an unbounded loop inside the run",
  );

  const limitedMock = createMock(t, "t11-limited", [mockRepo]);
  const limited = runReconcile({
    statePath: limitedMock.statePath,
    logPath: limitedMock.runLog("limited"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
    failSubstring: "pulls?state=all",
    failStderr: "API rate limit exceeded",
  });
  assert.equal(limited.status, 0);
  assert.equal(limited.reports[0]?.error, "Rate limited; defer to next intake");
  assert.deepEqual(mutations(limited.calls), []);

  const readme = await workflow("readme-languages.yml");
  const apply = requireJob(readme, "reconcile").steps?.at(-1);
  assert.equal(apply?.if, "steps.scope.outputs.scan != 'false'");
  assert.equal(apply?.["continue-on-error"], undefined);
  const source = await readFile(".github/workflows/readme-languages.yml", "utf8");
  assert.doesNotMatch(source, /continue-on-error:\s*true/);
});

test("T12 single-product repositories keep native GitHub language output", async (t) => {
  const { repo, mockRepo } = await singleProductFixture(t);
  const mock = createMock(t, "t12", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("single"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(result.status, 0, result.stderr);
  const report = result.reports[0];
  assert.equal(report?.products, 1);
  assert.equal(report?.multiple, false);
  assert.equal(report?.skip, undefined);
  assert.deepEqual(report?.branches?.map((branch) => [branch.name, branch.decision[0]]), [
    ["main", "DEFAULT"],
  ]);
  assert.equal(report?.branches?.[0]?.files, undefined);
  assert.equal(report?.branches?.[0]?.pr, undefined);
  assert.deepEqual(mutations(result.calls), []);
});

test("T13 multi-product branches receive independent language composition updates", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, false);
  const mock = createMock(t, "t13", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("multi"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
  });
  assert.equal(result.status, 0, result.stderr);
  const branches = new Map(mockRepo.branches.map((branch) => [branch.name, branch.sha]));
  const mainSha = branches.get("main") ?? "";
  const customSha = branches.get("custom") ?? "";
  const trees = result.calls.filter(
    (call) => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/git/trees",
  );
  assert.equal(trees.length, 2);
  const seen = new Set<string>();
  for (const call of trees) {
    const body = call.body as {
      base_tree: string;
      tree: Array<{ path: string; content?: string }>;
    };
    const base = body.base_tree.replace(/^base-tree-/, "");
    const svg = body.tree.find((entry) => entry.path === asset)?.content ?? "";
    const readmeEntry = body.tree.find((entry) => entry.path === "README.md")?.content ?? "";
    if (base === mainSha.slice(0, 12)) {
      seen.add("main");
      assert.match(svg, /TypeScript/);
      assert.doesNotMatch(svg, /Python/);
      assert.match(readmeEntry, /Delta main/);
    } else if (base === customSha.slice(0, 12)) {
      seen.add("custom");
      assert.match(svg, /Python/);
      assert.doesNotMatch(svg, /TypeScript/);
      assert.match(readmeEntry, /Delta custom/);
    } else {
      assert.fail(`unexpected product branch base ${base}`);
    }
  }
  assert.deepEqual([...seen].sort(), ["custom", "main"]);
  const pullPosts = result.calls.filter(
    (call) => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/pulls",
  );
  assert.deepEqual(
    pullPosts.map((call) => (call.body as { base: string }).base).sort(),
    ["custom", "main"],
  );
  assert.equal(result.reports[0]?.products, 2);
});

test("T14 engine/dsh mirror branches never enter product language composition", async (t) => {
  assert.equal(preliminary("engine/dsh", "main")?.[0], "MIRROR");
  const { repo, mockRepo } = await multiProductFixture(t, false);
  const mock = createMock(t, "t14", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("mirror"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(result.status, 0, result.stderr);
  const report = result.reports[0];
  const mirror = report?.branches?.find((branch) => branch.name === "engine/dsh");
  assert.deepEqual(mirror?.decision, ["MIRROR", "upstream mirror ref"]);
  assert.equal(mirror?.files, undefined);
  assert.equal(mirror?.pr, undefined);
  assert.equal(report?.products, 2);
  for (const branch of report?.branches ?? []) {
    if (branch.name === "engine/dsh") continue;
    assert.ok(["DEFAULT", "PRODUCT"].includes(branch.decision[0]));
  }
  const pullPosts = result.calls.filter(
    (call) => call.type === "gh" && call.method === "POST" && call.path === "repos/fongap-labs/delta/pulls",
  );
  assert.equal(pullPosts.length, 2);
  assert.equal(
    pullPosts.some((call) => (call.body as { base: string }).base === "engine/dsh"),
    false,
  );
});

test("T14a CI-only DAH and DSH mirror are classified independently and never written", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, false);
  repo.orphan("engine/dah", {
    "README.md": "# DAH\n",
    "Cargo.toml": "[package]\nname='dah'\n",
    "src/main.rs": "fn main() {}\n",
  });
  mockRepo.branches.push({ name: "engine/dah", sha: repo.branchSha("engine/dah") });
  const mock = createMock(t, "t14a", [mockRepo]);
  const result = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("engines"),
    fixtures: { "fongap-labs/delta": repo.dir },
    scope: "delta",
    target: "fongap-labs/delta",
  });
  assert.equal(result.status, 0, result.stderr);
  const report = result.reports[0];
  const dsh = report?.branches?.find(branch => branch.name === "engine/dsh");
  const dah = report?.branches?.find(branch => branch.name === "engine/dah");
  assert.equal(dsh?.decision[0], "MIRROR");
  assert.equal(dah?.decision[0], "CI_ONLY");
  assert.equal(report?.skip, "engine status migration not yet accepted");
  assert.deepEqual(mutations(result.calls), []);
});

test("T15 dynamic CI badge refresh remains on its existing event and hourly fallback", async () => {
  const intake = await workflow("intake.yml");
  const badges = requireJob(intake, "readme-badges");
  assert.match(String(badges.if), /github.event_name != 'push'/);
  assert.match(String(badges.if), /needs.scope-intake.outputs.mode == 'general'/);
  assert.equal(badges.uses, "./.github/workflows/readme-badges.yml");
  assert.equal(badges.steps, undefined);
  const badgeWorkflow = await workflow("readme-badges.yml");
  const refresh = requireJob(badgeWorkflow, "refresh");
  assert.equal(refresh.steps?.some((step) => String(step.run).includes("governance/readme-badges/refresh-state.mjs")), true);
  assert.deepEqual((badgeWorkflow.on?.workflow_run as { workflows: string[]; types: string[] }), {
    workflows: ["自动 · CI 门禁验证"], types: ["completed"],
  });
  assert.ok(Object.hasOwn(badgeWorkflow.on ?? {}, "workflow_call"));
  assert.match(String(refresh.if), /workflow_run.event == 'push'/);
  assert.match(String(refresh.if), /workflow_run.head_repository.full_name == github.repository/);
  assert.match(String(refresh.if), /workflow_run.head_branch == github.event.repository.default_branch/);
  assert.match(String(refresh.if), /workflow_run.path == '.github\/workflows\/validate-ci.yml'/);
  const checkout = refresh.steps?.find((step) => String(step.uses).startsWith("actions/checkout@"));
  assert.equal(checkout?.with?.ref, "${{ github.event_name == 'workflow_run' && github.event.repository.default_branch || github.sha }}");
  assert.equal(badgeWorkflow.on?.push, undefined);
  assert.equal(intake.on?.workflow_run, undefined);
  assert.equal(checkout?.with?.["persist-credentials"], false);
  assert.equal(badges.needs, "scope-intake");
  const schedule = intake.on?.schedule as Array<{ cron: string }> | undefined;
  assert.ok(Array.isArray(schedule));
  const crons = schedule.map((item) => item.cron);
  assert.ok(crons.includes("17 * * * *"));
  assert.ok(intake.on?.repository_dispatch);
  const readmeSource = await readFile(".github/workflows/readme-languages.yml", "utf8");
  assert.doesNotMatch(readmeSource, /refresh-state\.mjs|readme-badges\/generate\.mjs/);
});

test("T16 other central events and governance jobs keep working after the trigger removal", async () => {
  const central = await workflow("central-ci-dispatch.yml");
  const dispatch = central.on?.repository_dispatch as { types?: string[] } | undefined;
  assert.deepEqual(dispatch?.types, [
    "run-central-ci",
    "run-central-ci-ref",
    "run-central-ci-merge-group",
  ]);
  const centralJobs = central.jobs ?? {};
  assert.equal(centralJobs["readme-languages"], undefined);
  for (const name of [
    "prepare",
    "native-private-pilot",
    "native-private-ref",
    "linux",
    "security",
    "windows",
    "finalize",
    "prepare-failure",
  ]) {
    assert.ok(centralJobs[name], `central job ${name} must remain`);
  }
  for (const job of Object.values(centralJobs)) {
    const needs = typeof job.needs === "string" ? [job.needs] : (job.needs ?? []);
    assert.equal(needs.includes("readme-languages"), false);
  }
  const intake = await workflow("intake.yml");
  const intakeDispatch = intake.on?.repository_dispatch as { types?: string[] } | undefined;
  assert.deepEqual(intakeDispatch?.types, ["run-intake", "run-state-recovery"]);
  for (const name of [
    "pull-requests",
    "main-ci",
    "main-writes",
    "task-sources",
    "task-schedules",
    "deploy-schedules",
    "security-scans",
    "state-recovery",
    "readme-badges",
    "readme-languages",
  ]) {
    assert.ok(requireJob(intake, name), `intake job ${name} must remain`);
  }
  const security = requireJob(intake, "security-scans");
  assert.equal(security.if, "github.event.schedule == '17 3 * * 1'");
  const recovery = requireJob(intake, "state-recovery");
  assert.match(String(recovery.if), /github.event_name == 'schedule' && github.event.schedule == '17 \* \* \* \*'/);
  assert.match(String(recovery.if), /github.event_name == 'repository_dispatch' && github.event.action == 'run-state-recovery'/);
  assert.match(String(recovery.if), /github.event_name == 'push' && needs.scope-intake.result == 'success' && needs.scope-intake.outputs.mode == 'general'/);
});

test("T17 cached language analysis is reused without refetching Git objects", async (t) => {
  const { repo, mockRepo } = await multiProductFixture(t, true);
  const mock = createMock(t, "t17", [mockRepo]);
  const fixtures = { "fongap-labs/delta": repo.dir };
  const cache = join(mock.root, "language-cache");
  const first = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("first"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
    cache,
  });
  assert.equal(first.status, 0, first.stderr);
  const firstFetch = first.calls.filter((call) => call.type === "git-fetch").length;
  assert.ok(firstFetch > 0, "first scan must fetch objects for classification");
  assert.ok(readdirSync(cache).length > 0);
  const second = runReconcile({
    statePath: mock.statePath,
    logPath: mock.runLog("second"),
    fixtures,
    scope: "delta",
    target: "fongap-labs/delta",
    cache,
  });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.calls.filter((call) => call.type === "git-fetch").length, 0);
  assert.deepEqual(mutations(second.calls), []);
});

test("T18 invalid manual input and archived or fork metadata are explicitly rejected", async (t) => {
  for (const input of [
    "",
    "   ",
    ".",
    "..",
    "other/delta",
    "fongap-labs/delta/extra",
    "https://github.com/fongap-labs/delta",
    "fongap-labs/delta\nrepository=other",
  ]) {
    assert.throws(() => manualSourceRepository(input, "fongap-labs"), /owner\/name/);
  }
  assert.equal(targetRepositoryMetadataError({ isArchived: true, isFork: false }), "Target repository is archived");
  assert.match(targetRepositoryMetadataError({ isArchived: false, isFork: true }) ?? "", /fork/);
  assert.match(targetRepositoryMetadataError({ isArchived: false, isFork: undefined }) ?? "", /fork/);
  assert.equal(targetRepositoryMetadataError({ isArchived: false, isFork: false }), null);
  const output = join(createMock(t, "t18", []).root, "invalid-output");
  const result = spawnSync(process.execPath, ["scripts/repository-policy.ts", "manual-source"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GITHUB_REPOSITORY: "fongap-labs/action-worker",
      GITHUB_REPOSITORY_OWNER: "fongap-labs",
      SOURCE_INPUT: "../escape",
      GITHUB_OUTPUT: output,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 64);
  assert.equal(existsSync(output), false);
});

test("T19 language reconciliation eligibility stays aligned with versioned pr grants", async () => {
  const rulesets = JSON.parse(
    await readFile("policies/rulesets.json", "utf8"),
  ) as { repositories: Record<string, unknown> };
  const access = JSON.parse(
    await readFile("policies/repository-access.json", "utf8"),
  ) as { grants: Record<string, string[]> };
  const managed = Object.keys(rulesets.repositories).sort();
  const granted = Object.entries(access.grants)
    .filter(([, capabilities]) => capabilities.includes("pr"))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(managed, granted);
});

test("engine status and language composition titles satisfy the authoritative release types", () => {
  const policy = JSON.parse(readFileSync("policies/release.json","utf8"));
  assert.equal(readmeMaintenanceTitle(true,policy),"chore(readme): refresh Delta engine status");
  assert.equal(readmeMaintenanceTitle(false,policy),"chore(readme): reconcile product language composition");
  for (const bad of [null,{}, {change_types:"chore"}, {change_types:["feat","fix"]}]) {
    assert.throws(() => readmeMaintenanceTitle(true,bad),/not allowed by central release policy/);
    assert.throws(() => readmeMaintenanceTitle(false,bad),/not allowed by central release policy/);
  }
});
