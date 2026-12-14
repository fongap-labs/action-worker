import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GithubHttpError } from "../scripts/github-api.ts";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";
import {
  scanOpenPullRequests,
  shouldResumeDevMerge,
  shouldRetryDependencyPublish,
} from "../scripts/intake-open-prs.ts";
import { prTitleFingerprint } from "../scripts/pr-title-fingerprint.ts";

import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const shaC = "cccccccccccccccccccccccccccccccccccccccc";

test("central PR intake redispatches when the PR title no longer matches its successful verdict", async () => {
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
  const result = await scanOpenPullRequests(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        assert.match(path, /\/pulls\?/);
        return [
          { number: 1, head: { sha: shaA, ref: "dev" }, base: { ref: "main" } },
          { number: 2, head: { sha: shaB, ref: "main" }, base: { ref: "dev" } },
          { number: 3, head: { sha: shaC, ref: "feat/example" }, base: { ref: "dev" } },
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
      "repos/fongap-labs/public-one/pulls?state=open&per_page=100&page=1",
      [{ number: 11, head: { sha: shaA } }],
    ],
    [
      "repos/fongap-labs/private-one/pulls?state=open&per_page=100&page=1",
      [
        { number: 12, head: { sha: shaB } },
        { number: 13, head: { sha: shaC } },
      ],
    ],
    [`repos/fongap-labs/public-one/commits/${shaA}/status`, { statuses: [] }],
    [
      `repos/fongap-labs/private-one/commits/${shaB}/status`,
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
      `repos/fongap-labs/private-one/commits/${shaC}/status`,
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
      "fongap-labs/public-one": ["pr"],
      "fongap-labs/private-one": ["pr"],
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
      repository: "fongap-labs/public-one",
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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
              target_url: "https://github.com/fongap-labs/example/actions/runs/99",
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
  const controlRepository = "fongap-labs/control";
  const businessRepository = "fongap-labs/business";
  const dispatched: string[] = [];

  const result = await scanOpenPullRequests(
    {
      [controlRepository]: ["pr"],
      [businessRepository]: ["pr"],
    },
    {
      async get(path: string): Promise<unknown> {
        assert.doesNotMatch(path, /fongap-labs\/control/);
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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

test("central PR intake re-dispatches completed failures from an older control revision", async () => {
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/example";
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
  const repository = "fongap-labs/private-one";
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

  async function scan(mergeState: string, headRepository = repository) {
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
              base: { ref: "main", repo: { full_name: repository } },
            };
          }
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
  const alpha = "fongap-labs/alpha";
  const beta = "fongap-labs/beta";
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

test("intake routes trusted dev PRs only when a private base has its approved caller", async () => {
  const repository = "fongap-labs/example";
  const control = "fongap-labs/action-worker";
  const dispatched: unknown[] = [];
  const reserved: string[] = [];
  const base = { ref: "dev", repo: { full_name: repository, private: false } };
  const head = { ref: "feat/dev-task", sha: shaA, repo: { full_name: repository } };
  const privateBase = { ...base, sha: shaB, repo: { ...base.repo, private: true } };
  const privateHead = { ...head, sha: shaC };
  const anotherHead = "d".repeat(40);
  let callerReads = 0;
  const callerPath = ".github/workflows/private-source-ci.yml";
  const callerContent = readFileSync("templates/bridge/private-source-ci.yml", "utf8");
  const result = await scanOpenPullRequests(
    { [repository]: ["pr", "dev"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) {
          return [
            { number: 1, author_association: "MEMBER", base, head },
            { number: 2, author_association: "MEMBER", base, head: { ...head, ref: "main" } },
            {
              number: 3,
              author_association: "MEMBER",
              base: { ...base, repo: { ...base.repo, private: true } },
              head,
            },
            { number: 4, author_association: "MEMBER", base: privateBase, head: privateHead },
            {
              number: 5,
              author_association: "MEMBER",
              base: privateBase,
              head: { ...privateHead, sha: anotherHead },
            },
          ];
        }
        if (path === `repos/${repository}/contents/${callerPath}?ref=${shaB}`) {
          callerReads += 1;
          return {
            path: callerPath,
            type: "file",
            encoding: "base64",
            content: Buffer.from(callerContent).toString("base64"),
          };
        }
        assert.ok(
          [
            `repos/${repository}/commits/${shaA}/status`,
            `repos/${repository}/commits/${shaC}/status`,
            `repos/${repository}/commits/${anotherHead}/status`,
          ].includes(path)
        );
        return attestFixtureResponseForPath(path, {
          statuses: ["PR Governance", "CI Evidence", "validate-merge"].map((context) => ({
            context,
            state: "success",
            target_url: `https://github.com/${control}/actions/runs/55`,
          })),
        });
      },
    },
    async (...args) => {
      dispatched.push(args);
    },
    control,
    async () => assert.fail("unexpected repair dispatch"),
    async (_repo, _sha, context) => {
      reserved.push(context);
    }
  );
  assert.deepEqual(dispatched, [
    [repository, 1, shaA, "dev"],
    [repository, 4, shaC, "dev"],
    [repository, 5, anotherHead, "dev"],
  ]);
  assert.deepEqual(reserved, ["Dev PR Governance", "Dev PR Governance", "Dev PR Governance"]);
  assert.equal(callerReads, 1);
  assert.equal(result.dispatched, 3);
  assert.equal(result.blocked_unauthorized, 2);
});

test("dev intake preserves revalidation of failures from an older control revision", async () => {
  const repository = "fongap-labs/example";
  const control = "fongap-labs/action-worker";
  const statusPath = `repos/${repository}/commits/${shaA}/status`;
  const governanceRunPath = `repos/${control}/actions/runs/55`;
  const evidenceRunPath = `repos/${control}/actions/runs/56`;
  const pull = {
    number: 8,
    author_association: "MEMBER",
    base: { ref: "dev", sha: shaB, repo: { full_name: repository, private: false } },
    head: { ref: "fix/task", sha: shaA, repo: { full_name: repository } },
  };
  const failed = {
    statuses: [
      {
        context: "Dev PR Governance",
        state: "failure",
        target_url: `https://github.com/${control}/actions/runs/55`,
      },
      {
        context: "Dev CI Evidence",
        state: "failure",
        target_url: `https://github.com/${control}/actions/runs/56`,
      },
      {
        context: "validate-merge-dev",
        state: "failure",
        target_url: `https://github.com/${control}/actions/runs/55`,
      },
    ],
  };
  const run = (id: number, path: string) => ({
    id,
    repository: { full_name: control },
    path,
    event: "repository_dispatch",
    head_branch: "main",
    head_sha: shaB,
    status: "completed",
    conclusion: "failure",
  });
  const dispatched: number[] = [];
  const reserved: string[] = [];

  const result = await scanOpenPullRequests(
    { [repository]: ["pr", "dev"] },
    {
      async get(path: string): Promise<unknown> {
        if (path.includes("/pulls?")) return [pull];
        if (path === statusPath) return attestFixtureResponseForPath(path, failed);
        if (path === governanceRunPath) {
          return run(55, ".github/workflows/handle-pr-dispatch.yml");
        }
        if (path === evidenceRunPath) {
          return run(56, ".github/workflows/central-ci-dispatch.yml");
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (_repository, pr) => {
      dispatched.push(pr);
    },
    control,
    undefined,
    async (_repository, _sha, context) => {
      reserved.push(context);
    },
    "",
    undefined,
    shaC
  );

  assert.deepEqual(dispatched, [8]);
  assert.deepEqual(reserved, ["Dev PR Governance"]);
  assert.equal(result.dispatched, 1);
  assert.equal(result.already_processed, 0);
});

test("dev intake retries only an attested old central CI dispatch failure", async () => {
  const repository = "fongap-labs/example";
  const control = "fongap-labs/action-worker";
  const prefix = `repos/${repository}`;
  const controlPrefix = `repos/${control}`;
  const statusPath = `${prefix}/commits/${shaA}/status`;
  const runPath = `${controlPrefix}/actions/runs/55`;
  const branchPath = `${controlPrefix}/branches/main`;
  const jobsPath = `${runPath}/jobs?per_page=100`;
  const callerPath = ".github/workflows/private-source-ci.yml";
  const caller = {
    path: callerPath,
    type: "file",
    encoding: "base64",
    content: Buffer.from(readFileSync("templates/bridge/private-source-ci.yml", "utf8")).toString(
      "base64"
    ),
  };
  const pull = {
    number: 7,
    author_association: "MEMBER",
    base: { ref: "dev", sha: shaB, repo: { full_name: repository, private: true } },
    head: { ref: "fix/task", sha: shaA, repo: { full_name: repository } },
  };
  const failed = {
    statuses: ["Dev PR Governance", "validate-merge-dev"].map((context) => ({
      context,
      state: "failure",
      target_url: `https://github.com/${control}/actions/runs/55`,
    })),
  };
  const run = {
    id: 55,
    repository: { full_name: control },
    path: ".github/workflows/handle-pr-dispatch.yml",
    head_branch: "main",
    head_sha: shaB,
    status: "completed",
    conclusion: "failure",
  };
  const failedJob = {
    name: "PR Governance",
    status: "completed",
    conclusion: "failure",
    steps: [{ name: "Dispatch centralized CI", status: "completed", conclusion: "failure" }],
  };
  const responses = new Map<string, unknown>([
    [`${prefix}/pulls?state=open&per_page=100&page=1`, [pull]],
    [`${prefix}/contents/${callerPath}?ref=${shaB}`, caller],
    [statusPath, failed],
    [runPath, run],
    [branchPath, { commit: { sha: shaC } }],
    [jobsPath, { jobs: [failedJob] }],
  ]);
  const events: string[] = [];
  const scan = () =>
    scanOpenPullRequests(
      { [repository]: ["pr", "dev"] },
      {
        async get(path: string): Promise<unknown> {
          assert.ok(responses.has(path), path);
          return attestFixtureResponseForPath(path, responses.get(path));
        },
      },
      async (_repository, pr, sha, branch) => {
        events.push(`dispatch:${pr}:${sha}:${branch}`);
      },
      control,
      undefined,
      async (_repository, _sha, context) => {
        events.push(`reserve:${context}`);
      }
    );
  assert.equal((await scan()).dispatched, 1);
  assert.deepEqual(events, ["reserve:Dev PR Governance", `dispatch:7:${shaA}:dev`]);
  events.length = 0;
  responses.set(branchPath, { commit: { sha: shaB } });
  assert.equal((await scan()).already_processed, 1);
  responses.set(branchPath, { commit: { sha: shaC } });
  responses.set(jobsPath, {
    jobs: [
      {
        ...failedJob,
        steps: [{ name: "Validate security gate", status: "completed", conclusion: "failure" }],
      },
    ],
  });
  assert.equal((await scan()).already_processed, 1);
  responses.set(jobsPath, { jobs: [failedJob] });
  responses.set(runPath, { ...run, head_branch: "dev" });
  assert.equal((await scan()).already_processed, 1);
  responses.set(runPath, run);
  responses.set(statusPath, {
    statuses: [
      failed.statuses[0],
      { ...failed.statuses[1], target_url: `https://github.com/${control}/actions/runs/56` },
    ],
  });
  assert.equal((await scan()).already_processed, 1);
  assert.deepEqual(events, []);
});

test("a green dev PR wakes only after a newer trusted baseline and live enrollment", async () => {
  const repository = "fongap-labs/example";
  const control = "fongap-labs/action-worker";
  const repositoryPolicy = { [repository]: ["pr", "dev"] };
  const scope = {
    repository,
    prNumber: 7,
    targetBranch: "dev",
    baseSha: shaB,
    headSha: shaA,
    mergeSha: shaC,
  };
  const policy = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
  const enrolled = policy;
  const closed = { ...policy, dev_merge_mode: "closed" };
  const prior = { run_id: 55, updated_at: "2026-11-26T10:00:00Z" };
  const baseStatus = {
    context: "Dev Write Guard",
    state: "success",
    description: `init-v1=${shaB}`,
    created_at: "2026-11-26T11:00:00Z",
    target_url: `https://github.com/${control}/actions/runs/56`,
  };
  const rules = [
    { type: "pull_request" },
    {
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: "validate-merge-dev", integration_id: 5609149 }],
      },
    },
  ];
  const prefix = `repos/${repository}`;
  const responses = new Map<string, unknown>([
    [`${prefix}/commits/${shaB}/status`, { statuses: [baseStatus] }],
    [
      `repos/${control}/actions/runs/56`,
      {
        id: 56,
        repository: { full_name: control },
        path: ".github/workflows/intake.yml",
        head_branch: "main",
        status: "completed",
        conclusion: "success",
        run_started_at: "2026-11-26T10:59:00Z",
        updated_at: "2026-11-26T11:01:00Z",
      },
    ],
    [`${prefix}/issues?state=open&per_page=100&page=1`, []],
    [`repos/${control}/actions/runs/55`, { status: "completed" }],
    [`${prefix}/rules/branches/dev`, rules],
  ]);
  const reader = {
    async get(path: string): Promise<unknown> {
      assert.ok(responses.has(path), path);
      return attestFixtureResponseForPath(path, responses.get(path));
    },
  };
  const resume = (authorization: unknown, governance = prior) =>
    shouldResumeDevMerge(
      reader,
      authorization,
      scope,
      control,
      governance,
      false,
      repositoryPolicy
    );
  assert.equal(await resume(enrolled), true);
  assert.equal(await resume(closed), false);
  assert.equal(await resume(enrolled, { ...prior, updated_at: "2026-11-26T11:02:00Z" }), false);
  const oldRun = {
    id: 55,
    repository: { full_name: control },
    path: ".github/workflows/handle-pr-dispatch.yml",
    head_branch: "main",
    head_sha: shaA,
    status: "completed",
  };
  const oldGovernance = { ...prior, updated_at: "2026-11-26T11:02:00Z" };
  const controlHead = `repos/${control}/branches/main`;
  const operations = `repos/${control}/actions/runs/55/jobs?per_page=100`;
  responses.set(`repos/${control}/actions/runs/55`, oldRun);
  responses.set(controlHead, { commit: { sha: shaC } });
  const skipped = {
    name: "Development squash merge (operational)",
    status: "completed",
    conclusion: "skipped",
  };
  responses.set(operations, { jobs: [skipped] });
  assert.equal(await resume(enrolled, oldGovernance), true);
  responses.set(controlHead, { commit: { sha: shaA } });
  assert.equal(await resume(enrolled, oldGovernance), false);
  responses.set(controlHead, { commit: { sha: shaC } });
  responses.set(operations, { jobs: [{ ...skipped, conclusion: "success" }] });
  assert.equal(await resume(enrolled, oldGovernance), false);
  responses.set(`repos/${control}/actions/runs/55`, { status: "completed" });
  responses.set(`${prefix}/rules/branches/dev`, [...rules, { type: "update" }]);
  assert.equal(await resume(enrolled), false);
  responses.set(`${prefix}/rules/branches/dev`, rules);
  responses.set(`repos/${control}/actions/runs/55`, { status: "in_progress" });
  assert.equal(await resume(enrolled), false);
  responses.set(`repos/${control}/actions/runs/55`, { status: "completed" });
  responses.set(`${prefix}/issues?state=open&per_page=100&page=1`, [
    { number: 614, title: "Dev write incident: example", author_association: "OWNER" },
  ]);
  responses.set(`${prefix}/issues/614/comments?per_page=100`, []);
  assert.equal(await resume(enrolled), false);
});

test("intake uses explicit development grants and preserves stable governance", async () => {
  const control = "fongap-labs/action-worker";
  const policy = JSON.parse(readFileSync("policies/rulesets.json", "utf8"));
  const stableBranch = branchNameForRole("stable", policy);
  const developmentBranch = branchNameForRole("development", policy);
  const aiGateway = "fongap-labs/ai-gateway";
  const example = "fongap-labs/example";
  const cases = [
    {
      repository: control,
      repositoryPolicy: { [control]: ["pr"] },
      devStatus: 404,
      expected: [],
      blocked: 2,
    },
    {
      repository: control,
      repositoryPolicy: { [control]: ["pr", "dev"] },
      devStatus: 200,
      expected: [[control, 1, shaA, developmentBranch]],
      blocked: 1,
    },
    {
      repository: aiGateway,
      repositoryPolicy: { [aiGateway]: ["pr"] },
      devStatus: 404,
      expected: [[aiGateway, 2, shaA]],
      blocked: 2,
    },
    {
      repository: aiGateway,
      repositoryPolicy: { [aiGateway]: ["pr"] },
      devStatus: 200,
      expected: [],
      blocked: 3,
    },
    {
      repository: aiGateway,
      repositoryPolicy: { [aiGateway]: ["pr"] },
      devStatus: 403,
      expected: [],
      blocked: 3,
    },
    {
      repository: example,
      repositoryPolicy: { [example]: ["pr", "dev"] },
      devStatus: 200,
      expected: [[example, 1, shaA, developmentBranch]],
      blocked: 2,
    },
  ] as const;
  for (const { repository, repositoryPolicy, devStatus, expected, blocked } of cases) {
    const base = { ref: developmentBranch, sha: shaB, repo: { full_name: repository, private: false } };
    const head = { ref: "fix/example", sha: shaA, repo: { full_name: repository } };
    const dispatched: unknown[][] = [];
    const result = await scanOpenPullRequests(
      repositoryPolicy,
      {
        async get(path: string): Promise<unknown> {
          if (path.includes("/pulls?")) {
            return [
              { number: 1, author_association: "MEMBER", base, head },
              { number: 2, author_association: "MEMBER", base: { ...base, ref: stableBranch }, head },
              { number: 3, author_association: "MEMBER", base, head: { ...head, ref: stableBranch } },
            ];
          }
          if (path === `repos/${repository}/branches/${stableBranch}`) {
            return { name: stableBranch, commit: { sha: shaB, commit: { tree: { sha: shaC } } } };
          }
          if (path === `repos/${repository}/branches/${developmentBranch}`) {
            if (devStatus !== 200) throw new GithubHttpError(devStatus);
            return { name: developmentBranch, commit: { sha: shaB, commit: { tree: { sha: shaC } } } };
          }
          assert.equal(path, `repos/${repository}/commits/${shaA}/status`);
          return { statuses: [] };
        },
      },
      async (...args) => {
        dispatched.push(args);
      },
      control,
      undefined,
      undefined,
      "",
      policy
    );
    assert.deepEqual(dispatched, expected);
    assert.equal(result.blocked_unauthorized, blocked);
  }
});
