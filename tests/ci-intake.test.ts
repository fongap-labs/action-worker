import assert from "node:assert/strict";
import { test } from "node:test";
import { isHistoricalCiRevalidation } from "../scripts/ci-evidence.ts";
import { maxCiFailureAttempts } from "../scripts/ci-failure-fingerprint.ts";
import { GithubHttpError } from "../scripts/github-api.ts";
import { hasFreshNativePrivateRefSuccess, scanMainCi } from "../scripts/intake-main-ci.ts";
import { isPrivateDocsControlFailure } from "../scripts/main-ci-revalidation.ts";
import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const shaA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const shaB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const shaC = "cccccccccccccccccccccccccccccccccccccccc";
const controlRepository = "fongap-labs/action-worker";
const failureFingerprint = "f".repeat(62);

// Unit fixtures use ungoverned repository names. A repository without a branch
// record keeps the control plane's default record, so run every scan as the
// control plane unless a test names another excluded repository.
const scan = (...args: Parameters<typeof scanMainCi>): ReturnType<typeof scanMainCi> => {
  const reader = args[1];
  const withMetadata = {
    async get(path: string): Promise<unknown> {
      const repository = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(path)?.[1];
      if (repository) {
        return { full_name: repository, private: false, default_branch: "main" };
      }
      return reader.get(path);
    },
  };
  const [policy, , dispatch, excluded, reserve, only, controlSha, revalidate] = args;
  return scanMainCi(
    policy,
    withMetadata,
    dispatch,
    excluded || controlRepository,
    reserve,
    only,
    controlSha,
    revalidate
  );
};

function signedFailures(
  repository: string,
  sha: string,
  runIds: number[],
  createdAt: string,
  retryAfterSeconds = 0,
  fingerprints: readonly string[] = [failureFingerprint]
) {
  return attestFixtureResponseForPath(`repos/${repository}/commits/${sha}/status`, {
    statuses: runIds.map((runId, index) => {
      const at = new Date(Date.parse(createdAt) - index * 60_000).toISOString();
      return {
        context: "CI Evidence",
        state: "failure",
        description: `R${retryAfterSeconds}:${fingerprints[index % fingerprints.length]}`,
        target_url: `https://github.com/${controlRepository}/actions/runs/${runId}`,
        created_at: at,
      };
    }),
  });
}

function trustedFailureRun(createdAt: string, id: number): Record<string, unknown> {
  const time = Date.parse(createdAt);
  return {
    id,
    repository: { full_name: controlRepository },
    path: ".github/workflows/central-ci-dispatch.yml",
    head_branch: "main",
    event: "repository_dispatch",
    status: "completed",
    conclusion: "failure",
    run_started_at: new Date(time - 2 * 24 * 60 * 60_000).toISOString(),
    updated_at: new Date(Date.now() + 60_000).toISOString(),
  };
}

function preFingerprintRun(
  headSha: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 1234,
    run_attempt: 1,
    repository: { full_name: controlRepository },
    path: ".github/workflows/central-ci-dispatch.yml",
    event: "repository_dispatch",
    head_branch: "main",
    head_sha: headSha,
    status: "completed",
    conclusion: "failure",
    ...overrides,
  };
}

function ciFailureReader(repository: string, sha: string, status: unknown) {
  return {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}/commits?per_page=1`) return [{ sha }];
      const statuses = (status as { statuses: unknown[] }).statuses;
      if (path === `repos/${repository}/commits/${sha}/status`) {
        return attestFixtureResponseForPath(path, { statuses: statuses.slice(0, 1) });
      }
      if (path === `repos/${repository}/commits/${sha}/statuses?per_page=100&page=1`) {
        return statuses;
      }
      const runMatch = /^repos\/fongap-labs\/action-worker\/actions\/runs\/(\d+)$/.exec(path);
      if (runMatch)
        return trustedFailureRun(
          new Date(Date.now() - 30 * 60_000).toISOString(),
          Number(runMatch[1])
        );
      throw new Error(`unexpected API path: ${path}`);
    },
  };
}

test("central CI intake dispatches only default heads without evidence", async () => {
  const responses = new Map<string, unknown>([
    ["repos/fongap-labs/one/commits?per_page=1", [{ sha: shaA }]],
    [`repos/fongap-labs/one/commits/${shaA}/status`, { statuses: [] }],
    ["repos/fongap-labs/two/commits?per_page=1", [{ sha: shaB }]],
    [
      `repos/fongap-labs/two/commits/${shaB}/status`,
      {
        statuses: [
          {
            context: "CI Evidence",
            state: "pending",
            updated_at: new Date().toISOString(),
          },
        ],
      },
    ],
    ["repos/fongap-labs/three/commits?per_page=1", [{ sha: shaC }]],
    [
      `repos/fongap-labs/three/commits/${shaC}/status`,
      {
        statuses: [{ context: "CI Evidence", state: "success" }],
      },
    ],
  ]);

  const dispatched: Array<{ repository: string; sha: string }> = [];
  const result = await scan(
    {
      "fongap-labs/one": ["pr"],
      "fongap-labs/two": ["pr"],
      "fongap-labs/three": ["pr"],
    },
    {
      async get(path: string): Promise<unknown> {
        assert.equal(responses.has(path), true, `unexpected API path: ${path}`);
        return attestFixtureResponseForPath(path, responses.get(path));
      },
    },
    async (repository, sha) => {
      dispatched.push({ repository, sha });
    }
  );

  assert.deepEqual(dispatched, [{ repository: "fongap-labs/one", sha: shaA }]);
  assert.deepEqual(result, {
    repositories: 3,
    dispatched: 1,
    in_flight: 1,
    already_processed: 1,
    failed_repositories: [],
  });
});

test("main CI intake redispatches when signed success says CI did not run", async () => {
  const repository = "fongap-labs/example";
  const headSha = shaA;
  const statusPath = `repos/${repository}/commits/${headSha}/status`;
  const requested: string[] = [];
  const dispatched: Array<{ repository: string; sha: string }> = [];
  const result = await scan(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        requested.push(path);
        if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: headSha }];
        if (path === statusPath) {
          return attestFixtureResponseForPath(path, {
            statuses: [
              {
                context: "CI Evidence",
                state: "success",
                description: "CI not run: the governance plan does not require CI",
                target_url: `https://github.com/${controlRepository}/actions/runs/42`,
                created_at: "2026-11-19T00:00:00Z",
              },
            ],
          });
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (targetRepository, sha) => {
      dispatched.push({ repository: targetRepository, sha });
    }
  );

  assert.deepEqual(requested, [`repos/${repository}/commits?per_page=1`, statusPath]);
  assert.deepEqual(dispatched, [{ repository, sha: headSha }]);
  assert.equal(result.dispatched, 1);
  assert.equal(result.already_processed, 0);
});

test("default head lookup rejects an empty or malformed default-branch commit list", async () => {
  const repository = "fongap-labs/example";
  for (const payload of [[], [{}], [{ sha: "not-a-commit-sha" }]]) {
    const result = await scan(
      { [repository]: ["pr"] },
      {
        async get(path: string): Promise<unknown> {
          assert.equal(path, `repos/${repository}/commits?per_page=1`);
          return payload;
        },
      },
      async () => {
        throw new Error("invalid default HEAD must never dispatch");
      }
    );
    assert.deepEqual(result.failed_repositories, [repository]);
  }
});

test("one repository API failure does not prevent later repositories from being reconciled", async () => {
  const failedRepository = "fongap-labs/one";
  const healthyRepository = "fongap-labs/two";
  const dispatched: string[] = [];
  const result = await scan(
    { [healthyRepository]: ["pr"], [failedRepository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${failedRepository}/commits?per_page=1`) {
          throw new GithubHttpError(503);
        }
        if (path === `repos/${healthyRepository}/commits?per_page=1`) {
          return [{ sha: shaB }];
        }
        if (path === `repos/${healthyRepository}/commits/${shaB}/status`) {
          return { statuses: [] };
        }
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (repository) => {
      dispatched.push(repository);
    }
  );

  assert.deepEqual(dispatched, [healthyRepository]);
  assert.deepEqual(result, {
    repositories: 2,
    dispatched: 1,
    in_flight: 0,
    already_processed: 0,
    failed_repositories: [failedRepository],
  });
});

test("a failed dispatch is isolated and later repositories still dispatch", async () => {
  const firstRepository = "fongap-labs/one";
  const secondRepository = "fongap-labs/two";
  const events: string[] = [];
  const result = await scan(
    { [firstRepository]: ["pr"], [secondRepository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${firstRepository}/commits?per_page=1`) return [{ sha: shaA }];
        if (path === `repos/${firstRepository}/commits/${shaA}/status`) return { statuses: [] };
        if (path === `repos/${secondRepository}/commits?per_page=1`) return [{ sha: shaB }];
        if (path === `repos/${secondRepository}/commits/${shaB}/status`) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (repository) => {
      events.push(`dispatch:${repository}`);
      if (repository === firstRepository) throw new Error("simulated dispatch failure");
    },
    "",
    async (repository) => {
      events.push(`reserve:${repository}`);
    }
  );

  assert.deepEqual(events, [
    `reserve:${firstRepository}`,
    `dispatch:${firstRepository}`,
    `reserve:${secondRepository}`,
    `dispatch:${secondRepository}`,
  ]);
  assert.deepEqual(result.failed_repositories, [firstRepository]);
  assert.equal(result.dispatched, 1);
});

test("a failed status reservation never dispatches that repository and does not block later ones", async () => {
  const firstRepository = "fongap-labs/one";
  const secondRepository = "fongap-labs/two";
  const events: string[] = [];
  const result = await scan(
    { [firstRepository]: ["pr"], [secondRepository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${firstRepository}/commits?per_page=1`) return [{ sha: shaA }];
        if (path === `repos/${firstRepository}/commits/${shaA}/status`) return { statuses: [] };
        if (path === `repos/${secondRepository}/commits?per_page=1`) return [{ sha: shaB }];
        if (path === `repos/${secondRepository}/commits/${shaB}/status`) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (repository) => {
      events.push(`dispatch:${repository}`);
    },
    "",
    async (repository) => {
      events.push(`reserve:${repository}`);
      if (repository === firstRepository) throw new Error("simulated reservation failure");
    }
  );

  assert.deepEqual(events, [
    `reserve:${firstRepository}`,
    `reserve:${secondRepository}`,
    `dispatch:${secondRepository}`,
  ]);
  assert.deepEqual(result.failed_repositories, [firstRepository]);
  assert.equal(result.dispatched, 1);
});

test("central CI intake reserves status before dispatch", async () => {
  const repository = "fongap-labs/example";
  const controlRepository = "fongap-labs/action-worker";
  const events: string[] = [];

  const result = await scan(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaA }];
        if (path === `repos/${repository}/commits/${shaA}/status`) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (target, sha) => {
      events.push(`dispatch:${target}:${sha}`);
    },
    controlRepository,
    async (target, sha) => {
      events.push(`reserve:${target}:${sha}`);
    }
  );

  assert.deepEqual(events, [`reserve:${repository}:${shaA}`, `dispatch:${repository}:${shaA}`]);
  assert.equal(result.dispatched, 1);
});

test("central CI intake honors a recent reservation after the intake run completes", async () => {
  const repository = "fongap-labs/example";
  const controlRepository = "fongap-labs/action-worker";
  let dispatches = 0;
  const updatedAt = new Date().toISOString();

  const result = await scan(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaA }];
        if (path === `repos/${repository}/commits/${shaA}/status`) {
          return attestFixtureResponseForPath(path, {
            statuses: [
              {
                context: "CI Evidence",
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
    async () => {
      dispatches += 1;
    },
    controlRepository
  );

  assert.equal(dispatches, 0);
  assert.equal(result.in_flight, 1);
});

test("central CI intake recovers an expired reservation but not an interrupted running CI", async () => {
  const repository = "fongap-labs/example";
  const controlRepository = "fongap-labs/action-worker";
  for (const hasStartedCi of [false, true]) {
    let dispatches = 0;
    const updatedAt = new Date(Date.now() - 180_000).toISOString();

    const result = await scan(
      { [repository]: ["pr"] },
      {
        async get(path: string): Promise<unknown> {
          if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaA }];
          if (path === `repos/${repository}/commits/${shaA}/status`) {
            return attestFixtureResponseForPath(path, {
              statuses: [
                {
                  context: "CI Evidence",
                  state: "pending",
                  description: hasStartedCi
                    ? "Central CI running; awaiting test verdict"
                    : "Central CI queued by central intake",
                  created_at: updatedAt,
                  updated_at: updatedAt,
                  target_url: "https://github.com/fongap-labs/action-worker/actions/runs/46",
                },
              ],
            });
          }
          if (path === "repos/fongap-labs/action-worker/actions/runs/46") {
            return {
              repository: { full_name: controlRepository },
              path: hasStartedCi
                ? ".github/workflows/central-ci-dispatch.yml"
                : ".github/workflows/intake.yml",
              head_branch: "main",
              event: hasStartedCi ? "repository_dispatch" : "schedule",
              head_sha: shaB,
              status: "completed",
              conclusion: "cancelled",
            };
          }
          throw new Error(`unexpected API path: ${path}`);
        },
      },
      async () => {
        dispatches += 1;
      },
      controlRepository,
      undefined,
      "",
      shaB
    );

    assert.equal(dispatches, hasStartedCi ? 0 : 1);
    assert.equal(result.dispatched, hasStartedCi ? 0 : 1);
    assert.equal(result.already_processed, hasStartedCi ? 1 : 0);
  }
});

test("central CI intake rechecks legacy unsigned compatibility evidence", async () => {
  const repository = "fongap-labs/example";
  let dispatches = 0;
  const result = await scan(
    { [repository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaA }];
        return { statuses: [{ context: "ci-evidence", state: "failure" }] };
      },
    },
    async () => {
      dispatches += 1;
    }
  );

  assert.equal(dispatches, 1);
  assert.equal(result.dispatched, 1);
});

test("central CI intake excludes the control repository without hardcoded names", async () => {
  const controlRepository = "fongap-labs/control";
  const businessRepository = "fongap-labs/business";
  const dispatched: string[] = [];
  const result = await scan(
    {
      [controlRepository]: ["pr"],
      [businessRepository]: ["pr"],
    },
    {
      async get(path: string): Promise<unknown> {
        assert.doesNotMatch(path, /fongap-labs\/control/);
        if (path === `repos/${businessRepository}/commits?per_page=1`) return [{ sha: shaA }];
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
});

test("central CI intake can be limited to the repository of a task source request", async () => {
  const responses = new Map<string, unknown>([
    ["repos/fongap-labs/one/commits?per_page=1", [{ sha: shaA }]],
    [`repos/fongap-labs/one/commits/${shaA}/status`, { statuses: [] }],
  ]);

  const dispatched: Array<{ repository: string; sha: string }> = [];
  const result = await scan(
    { "fongap-labs/one": ["pr"], "fongap-labs/two": ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        assert.equal(responses.has(path), true, `unexpected API path: ${path}`);
        return attestFixtureResponseForPath(path, responses.get(path));
      },
    },
    async (repository, sha) => {
      dispatched.push({ repository, sha });
    },
    "",
    undefined,
    "fongap-labs/one"
  );

  assert.deepEqual(dispatched, [{ repository: "fongap-labs/one", sha: shaA }]);
  assert.deepEqual(result, {
    repositories: 1,
    dispatched: 1,
    in_flight: 0,
    already_processed: 0,
    failed_repositories: [],
  });
});

test("main CI retries a signed old failure only after trusted control revision changes", async () => {
  const repository = "fongap-labs/example";
  const controlRepository = "fongap-labs/action-worker";
  const targetUrl = "https://github.com/fongap-labs/action-worker/actions/runs/1234";
  const olderControl = "1111111111111111111111111111111111111111";
  const newerControl = "2222222222222222222222222222222222222222";
  const seen: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaA }];
      if (path === `repos/${repository}/commits/${shaA}/status`) {
        return attestFixtureResponseForPath(path, {
          statuses: [
            {
              context: "CI Evidence",
              state: "failure",
              target_url: targetUrl,
              updated_at: new Date().toISOString(),
            },
          ],
        });
      }
      if (path === `repos/${controlRepository}/actions/runs/1234`) {
        return preFingerprintRun(olderControl);
      }
      if (path === `repos/${controlRepository}/compare/${olderControl}...${newerControl}`) {
        return { status: "ahead", files: [{ filename: "scripts/execute-linux-ci.ts" }] };
      }
      throw new Error(`unexpected API path: ${path}`);
    },
  };
  const opts = { [repository]: ["pr"] };
  const rerun = await scan(
    opts,
    reader,
    async (name) => {
      seen.push(name);
    },
    controlRepository,
    undefined,
    "",
    newerControl
  );
  assert.deepEqual(seen, [repository]);
  assert.equal(rerun.dispatched, 1);

  seen.length = 0;
  const unchanged = await scan(
    opts,
    reader,
    async (name) => {
      seen.push(name);
    },
    controlRepository,
    undefined,
    "",
    olderControl
  );
  assert.deepEqual(seen, []);
  assert.equal(unchanged.already_processed, 1);

  const missingTrustedVersion = await scan(
    opts,
    reader,
    async () => {
      throw new Error("Untrusted retry must not dispatch");
    },
    controlRepository
  );
  assert.equal(missingTrustedVersion.already_processed, 1);
});

test("main CI retries a pre-fingerprint failure after a skipped rerun only on a new control revision", async () => {
  const repository = "fongap-labs/example";
  const controlRepository = "fongap-labs/action-worker";
  const olderControl = "1111111111111111111111111111111111111111";
  const newerControl = "2222222222222222222222222222222222222222";
  let dispatches = 0;
  let attemptConclusion = "failure";
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaA }];
      if (path === `repos/${repository}/commits/${shaA}/status`) {
        return attestFixtureResponseForPath(path, {
          statuses: [
            {
              context: "CI Evidence",
              state: "failure",
              description: "Central CI stopped before running tests",
              target_url: "https://github.com/fongap-labs/action-worker/actions/runs/1234",
              updated_at: new Date().toISOString(),
            },
          ],
        });
      }
      if (path === `repos/${controlRepository}/actions/runs/1234`) {
        return preFingerprintRun(olderControl, { run_attempt: 2, conclusion: "success" });
      }
      if (path === `repos/${controlRepository}/actions/runs/1234/attempts/1`) {
        return preFingerprintRun(olderControl, { conclusion: attemptConclusion });
      }
      if (path === `repos/${controlRepository}/compare/${olderControl}...${newerControl}`) {
        return { status: "ahead", files: [{ filename: "scripts/execute-linux-ci.ts" }] };
      }
      throw new Error(`unexpected API path: ${path}`);
    },
  };
  const scanWith = (controlHeadSha: string) =>
    scan(
      { [repository]: ["pr"] },
      reader,
      async () => {
        dispatches += 1;
      },
      controlRepository,
      undefined,
      "",
      controlHeadSha
    );

  const rerun = await scanWith(newerControl);
  assert.equal(rerun.dispatched, 1);
  assert.equal(dispatches, 1);

  const unchanged = await scanWith(olderControl);
  assert.equal(unchanged.already_processed, 1);
  assert.equal(dispatches, 1);

  attemptConclusion = "success";
  const unverified = await scanWith(newerControl);
  assert.equal(unverified.already_processed, 1);
  assert.equal(dispatches, 1);
});

test("main CI will not retry a signed failure from an untrusted or unfinished run", async () => {
  const repository = "fongap-labs/ai-gateway";
  const controlRepository = "fongap-labs/action-worker";
  const newerControl = "2222222222222222222222222222222222222222";
  for (const run of [
    preFingerprintRun(shaA, { status: "in_progress", conclusion: null }),
    preFingerprintRun(shaA, { conclusion: "success" }),
    preFingerprintRun(shaA, { event: "push" }),
    preFingerprintRun(shaA, { path: ".github/workflows/intake.yml" }),
  ]) {
    let dispatches = 0;
    const result = await scan(
      { [repository]: ["pr"] },
      {
        async get(path: string): Promise<unknown> {
          if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaB }];
          if (path === `repos/${repository}/commits/${shaB}/status`) {
            return attestFixtureResponseForPath(path, {
              statuses: [
                {
                  context: "CI Evidence",
                  state: "failure",
                  target_url: "https://github.com/fongap-labs/action-worker/actions/runs/1234",
                },
              ],
            });
          }
          if (path === `repos/${controlRepository}/actions/runs/1234`) return run;
          throw new Error(`unexpected API path: ${path}`);
        },
      },
      async () => {
        dispatches += 1;
      },
      controlRepository,
      undefined,
      "",
      newerControl
    );
    assert.equal(result.already_processed, 1);
    assert.equal(dispatches, 0);
  }
});

test("central CI shares its three-run budget across transient fingerprints for the same SHA", async () => {
  const repository = "fongap-labs/ai-gateway";
  for (const [attempts, fingerprints] of [
    [1, [failureFingerprint]],
    [2, [failureFingerprint]],
    [maxCiFailureAttempts, [failureFingerprint]],
    [2, ["a".repeat(62), "b".repeat(62)]],
    [maxCiFailureAttempts, ["a".repeat(62), "b".repeat(62), "c".repeat(62)]],
  ] as const) {
    let dispatches = 0;
    const status = signedFailures(
      repository,
      shaA,
      Array.from({ length: attempts }, (_, index) => 700 + index),
      new Date(Date.now() - 60 * 60_000).toISOString(),
      0,
      fingerprints
    );
    const reader = ciFailureReader(repository, shaA, status);
    const runReads: string[] = [];
    const result = await scan(
      { [repository]: ["pr"] },
      {
        async get(path) {
          if (path.includes("/actions/runs/")) runReads.push(path);
          return reader.get(path);
        },
      },
      async () => {
        dispatches += 1;
      },
      controlRepository
    );
    assert.equal(runReads.length, attempts);
    assert.equal(new Set(runReads).size, attempts);
    if (attempts < maxCiFailureAttempts) {
      assert.equal(dispatches, 1, `expected retry after ${attempts} verified failures`);
      assert.equal(result.dispatched, 1);
    } else {
      assert.equal(dispatches, 0, "changing fingerprints must not reset the source SHA budget");
      assert.equal(result.already_processed, 1);
    }
  }
});

test("main CI retains the same-cause permanent attempts after a more precise transient diagnosis", async () => {
  const repository = "fongap-labs/ai-gateway";
  for (const [previous, shouldDispatch] of [
    [[failureFingerprint], true],
    [[failureFingerprint, failureFingerprint], false],
    [["b".repeat(62), failureFingerprint], true],
  ] as const) {
    const createdAt = Date.now() - 60 * 60_000;
    const status = attestFixtureResponseForPath(`repos/${repository}/commits/${shaA}/status`, {
      statuses: [`R0:${failureFingerprint}`, ...previous.map((fingerprint) => `N:${fingerprint}`)].map(
        (description, index) => ({
          context: "CI Evidence",
          state: "failure",
          description,
          target_url: `https://github.com/${controlRepository}/actions/runs/${800 + index}`,
          created_at: new Date(createdAt - index * 60_000).toISOString(),
        })
      ),
    });
    let dispatches = 0;
    let reservations = 0;
    const result = await scan(
      { [repository]: ["pr"] },
      ciFailureReader(repository, shaA, status),
      async () => { dispatches += 1; },
      controlRepository,
      async () => { reservations += 1; }
    );
    assert.equal(result.dispatched, shouldDispatch ? 1 : 0);
    assert.equal(dispatches, shouldDispatch ? 1 : 0);
    assert.equal(reservations, shouldDispatch ? 1 : 0);
  }
});

test("central CI waits for server Retry-After before retrying the same fingerprint", async () => {
  const repository = "fongap-labs/ai-gateway";
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  const status = signedFailures(repository, shaA, [801], createdAt, 900);
  let dispatches = 0;
  const result = await scan(
    { [repository]: ["pr"] },
    ciFailureReader(repository, shaA, status),
    async () => {
      dispatches += 1;
    },
    controlRepository
  );
  assert.equal(dispatches, 0);
  assert.equal(result.in_flight, 1);
});

test("permanent failures stop, while a new source SHA gets a fresh evaluation", async () => {
  const repository = "fongap-labs/example";
  const permanent = attestFixtureResponseForPath(`repos/${repository}/commits/${shaA}/status`, {
    statuses: [
      {
        context: "CI Evidence",
        state: "failure",
        description: `N:${failureFingerprint}`,
        target_url: `https://github.com/${controlRepository}/actions/runs/901`,
        created_at: new Date().toISOString(),
      },
    ],
  });
  let permanentDispatches = 0;
  const stopped = await scan(
    { [repository]: ["pr"] },
    ciFailureReader(repository, shaA, permanent),
    async () => {
      permanentDispatches += 1;
    },
    controlRepository
  );
  assert.equal(permanentDispatches, 0);
  assert.equal(stopped.already_processed, 1);

  let newShaDispatches = 0;
  const fresh = await scan(
    { [repository]: ["pr"] },
    ciFailureReader(repository, shaB, { statuses: [] }),
    async (target, sha) => {
      assert.equal(target, repository);
      assert.equal(sha, shaB);
      newShaDispatches += 1;
    },
    controlRepository
  );
  assert.equal(newShaDispatches, 1);
  assert.equal(fresh.dispatched, 1);
});

test("intake reservation prevents a second same-SHA dispatch while the first run starts", async () => {
  const repository = "fongap-labs/example";
  let reserved = false;
  let dispatches = 0;
  const reader = {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}/commits?per_page=1`) return [{ sha: shaC }];
      if (path === `repos/${repository}/commits/${shaC}/status`) {
        const value = reserved
          ? {
              statuses: [
                {
                  context: "CI Evidence",
                  state: "pending",
                  description: "Central CI queued",
                  target_url: `https://github.com/${controlRepository}/actions/runs/902`,
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                },
              ],
            }
          : { statuses: [] };
        return attestFixtureResponseForPath(path, value);
      }
      if (path === `repos/${controlRepository}/actions/runs/902`) {
        return { status: "completed", conclusion: "failure" };
      }
      throw new Error(`unexpected API path: ${path}`);
    },
  };
  const policy = { [repository]: ["pr"] };
  const first = await scan(
    policy,
    reader,
    async () => {
      dispatches += 1;
    },
    controlRepository,
    async () => {
      reserved = true;
    }
  );
  const concurrent = await scan(
    policy,
    reader,
    async () => {
      dispatches += 1;
    },
    controlRepository
  );
  assert.equal(first.dispatched, 1);
  assert.equal(concurrent.in_flight, 1);
  assert.equal(dispatches, 1);
});

test("archived repositories are skipped without reserve or dispatch", async () => {
  const archivedRepository = "fongap-labs/frozen";
  const activeRepository = "fongap-labs/active";
  const reserved: string[] = [];
  const dispatched: string[] = [];
  const result = await scanMainCi(
    { [archivedRepository]: ["pr"], [activeRepository]: ["pr"] },
    {
      async get(path: string): Promise<unknown> {
        const metadata = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(path)?.[1];
        if (metadata) {
          return {
            full_name: metadata,
            private: false,
            default_branch: "main",
            archived: metadata === archivedRepository,
          };
        }
        if (path === `repos/${activeRepository}/commits?per_page=1`) return [{ sha: shaA }];
        if (path === `repos/${activeRepository}/commits/${shaA}/status`) return { statuses: [] };
        throw new Error(`unexpected API path: ${path}`);
      },
    },
    async (repository) => {
      dispatched.push(repository);
    },
    controlRepository,
    async (repository) => {
      reserved.push(repository);
    }
  );

  assert.deepEqual(reserved, [activeRepository]);
  assert.deepEqual(dispatched, [activeRepository]);
  assert.deepEqual(result.failed_repositories, []);
  assert.equal(result.dispatched, 1);
});

test("central revalidation requires the exact diagnostic and exit code", () => {
  const log =
    "2026-12-01T04:46:45Z Private docs baseline contains an unapproved tracked file.\n" +
    "2026-12-01T04:46:46Z ##[error]Process completed with exit code 65.\n";
  assert.equal(isPrivateDocsControlFailure(log), true);
  assert.equal(isPrivateDocsControlFailure(log.replace("65.", "1.")), false);
  assert.equal(isPrivateDocsControlFailure("echo " + log), false);
  assert.equal(isHistoricalCiRevalidation("Historical CI revalidated"), true);
  assert.equal(isHistoricalCiRevalidation("Central CI passed"), false);
});

test("private failed main evidence is blocked instead of revalidated on an unrelated central revision", async () => {
  const repository = "fongap-labs/app-private";
  const r = await scanMainCi({ [repository]: ["pr"] }, {
    async get(path) {
      if (path === `repos/${repository}`) return { full_name: repository, private: true, default_branch: "main" };
      if (path.endsWith("/commits?per_page=1")) return [{ sha: shaA }];
      if (path.endsWith("/status")) return attestFixtureResponseForPath(path, { statuses: [{
        context: "CI Evidence", state: "failure", description: "Central CI failed",
        target_url: `https://github.com/${controlRepository}/actions/runs/1234`,
        updated_at: new Date().toISOString(),
      }] });
      if (path === `repos/${repository}/actions/workflows/private-ref-ci.yml/runs?event=push&head_sha=${shaA}&per_page=100`) {
        return { total_count: 0, workflow_runs: [] };
      }
      throw new Error(`unexpected read ${path}`);
    }
  }, async () => { throw new Error("must not dispatch"); }, controlRepository,
  async () => { throw new Error("must not reserve"); }, "", shaC,
  async () => { throw new Error("must not revalidate"); });
  assert.equal(r.blocked_ci_evidence, 1);
  assert.equal(r.dispatched, 0);
  assert.deepEqual(r.failed_repositories, []);
});

test("only a newer successful native ref run for an approved exact source wakes verification", async () => {
  const repository = "fongap-labs/delta-suite";
  const policy = { schema_version: 1, callers: [{ repository, path: ".github/workflows/private-ref-ci.yml", sha256: "a".repeat(64) }] };
  const failed = "2026-01-01T10:00:00Z";
  const run = { id: 10, run_attempt: 1, repository: { full_name: repository },
    path: ".github/workflows/private-ref-ci.yml", event: "push", name: `private-ref-${shaA}`,
    display_title: `private-ref-${shaA}`, head_sha: shaA, head_branch: "main",
    status: "completed", conclusion: "success", updated_at: "2026-01-01T11:00:00Z" };
  const check = (runs: unknown[], count = runs.length) => hasFreshNativePrivateRefSuccess({
    async get() { return { total_count: count, workflow_runs: runs }; }
  }, repository, "main", shaA, failed, policy);
  assert.equal(await check([run]), true);
  assert.equal(await check([{ ...run, updated_at: failed }]), false);
  assert.equal(await check([{ ...run, head_sha: shaB }]), false);
  assert.equal(await check([run, { ...run, id: 11, conclusion: "failure" }]), false);
  assert.equal(await check([run], 2), false);
  assert.equal(await hasFreshNativePrivateRefSuccess({
    async get() { throw new Error("no reads for unregistered source"); }
  }, "fongap-labs/app-private", "main", shaA, failed, policy), false);
});
