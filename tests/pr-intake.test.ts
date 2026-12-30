import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmptyLedger, createTaskRecord, stateShardForRepository, upsertTask, validateTaskIdentity } from "../scripts/state-ledger.ts";
import { GithubHttpError } from "../scripts/github-api.ts";
import {
  scanOpenPullRequests,
  reconcileRepositoryPrHistory,
  shouldRetryDependencyPublish,
  shouldRetryOperationalMerge,
} from "../scripts/intake-open-prs.ts";
import { prTitleFingerprint } from "../scripts/pr-title-fingerprint.ts";

import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const shaC = "cccccccccccccccccccccccccccccccccccccccc";

test("intake bounds dispatch bursts without reserving deferred heads", async () => {
  const repository = "fongap-labs/ai-gateway";
  const heads = Array.from({ length: 6 }, (_, index) => String(index + 1).repeat(40));
  const dispatched: number[] = [];
  const reserved: string[] = [];
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return heads.map((sha, index) => ({ number: index + 1, head: { sha } }));
        }
        if (path.endsWith("/status")) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, number) => { dispatched.push(number); },
    "fongap-labs/action-worker",
    undefined,
    async (_repository, sha) => { reserved.push(sha); }
  );
  assert.deepEqual(dispatched, [1, 2, 3, 4]);
  assert.deepEqual(reserved, heads.slice(0, 4));
  assert.equal(result.dispatched, 4);
  assert.equal(result.deferred_dispatches, 2);
});

test("intake counts existing governance before reserving new heads", async () => {
  const repository = "fongap-labs/ai-gateway";
  const control = "fongap-labs/action-worker";
  const heads = Array.from({ length: 6 }, (_, index) => String(index + 1).repeat(40));
  const dispatched: number[] = [];
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return heads.map((sha, index) => ({
            number: index + 1, head: { sha, ref: `feature/${index}` }, base: { ref: "main" },
          }));
        }
        if (path.includes("/commits/") && path.endsWith("/status")) {
          const pending = heads.slice(0, 3).some((sha) => path.includes(sha));
          return attestFixtureResponseForPath(path, { statuses: pending ? [{
            context: "PR Governance", state: "pending", updated_at: new Date().toISOString(),
            target_url: `https://github.com/${control}/actions/runs/55`,
          }] : [] });
        }
        if (path.endsWith("/runs/55")) return { status: "in_progress" };
        if (/\/pulls\/\d+$/.test(path)) return {};
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, number) => { dispatched.push(number); },
    control
  );
  assert.deepEqual(dispatched, [4]);
  assert.equal(result.in_flight, 3);
});

test("operational merge retries once only for the verified failed merge job", async () => {
  const repository = "fongap-labs/ai-gateway";
  const control = "fongap-labs/action-worker";
  const gate = { state: "success", run_id: 55, updated_at: "", description: "" };
  const status = (id: number) => ({
    context: "validate-merge", state: "success",
    target_url: `https://github.com/${control}/actions/runs/${id}`,
  });
  async function attempt(ids: number[], jobConclusion: string) {
    return shouldRetryOperationalMerge({
      async get(path: string): Promise<unknown> {
        if (path.endsWith("/runs/55")) return {
          id: 55, repository: { full_name: control }, path: ".github/workflows/handle-pr-dispatch.yml",
          event: "repository_dispatch", status: "completed", conclusion: "failure",
        };
        if (path.endsWith("/jobs?per_page=100")) return { jobs: [{
          name: "Automatic squash merge (operational)", status: "completed", conclusion: jobConclusion,
        }] };
        if (path.endsWith("/statuses?per_page=100")) {
          return attestFixtureResponseForPath(path, ids.map(status));
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    }, control, repository, shaA, "validate-merge", gate);
  }
  assert.equal(await attempt([55], "failure"), true);
  assert.equal(await attempt([55, 56], "failure"), false);
  assert.equal(await attempt([55], "success"), false);
  assert.equal(await attempt([56], "failure"), false);
});

test("central PR intake redispatches when the PR title no longer matches its successful verdict", async () => {
  const repository = "fongap-labs/ai-gateway";
  const controlRepository = "fongap-labs/action-worker";
  const priorTitle = "feat(example): add a feature";
  const currentTitle = "fix(example): repair a bug";
  const dispatched: number[] = [];
  const response = {
    statuses: ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
      context,
      state: "success",
      target_url: "https://github.com/" + controlRepository + "/actions/runs/55",
      description:
        context === "CI Evidence"
          ? "CI evidence passed"
          : "title-sha256=" + prTitleFingerprint(priorTitle) + " governance passed",
    })),
  };

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 42, title: currentTitle, head: { sha: shaA } }];
        }
        if (path.endsWith("/commits/" + shaA + "/status")) {
          return attestFixtureResponseForPath(path, response);
        }
        throw new Error("unexpected API path: " + path);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    controlRepository
  );

  assert.deepEqual(dispatched, [42]);
  assert.equal(result.dispatched, 1);
  assert.equal(result.already_processed, 0);
});

test("ordinary intake withholds managed branch transfers and status reservations", async () => {
  const repository = "fongap-labs/ai-gateway";
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        assert.match(path, /\/pulls\?/);
        return [
          { number: 1, head: { sha: shaA, ref: "next" }, base: { ref: "main" } },
          { number: 2, head: { sha: shaB, ref: "main" }, base: { ref: "next" } },
          { number: 3, head: { sha: shaC, ref: "feat/example" }, base: { ref: "next" } },
        ];
      },
    },
    async () => assert.fail("unexpected dispatch"),
    "fongap-labs/action-worker",
    async () => assert.fail("unexpected repair dispatch"),
    async () => assert.fail("unexpected status reservation")
  );
  assert.equal(result.blocked_unauthorized, 3);
  assert.equal(result.dispatched, 0);
});

test("central PR intake scans every managed repository independent of visibility", async () => {
  const responses = new Map<string, unknown>([
    [
      "repos/fongap-labs/app-source/pulls?state=open&per_page=100&page=1",
      [{ number: 11, head: { sha: shaA } }],
    ],
    [
      "repos/fongap-labs/ai-gateway/pulls?state=open&per_page=100&page=1",
      [
        { number: 12, head: { sha: shaB } },
        { number: 13, head: { sha: shaC } },
      ],
    ],
    [`repos/fongap-labs/app-source/commits/${shaA}/status`, { statuses: [] }],
    [
      `repos/fongap-labs/ai-gateway/commits/${shaB}/status`,
      {
        statuses: [
          {
            context: "PR Governance",
            state: "pending",
            target_url: "https://github.com/fongap-labs/action-worker/actions/runs/12",
          },
        ],
      },
    ],
    [
      "repos/fongap-labs/action-worker/actions/runs/12",
      {
        status: "in_progress",
      },
    ],
    [
      `repos/fongap-labs/ai-gateway/commits/${shaC}/status`,
      {
        statuses: [
          {
            context: "PR Governance",
            state: "failure",
            target_url: "https://github.com/fongap-labs/action-worker/actions/runs/13",
          },
          {
            context: "CI Evidence",
            state: "failure",
            target_url: "https://github.com/fongap-labs/action-worker/actions/runs/13",
          },
          {
            context: "validate-merge",
            state: "failure",
            target_url: "https://github.com/fongap-labs/action-worker/actions/runs/13",
          },
        ],
      },
    ],
  ]);

  const dispatched: Array<{ repository: string; pr: number; sha: string }> = [];
  const result = await scanOpenPullRequests(
    {
      "fongap-labs/app-source": ["pr"],
      "fongap-labs/ai-gateway": ["pr"],
    },
    {
      async get(path: string): Promise<unknown> {
        assert.equal(responses.has(path), true, `unexpected API path: ${path}`);
        return attestFixtureResponseForPath(path, responses.get(path));
      },
    },
    async (repository, pr, sha) => {
      dispatched.push({ repository, pr, sha });
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, [
    {
      repository: "fongap-labs/app-source",
      pr: 11,
      sha: shaA,
    },
  ]);
  assert.deepEqual(result, {
    repositories: 2,
    open_pull_requests: 3,
    dispatched: 1,
    repair_dispatched: 0,
    repair_blocked: 0,
    in_flight: 1,
    already_processed: 1,
    blocked_unauthorized: 0,
  });
});

test("central PR intake re-dispatches incomplete non-pending state", async () => {
  const repository = "fongap-labs/ai-gateway";
  const sha = shaA;
  const dispatched: number[] = [];

  await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 5, head: { sha } }];
        }
        return {
          statuses: [
            {
              context: "CI Evidence",
              state: "success",
              target_url: "https://github.com/fongap-labs/action-worker/actions/runs/5",
            },
          ],
        };
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, [5]);
});

test("central PR intake ignores business-repository pending statuses", async () => {
  const repository = "fongap-labs/ai-gateway";
  const dispatched: number[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 9, head: { sha: shaA } }];
        }
        return {
          statuses: [
            {
              context: "PR Governance",
              state: "pending",
              target_url: "https://github.com/fongap-labs/ai-gateway/actions/runs/99",
            },
          ],
        };
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, [9]);
  assert.equal(result.in_flight, 0);
  assert.equal(result.dispatched, 1);
});

test("central PR intake excludes the control repository without hardcoded names", async () => {
  const controlRepository = "fongap-labs/delta-suite";
  const businessRepository = "fongap-labs/app-source";
  const dispatched: string[] = [];

  const result = await scanOpenPullRequests(
    {
      [controlRepository]: ["pr"],
      [businessRepository]: ["pr"],
    },
    {
      async get(path: string): Promise<unknown> {
        assert.doesNotMatch(path, /fongap-labs\/delta-suite/);
        if (path.includes("/pulls?")) {
          return [{ number: 3, head: { sha: shaA } }];
        }
        return { statuses: [] };
      },
    },
    async (repository) => {
      dispatched.push(repository);
    },
    controlRepository
  );

  assert.deepEqual(dispatched, [businessRepository]);
  assert.equal(result.repositories, 1);
  assert.equal(result.open_pull_requests, 1);
});

function stalePendingStatuses(runId: number) {
  const targetUrl = `https://github.com/fongap-labs/action-worker/actions/runs/${runId}`;
  return {
    statuses: ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
      context,
      state: "pending",
      target_url: targetUrl,
    })),
  };
}

test("central PR intake retries stale pending control-plane runs that ended without a verdict", async () => {
  const repository = "fongap-labs/ai-gateway";
  const dispatched: number[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 17, head: { sha: shaA } }];
        }
        if (path.endsWith("/status")) {
          return attestFixtureResponseForPath(path, stalePendingStatuses(44));
        }
        if (path === "repos/fongap-labs/action-worker/actions/runs/44") {
          return { status: "completed", conclusion: "failure" };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, [17]);
  assert.equal(result.in_flight, 0);
  assert.equal(result.dispatched, 1);
});

test("central PR intake does not re-dispatch a head whose pending run was cancelled", async () => {
  const repository = "fongap-labs/ai-gateway";
  const dispatched: number[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 17, head: { sha: shaA } }];
        }
        if (path.endsWith("/status")) {
          return attestFixtureResponseForPath(path, stalePendingStatuses(44));
        }
        if (path === "repos/fongap-labs/action-worker/actions/runs/44") {
          return {
            status: "completed",
            conclusion: "cancelled",
            path: ".github/workflows/handle-pr-dispatch.yml",
          };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, []);
  assert.equal(result.in_flight, 0);
  assert.equal(result.dispatched, 0);
  assert.equal(result.already_processed, 1);
});

test("central PR intake retries a reservation whose intake run was cancelled", async () => {
  // The reservation names the intake run that wrote it. A cancelled intake run never dispatched
  // anything, so its reservation must expire and be retried as before.
  const repository = "fongap-labs/ai-gateway";
  const dispatched: number[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 17, head: { sha: shaA } }];
        }
        if (path.endsWith("/status")) {
          return attestFixtureResponseForPath(path, stalePendingStatuses(45));
        }
        if (path === "repos/fongap-labs/action-worker/actions/runs/45") {
          return {
            status: "completed",
            conclusion: "cancelled",
            path: ".github/workflows/intake.yml",
          };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, [17]);
  assert.equal(result.dispatched, 1);
  assert.equal(result.already_processed, 0);
});

test("central PR intake honors a recent queued reservation after the intake run completes", async () => {
  const repository = "fongap-labs/ai-gateway";
  const dispatched: number[] = [];
  const updatedAt = new Date().toISOString();

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 18, head: { sha: shaA } }];
        }
        if (path.endsWith("/status")) {
          return attestFixtureResponseForPath(path, {
            statuses: [
              {
                context: "PR Governance",
                state: "pending",
                updated_at: updatedAt,
                target_url: "https://github.com/fongap-labs/action-worker/actions/runs/45",
              },
            ],
          });
        }
        if (path === "repos/fongap-labs/action-worker/actions/runs/45") {
          return { status: "completed", conclusion: "success" };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, []);
  assert.equal(result.in_flight, 1);
  assert.equal(result.dispatched, 0);
});

test("central PR intake reserves governance before dispatch", async () => {
  const repository = "fongap-labs/ai-gateway";
  const events: string[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 19, head: { sha: shaA } }];
        }
        if (path.endsWith("/status")) {
          return { statuses: [] };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      events.push(`dispatch:${pr}`);
    },
    "fongap-labs/action-worker",
    undefined,
    async (_repository, sha, context) => {
      events.push(`reserve:${context}:${sha}`);
    }
  );

  assert.deepEqual(events, [`reserve:PR Governance:${shaA}`, "dispatch:19"]);
  assert.equal(result.dispatched, 1);
});

test("ordinary stable intake skips the approved-bootstrap probe", async () => {
  const repository = "fongap-labs/ai-gateway";
  const reads: string[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        reads.push(path);
        if (path.includes("/pulls?")) {
          return [
            { number: 41, head: { sha: shaA, ref: "fix/example" }, base: { ref: "main" } },
          ];
        }
        if (path.endsWith(`/commits/${shaA}/status`)) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async () => {},
    "fongap-labs/action-worker"
  );

  assert.equal(result.dispatched, 1);
  // The ordinary stable target needs no API read, so bridge-bootstrap evidence
  // (base bridge contents, PR detail, combined commit) must not be fetched.
  assert.equal(
    reads.some(
      (path) =>
        path.includes("notify-action-worker.yml") || path.includes("/git/commits/")
    ),
    false,
    reads.join("\n")
  );
});

test("central PR intake re-dispatches completed failures from an older control revision", async () => {
  const repository = "fongap-labs/ai-gateway";
  const controlRepository = "fongap-labs/action-worker";
  const currentControlSha = shaC;
  const runPath = `repos/${controlRepository}/actions/runs/51`;
  const dispatched: number[] = [];
  let runReads = 0;

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 31, author_association: "MEMBER", head: { sha: shaA } }];
        }
        if (path.endsWith(`/commits/${shaA}/status`)) {
          return attestFixtureResponseForPath(path, {
            statuses: ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
              context,
              state: "failure",
              target_url: `https://github.com/${controlRepository}/actions/runs/51`,
            })),
          });
        }
        if (path === runPath) {
          runReads += 1;
          return {
            id: 51,
            repository: { full_name: controlRepository },
            path: ".github/workflows/handle-pr-dispatch.yml",
            event: "repository_dispatch",
            head_branch: "main",
            head_sha: shaB,
            status: "completed",
            conclusion: "failure",
          };
        }
        if (path === `repos/${controlRepository}/compare/${shaB}...${shaC}`) {
          return { status: "ahead", files: [{ filename: "scripts/ci-evidence.ts" }] };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    controlRepository,
    undefined,
    undefined,
    "",
    undefined,
    currentControlSha
  );

  assert.deepEqual(dispatched, [31]);
  assert.equal(runReads, 1);
  assert.equal(result.dispatched, 1);
  assert.equal(result.already_processed, 0);
});

test("central PR intake keeps a failed verdict from the current control revision processed", async () => {
  const repository = "fongap-labs/ai-gateway";
  const controlRepository = "fongap-labs/action-worker";
  const currentControlSha = shaC;
  const runPath = `repos/${controlRepository}/actions/runs/52`;
  const dispatched: number[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 32, author_association: "MEMBER", head: { sha: shaA } }];
        }
        if (path.endsWith(`/commits/${shaA}/status`)) {
          return attestFixtureResponseForPath(path, {
            statuses: ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
              context,
              state: "failure",
              target_url: `https://github.com/${controlRepository}/actions/runs/52`,
            })),
          });
        }
        if (path === runPath) {
          return {
            id: 52,
            repository: { full_name: controlRepository },
            path: ".github/workflows/handle-pr-dispatch.yml",
            event: "repository_dispatch",
            head_branch: "main",
            head_sha: currentControlSha,
            status: "completed",
            conclusion: "failure",
          };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    controlRepository,
    undefined,
    undefined,
    "",
    undefined,
    currentControlSha
  );

  assert.deepEqual(dispatched, []);
  assert.equal(result.dispatched, 0);
  assert.equal(result.already_processed, 1);
});

test("central PR intake routes matching source-owned dependency repair before governance", async () => {
  const repository = "fongap-labs/ai-gateway";
  const baseSha = shaB;
  const repairManifest = {
    schema_version: "1",
    repairs: [
      {
        id: "uv-lock",
        adapter: "uv-lock",
        runner_profile: "linux-standard",
        trusted_actor: "dependabot[bot]",
        trigger_paths: ["pyproject.toml"],
        output_paths: ["uv.lock"],
        tool_version: "0.12.3",
        head_prefix: "dependabot/",
        working_directory: ".",
      },
    ],
  };
  const governance: number[] = [];
  const repairs: number[] = [];
  const reservations: string[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [{ number: 21, head: { sha: shaA } }];
        }
        if (path.endsWith(`/commits/${shaA}/status`)) {
          return { statuses: [] };
        }
        if (path.endsWith("/pulls/21")) {
          return {
            state: "open",
            user: { login: "dependabot[bot]" },
            head: {
              sha: shaA,
              ref: "dependabot/pip/example-1.2.3",
              repo: { full_name: repository },
            },
            base: { sha: baseSha },
          };
        }
        if (path.includes("/pulls/21/files")) {
          return [{ filename: "pyproject.toml" }];
        }
        if (path === `repos/${repository}/contents/.github/dependency-repair.json?ref=${baseSha}`) {
          return {
            encoding: "base64",
            content: Buffer.from(JSON.stringify(repairManifest), "utf8").toString("base64"),
          };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      governance.push(pr);
    },
    "fongap-labs/action-worker",
    async (_repository, pr) => {
      repairs.push(pr);
    },
    async (_repository, sha, context) => {
      reservations.push(`${context}:${sha}`);
    }
  );

  assert.deepEqual(governance, []);
  assert.deepEqual(repairs, [21]);
  assert.deepEqual(reservations, [`Dependency Repair:${shaA}`]);
  assert.equal(result.dispatched, 0);
  assert.equal(result.repair_dispatched, 1);
  assert.equal(result.repair_blocked, 0);
});

test("dependency publication retries only a failed scope step after a new trusted control revision", async () => {
  const controlRepository = "fongap-labs/action-worker";
  const repair = { state: "failure", run_id: 55, updated_at: "", description: "" };
  const run = {
    id: 55,
    repository: { full_name: controlRepository },
    head_branch: "main",
    event: "repository_dispatch",
    path: ".github/workflows/dependency-repair-dispatch.yml",
    status: "completed",
    conclusion: "failure",
    head_sha: shaA,
  };
  const scopeStep = {
    name: "Resolve dependency repair publish scope",
    status: "completed",
    conclusion: "failure",
  };
  for (const [head, step, expected] of [
    [shaB, scopeStep.name, true],
    [shaA, scopeStep.name, false],
    [shaB, "Revalidate and publish generated outputs", false],
  ] as const) {
    const reader = {
      async get(path: string): Promise<unknown> {
        if (path.endsWith("/runs/55")) return run;
        if (path.endsWith("/branches/main")) return { commit: { sha: head } };
        if (path.endsWith("/jobs?per_page=100")) {
          return {
            jobs: [
              {
                name: "Publish dependency repair",
                status: "completed",
                conclusion: "failure",
                steps: [{ ...scopeStep, name: step }],
              },
            ],
          };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    };
    assert.equal(await shouldRetryDependencyPublish(repair, reader, controlRepository), expected);
  }
});

test("completed public main failures still admit one previously undispatched dependency repair", async () => {
  const repository = "fongap-labs/mcp-hub";
  const publicRepo = { full_name: repository, private: false, visibility: "public" };
  const pull = {
    number: 122,
    state: "open",
    user: { login: "fongap" },
    head: { sha: shaA, ref: "fix/npm-lock-bootstrap", repo: publicRepo },
    base: { sha: shaB, ref: "main", repo: publicRepo },
  };
  const manifest = {
    schema_version: "1",
    repairs: [
      {
        id: "npm-lock",
        adapter: "npm-lock",
        runner_profile: "linux-standard",
        trusted_actor: "fongap",
        trigger_paths: ["package.json"],
        output_paths: ["package-lock.json"],
        tool_version: "central",
        head_prefix: "fix/npm-lock-",
        working_directory: ".",
      },
    ],
  };
  const statuses = ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
    context,
    state: "failure",
    target_url: "https://github.com/fongap-labs/action-worker/actions/runs/55",
  }));
  const repairs: number[] = [];
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) return [pull];
        if (path.endsWith("/branches/main")) {
          return { name: "main", commit: { sha: shaB, commit: { tree: { sha: shaC } } } };
        }
        if (path.endsWith("/branches/dev")) throw new GithubHttpError(404);
        if (path.endsWith(`/commits/${shaA}/status`)) {
          return attestFixtureResponseForPath(path, { statuses });
        }
        if (path.endsWith("/pulls/122")) return pull;
        if (path.includes("/pulls/122/files")) return [{ filename: "package.json" }];
        if (path.includes("/contents/.github/dependency-repair.json?ref=")) {
          return {
            encoding: "base64",
            content: Buffer.from(JSON.stringify(manifest), "utf8").toString("base64"),
          };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async () => assert.fail("unexpected governance dispatch"),
    "fongap-labs/action-worker",
    async (_repository, pr) => {
      repairs.push(pr);
    }
  );
  assert.deepEqual(repairs, [122]);
  assert.equal(result.repair_dispatched, 1);
});

test("central PR intake leaves unauthorized heads blocked without reading PR reviews", async () => {
  const repository = "fongap-labs/ai-gateway";
  const rejected = {
    context: "PR Governance",
    state: "failure",
    description: "Action Worker PR governance failed",
    target_url: "https://github.com/fongap-labs/action-worker/actions/runs/31",
  };
  const pull = (number: number, sha: string) => ({
    number,
    author_association: "NONE",
    user: { login: "dependabot[bot]", type: "Bot" },
    head: { sha, repo: { full_name: repository } },
    base: { repo: { full_name: repository, private: true } },
  });
  const responses = new Map<string, unknown>([
    [`repos/${repository}/pulls?state=open&per_page=100&page=1`, [pull(41, shaA), pull(42, shaB)]],
    [`repos/${repository}/commits/${shaA}/status`, { statuses: [rejected] }],
    [`repos/${repository}/commits/${shaB}/status`, { statuses: [rejected] }],
  ]);

  const dispatched: number[] = [];
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        assert.equal(responses.has(path), true, `unexpected API path: ${path}`);
        return attestFixtureResponseForPath(path, responses.get(path));
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    "fongap-labs/action-worker"
  );

  assert.deepEqual(dispatched, []);
  assert.equal(result.blocked_unauthorized, 2);
  assert.equal(result.dispatched, 0);
});

test("central intake retries a signed CI-green PR only when its same-repository branch is behind", async () => {
  const repository = "fongap-labs/external-vault";
  const statuses = ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
    context,
    state: "success",
    target_url: "https://github.com/fongap-labs/action-worker/actions/runs/123",
  }));

  async function scan(mergeState: string, headRepository = repository, baseShaValue = "") {
    const dispatched: number[] = [];
    const result = await scanOpenPullRequests(
      { [repository]: ["pr"] },
      {
        async get(path: string): Promise<unknown> {
          if (path.includes("/pulls?")) return [{ number: 173, draft: false, head: { sha: shaA } }];
          if (path.endsWith(`/commits/${shaA}/status`)) {
            return attestFixtureResponseForPath(path, { statuses });
          }
          if (path.endsWith("/pulls/173")) {
            return {
              number: 173,
              state: "open",
              draft: false,
              mergeable_state: mergeState,
              head: { sha: shaA, repo: { full_name: headRepository } },
              base: { sha: baseShaValue, ref: "main", repo: { full_name: repository } },
            };
          }
          if (path.endsWith(`/compare/${shaB}...${shaA}`)) return {
            status: "diverged", base_commit: { sha: shaB }, merge_base_commit: { sha: shaC },
          };
          if (path.endsWith("/runs/123")) return { id: 123, status: "completed", conclusion: "success" };
          throw new Error(`unexpected API path: ${path}`);
        },
      },
      async (_repo, pr) => {
        dispatched.push(pr);
      },
      "fongap-labs/action-worker"
    );
    return { result, dispatched };
  }

  const behind = await scan("behind");
  assert.deepEqual(behind.dispatched, [173]);
  assert.equal(behind.result.dispatched, 1);
  assert.equal(behind.result.already_processed, 0);

  const cleanButOutdated = await scan("clean", repository, shaB);
  assert.deepEqual(cleanButOutdated.dispatched, [173]);
  assert.equal(cleanButOutdated.result.dispatched, 1);

  for (const [mergeState, headRepository] of [
    ["clean", repository],
    ["dirty", repository],
    ["behind", "someone/fork"],
  ]) {
    const attempt = await scan(mergeState!, headRepository!);
    assert.deepEqual(attempt.dispatched, []);
    assert.equal(attempt.result.already_processed, 1);
  }
});

test("repository-dispatch intake reads only the authorized wake-up target", async () => {
  const alpha = "fongap-labs/internal-vault";
  const beta = "fongap-labs/external-vault";
  const fetched: string[] = [];
  const result = await scanOpenPullRequests(
    { [alpha]: ["pr"], [beta]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        fetched.push(path);
        if (path === `repos/${alpha}/pulls?state=open&per_page=100&page=1`) return [];
        throw new Error(`Unrelated repository was scanned: ${path}`);
      },
    },
    async () => {
      throw new Error("No PR should dispatch");
    },
    "fongap-labs/action-worker",
    undefined,
    undefined,
    alpha
  );
  assert.deepEqual(fetched, [`repos/${alpha}/pulls?state=open&per_page=100&page=1`]);
  assert.equal(result.repositories, 1);
});

test("private terminal CI failure is blocked without another reservation or dispatch", async () => {
  const repository = "fongap-labs/app-private";
  const controlRepository = "fongap-labs/action-worker";
  const result = await scanOpenPullRequests({ [repository]: ["pr"] }, {
    async get(path) {
      if (path.includes("/pulls?")) return [{ number: 42, title: "fix: example", author_association: "MEMBER",
        head: { sha: shaA, ref: "fix/example", repo: { full_name: repository } },
        base: { sha: shaB, ref: "main", repo: { full_name: repository, private: true } } }];
      if (path.endsWith("/status")) return attestFixtureResponseForPath(path, { statuses: [
        { context: "CI Evidence", state: "failure", target_url: `https://github.com/${controlRepository}/actions/runs/55` },
        { context: "PR Governance", state: "failure", target_url: `https://github.com/${controlRepository}/actions/runs/56` },
        { context: "validate-merge", state: "failure", target_url: `https://github.com/${controlRepository}/actions/runs/56` },
      ] });
      throw new Error(`unexpected read: ${path}`);
    }
  }, async () => { throw new Error("must not dispatch"); }, controlRepository,
  undefined, async () => { throw new Error("must not reserve"); }, "", undefined, shaC);
  assert.equal(result.blocked_ci_evidence, 1);
  assert.equal(result.dispatched, 0);
});

test("historical intake reuses state transport and performs exact read-only PR checks without inferring historical success", async () => {
  const repository = "fongap-labs/ai-gateway";
  const id = 1810;
  const shard = stateShardForRepository(id);
  const old = createTaskRecord(validateTaskIdentity({
    repository_id: id, target_ref: "refs/heads/main", pr_number: 99, merge_group_id: null,
    head_sha: shaA, effective_merge_sha: shaA, workflow_version: "old",
    policy_digest: "old", execution_scope: "pr-governance"
  }), "2026-01-01T00:00:00Z");
  let ledger = upsertTask(createEmptyLedger(shard, "2026-01-01T00:00:00Z"), old);
  const calls: string[] = [];
  const fixture = {
    async read(key: string) { assert.equal(key, shard); return { document: ledger, version: "v", path: "ledger" }; },
    async update(key: string, mutate: (record: typeof ledger | null, now: Date) => typeof ledger) {
      assert.equal(key, shard); ledger = mutate(ledger, new Date());
      return { document: ledger, version: "v2", retries: 0, written: true };
    }
  };
  const result = await reconcileRepositoryPrHistory({ async get(path) {
    calls.push(path);
    if (path === `repos/${repository}`) return { id, full_name: repository, archived: false };
    if (path.endsWith("/pulls/99")) return { number: 99, state: "closed", merged: true, title: "fix: example",
      base: { ref: "main", sha: shaB, repo: { id, full_name: repository } }, head: { sha: shaA } };
    throw new Error("unexpected read");
  } }, fixture, repository, [], 2);
  assert.deepEqual(calls, [`repos/${repository}`, `repos/${repository}/pulls/99`]);
  assert.deepEqual(result, { checked: 1, retired: 1, unverified: 0 });
  assert.equal(ledger.tasks[old.task_id]?.state, "Superseded");
});

test("managed DSH draft waits for native validation without ordinary dispatch or reservation", async () => {
  const repository = "fongap-labs/delta";
  const control = "fongap-labs/action-worker";
  const dispatched: number[] = [];
  const reserved: string[] = [];
  const branch = "automation/dsh-upgrade-0.4.0-rc.2-29eacede0b60";
  const makePull = (number: number, draft: boolean, ref: string, login = "fongap-ops[bot]", headRepo = repository) => ({
    number, draft, state: "open", title: "fix(deps): update runtime", author_association: "CONTRIBUTOR",
    user: { login, type: "Bot" },
    head: { sha: String(number).repeat(40), ref, repo: { full_name: headRepo } },
    base: { ref: "main", sha: shaA, repo: { full_name: repository, private: false } },
  });
  const pulls = [
    makePull(1, true, branch),
    makePull(2, false, branch),
    makePull(3, true, "feature/ordinary-draft"),
    makePull(4, true, branch, "another[bot]"),
    makePull(5, true, branch, "fongap-ops[bot]", "external/delta"),
  ];
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) return pulls;
        if (path.endsWith("/status")) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repo, number) => { dispatched.push(number); },
    control,
    undefined,
    async (_repo, sha) => { reserved.push(sha); }
  );
  assert.deepEqual(dispatched, [2, 3, 4, 5]);
  assert.deepEqual(reserved, [2, 3, 4, 5].map(n => String(n).repeat(40)));
  assert.equal(result.waiting_dsh_native_validation, 1);
});
