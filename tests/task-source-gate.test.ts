import assert from "node:assert/strict";
import { test } from "node:test";
import type { GithubReader } from "../scripts/github-api.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { validateTaskSource } from "../scripts/validate-task-source.ts";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";
import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const stableBranch = branchNameForRole("stable");
const developmentBranch = branchNameForRole("development");

const repository = "fongap-labs/delta";
const headSha = "a".repeat(40);
const prHeadSha = "b".repeat(40);
const staleSha = "c".repeat(40);
const controlRuns = "https://github.com/fongap-labs/action-worker/actions/runs/";
const fast = { statusAttempts: 1, runAttempts: 1, retryDelayMs: 0 };

function run(path = ".github/workflows/central-ci-dispatch.yml", conclusion = "success", id = 3) {
  return {
    id,
    repository: { full_name: "fongap-labs/action-worker" },
    path,
    head_branch: stableBranch,
    status: "completed",
    conclusion,
    run_started_at: "2026-10-02T13:10:00Z",
    updated_at: "2026-10-02T13:12:00Z",
  };
}

function ciStatus(runId: number) {
  return {
    context: "CI Evidence",
    state: "success",
    target_url: `${controlRuns}${runId}`,
    created_at: "2026-10-02T13:11:00Z",
  };
}

function gateStatus(context: string, runId: number) {
  return {
    context,
    state: "success",
    target_url: `${controlRuns}${runId}`,
    created_at: "2026-10-02T13:11:10Z",
  };
}

function world() {
  const paths = new Map<string, unknown>([
    [`repos/${repository}`, { default_branch: stableBranch }],
    [`repos/${repository}/commits/${stableBranch}`, { sha: headSha }],
    [`repos/${repository}/commits/${headSha}`, { sha: headSha }],
    [`repos/${repository}/issues?state=open&per_page=100&page=1`, []],
    [
      `repos/${repository}/commits/${headSha}/pulls?per_page=100`,
      [
        {
          number: 7,
          merged_at: "2026-10-02T13:00:00Z",
          merge_commit_sha: headSha,
          base: { ref: stableBranch },
        },
      ],
    ],
    [
      `repos/${repository}/pulls/7`,
      {
        number: 7,
        merged_at: "2026-10-02T13:00:00Z",
        merge_commit_sha: headSha,
        base: { ref: stableBranch },
        head: { sha: prHeadSha },
      },
    ],
    [
      `repos/${repository}/commits/${prHeadSha}/status`,
      {
        statuses: [gateStatus("PR Governance", 1), ciStatus(2), gateStatus("validate-merge", 1)],
      },
    ],
    [
      `repos/${repository}/commits/${headSha}/status`,
      {
        statuses: [ciStatus(3), gateStatus("Main Write Guard", 4)],
      },
    ],
    [`repos/${repository}/statuses/${headSha}?per_page=100`, [gateStatus("Main Write Guard", 4)]],
    [
      "repos/fongap-labs/action-worker/actions/runs/1",
      run(".github/workflows/handle-pr-dispatch.yml", "success", 1),
    ],
    ["repos/fongap-labs/action-worker/actions/runs/2", run(undefined, undefined, 2)],
    ["repos/fongap-labs/action-worker/actions/runs/3", run()],
    [
      "repos/fongap-labs/action-worker/actions/runs/4",
      run(".github/workflows/main-write-guard.yml", "success", 4),
    ],
  ]);
  const requested: string[] = [];
  const reader = {
    async get(path: string): Promise<unknown> {
      requested.push(path);
      if (!paths.has(path)) {
        throw new Error(`unexpected path: ${path}`);
      }
      return attestFixtureResponseForPath(path, paths.get(path));
    },
  } as unknown as GithubReader;
  return { paths, reader, requested };
}

async function exitCodeOf(promise: Promise<unknown>): Promise<number | undefined> {
  try {
    await promise;
  } catch (error) {
    return error instanceof CliError ? error.exitCode : -1;
  }
  return undefined;
}

test("task source gate accepts the default HEAD with verified evidence and a trusted main write", async () => {
  const { reader } = world();
  const check = await validateTaskSource(reader, repository, headSha, fast);
  assert.equal(check.default_branch, stableBranch);
  assert.equal(check.target_branch, stableBranch);
  if (!("main_write" in check)) assert.fail("Expected stable write proof");
  assert.equal(check.main_write.pr_number, 7);
  await validateTaskSource(reader, repository, headSha.toUpperCase(), fast);
});

test("coding tasks cannot execute a main snapshot when dev exists", async () => {
  const { paths, reader, requested } = world();
  for (const name of [stableBranch, developmentBranch]) {
    paths.set(`repos/${repository}/branches/${name}`, {
      name,
      commit: { sha: headSha, commit: { tree: { sha: headSha } } },
    });
  }
  assert.equal(
    await exitCodeOf(validateTaskSource(reader, repository, headSha, fast, stableBranch, true)),
    77
  );
  assert.deepEqual(requested, [
    `repos/${repository}`,
    `repos/${repository}/branches/${stableBranch}`,
    `repos/${repository}/branches/${developmentBranch}`,
  ]);
});

test("dev coding task requires its own trusted write proof and public source", async () => {
  const { paths, reader } = world();
  paths.set(`repos/${repository}`, { default_branch: stableBranch, private: false });
  for (const name of [stableBranch, developmentBranch]) {
    paths.set(`repos/${repository}/branches/${name}`, {
      name,
      commit: { sha: headSha, commit: { tree: { sha: headSha } } },
    });
  }
  paths.set(`repos/${repository}/commits/${developmentBranch}`, { sha: headSha });
  paths.set(`repos/${repository}/issues?state=open&per_page=100&page=1`, []);
  paths.set(`repos/${repository}/commits/${headSha}/status`, {
    statuses: [
      {
        context: "Dev Write Guard",
        state: "success",
        description: `init-v1=${headSha}`,
        target_url: `${controlRuns}3`,
        created_at: "2026-10-02T13:11:10Z",
      },
    ],
  });
  paths.set(
    "repos/fongap-labs/action-worker/actions/runs/3",
    run(".github/workflows/intake.yml", "success", 3)
  );
  assert.deepEqual(
    await validateTaskSource(reader, repository, headSha, fast, developmentBranch, true),
    {
      default_branch: stableBranch,
      target_branch: developmentBranch,
    }
  );
  paths.set(`repos/${repository}/commits/${headSha}/status`, { statuses: [] });
  assert.equal(
    await exitCodeOf(
      validateTaskSource(reader, repository, headSha, fast, developmentBranch, true)
    ),
    75
  );
  paths.set(`repos/${repository}`, { default_branch: stableBranch, private: true });
  assert.equal(
    await exitCodeOf(
      validateTaskSource(reader, repository, headSha, fast, developmentBranch, true)
    ),
    77
  );
});

test("unadmitted task branches fail before source or evidence lookup", async () => {
  const { reader, requested } = world();
  for (const branch of [developmentBranch, "other", ""]) {
    assert.equal(
      await exitCodeOf(validateTaskSource(reader, repository, headSha, fast, branch)),
      77
    );
  }
  assert.deepEqual(requested, []);
});

test("a changed default branch cannot silently retarget a main task", async () => {
  const { paths, reader, requested } = world();
  paths.set(`repos/${repository}`, { default_branch: developmentBranch });
  assert.equal(await exitCodeOf(validateTaskSource(reader, repository, headSha, fast)), 65);
  assert.deepEqual(requested, [`repos/${repository}`]);
});

test("task source gate rejects a ref that is not the current default HEAD without side effects", async () => {
  const { reader, requested } = world();
  assert.equal(await exitCodeOf(validateTaskSource(reader, repository, staleSha, fast)), 75);
  assert.deepEqual(requested, [
    `repos/${repository}`,
    `repos/${repository}/commits/${stableBranch}`,
  ]);
});

test("task source gate rejects malformed requests before any API call", async () => {
  const { reader, requested } = world();
  assert.equal(await exitCodeOf(validateTaskSource(reader, repository, "abc", fast)), 64);
  assert.equal(await exitCodeOf(validateTaskSource(reader, "not a repo", headSha, fast)), 64);
  assert.deepEqual(requested, []);
});

test("task source gate rejects a default HEAD without CI Evidence", async () => {
  const { paths, reader } = world();
  paths.set(`repos/${repository}/commits/${headSha}/status`, { statuses: [] });
  assert.equal(await exitCodeOf(validateTaskSource(reader, repository, headSha, fast)), 65);
});

test("task source gate rejects CI Evidence that points at an unrelated or failed control run", async () => {
  for (const forged of [
    run(".github/workflows/validate-ci.yml"),
    run(".github/workflows/central-ci-dispatch.yml", "failure"),
  ]) {
    const { paths, reader } = world();
    paths.set("repos/fongap-labs/action-worker/actions/runs/3", forged);
    assert.equal(await exitCodeOf(validateTaskSource(reader, repository, headSha, fast)), 65);
  }
});

test("task source gate rejects a commit that is not a trusted main write", async () => {
  const direct = world();
  direct.paths.set(`repos/${repository}/commits/${headSha}/pulls?per_page=100`, []);
  assert.equal(await exitCodeOf(validateTaskSource(direct.reader, repository, headSha, fast)), 65);

  const failedGuard = world();
  const failedStatuses = [
    ciStatus(3),
    { context: "Main Write Guard", state: "failure", target_url: `${controlRuns}4` },
  ];
  failedGuard.paths.set(`repos/${repository}/commits/${headSha}/status`, {
    statuses: failedStatuses,
  });
  failedGuard.paths.set(`repos/${repository}/statuses/${headSha}?per_page=100`, failedStatuses);
  assert.equal(
    await exitCodeOf(validateTaskSource(failedGuard.reader, repository, headSha, fast)),
    65
  );
});
