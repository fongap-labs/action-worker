import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { GithubHttpError } from "../scripts/github-api.ts";
import { gateContextsForBranch, loadGateContract } from "../scripts/governance-gate-contract.ts";
import {
  candidateFromPullRequest,
  decidePollerTask,
  deduplicateCandidates,
  dispatchWithRetry,
  errorReason,
  observePollerCandidate,
  parsePollerInput,
  pollerPayload,
  readDefaultCandidates,
  requestIdForTask,
  resolvePollerRepositories,
  selectCandidates,
  statusHistoryValues,
  taskKey,
  type PollerCandidate,
} from "../scripts/private-ci-poller.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const nextBaseSha = "c".repeat(40);
const nextHeadSha = "d".repeat(40);

function candidate(overrides: Partial<PollerCandidate> = {}): PollerCandidate {
  return {
    repository: "fongap-labs/app-source",
    eventType: "pull_request",
    prNumber: 7,
    baseSha,
    headSha,
    targetBranch: "main",
    ...overrides,
  };
}

function noResult() {
  return { centralRuns: [], checkCount: 0, centralCheckCount: 0, activeRun: false } as const;
}

test("public repositories are excluded from the private poller scope", () => {
  assert.deepEqual(
    resolvePollerRepositories(
      ["fongap-labs/app-source"],
      [],
      {
        "fongap-labs/app-source": ["pr"],
        "fongap-labs/public": ["pr"],
      }
    ),
    ["fongap-labs/app-source"]
  );
});

test("a successful event driven result is not dispatched again", () => {
  const decision = decidePollerTask({ ...noResult(), finalState: "passed" });
  assert.equal(decision.state, "passed");
  assert.equal(decision.shouldDispatch, false);
});

test("a private task with no central result is dispatched", () => {
  const decision = decidePollerTask(noResult());
  assert.equal(decision.state, "pending");
  assert.equal(decision.shouldDispatch, true);
});

test("a missing source branch workflow does not block central PR polling", async () => {
  const repository = "fongap-labs/delta-suite";
  const targetReader = {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}`) {
        return { full_name: repository, default_branch: "main", private: true };
      }
      if (path === `repos/${repository}/branches/main`) {
        return { commit: { sha: baseSha } };
      }
      if (path === `repos/${repository}/git/commits/${baseSha}`) {
        return { parents: [{ sha: nextBaseSha }] };
      }
      if (path === `repos/${repository}/contents/.github/scripts/central-ci.sh?ref=${baseSha}`) {
        throw new GithubHttpError(404);
      }
      if (path === `repos/${repository}/pulls?state=open&per_page=100&page=1`) {
        return [
          {
            number: 7,
            state: "open",
            author_association: "MEMBER",
            base: { repo: { full_name: repository, private: true }, ref: "main", sha: baseSha },
            head: { repo: { full_name: repository }, sha: headSha },
          },
        ];
      }
      throw new Error(`Unexpected target API request: ${path}`);
    },
  };

  const candidates = await readDefaultCandidates(targetReader, [repository]);

  assert.deepEqual(candidates, [candidate({ repository, prNumber: 7 })]);
});

function privatePull(repository: string, number: number, association: string, login: string, type: string) {
  return {
    number,
    state: "open",
    author_association: association,
    user: { login, type },
    base: { repo: { full_name: repository, private: true }, ref: "main", sha: baseSha },
    head: { repo: { full_name: repository, private: true }, sha: headSha },
  };
}

test("private polling excludes unauthorized PRs before selecting the bounded dispatch window", async () => {
  const repository = "fongap-labs/delta-suite";
  const targetReader = {
    async get(path: string): Promise<unknown> {
      if (path === `repos/${repository}`) return { full_name: repository, default_branch: "main", private: true };
      if (path === `repos/${repository}/branches/main`) throw new GithubHttpError(404);
      if (path === `repos/${repository}/pulls?state=open&per_page=100&page=1`) return [
        privatePull(repository, 1, "NONE", "dependabot[bot]", "Bot"),
        privatePull(repository, 2, "NONE", "external-user", "User"),
        privatePull(repository, 3, "NONE", "other-bot[bot]", "Bot"),
        privatePull(repository, 4, "NONE", "fongap-ops[bot]", "User"),
        privatePull(repository, 5, "MEMBER", "maintainer", "User"),
        privatePull(repository, 6, "NONE", "fongap-ops[bot]", "Bot"),
      ];
      throw new Error(`Unexpected target API request: ${path}`);
    },
  };
  let blocked = 0;
  let skipped = 0;
  const candidates = await readDefaultCandidates(targetReader, [repository], () => { skipped += 1; }, () => { blocked += 1; });
  assert.equal(skipped, 1);
  assert.equal(blocked, 4);
  assert.deepEqual(selectCandidates(candidates, 4, 0).map((item) => item.prNumber), [5, 6]);
});

test("manual force cannot bypass private PR trust or uncertain repository visibility", () => {
  const repository = "fongap-labs/delta-suite";
  const input = { repository, prNumber: 7, force: true };
  const unauthorized = privatePull(repository, 7, "NONE", "dependabot[bot]", "Bot");
  assert.throws(() => candidateFromPullRequest(repository, unauthorized, input), /authorization/);
  const falseVisibility = { ...unauthorized, base: { ...unauthorized.base, repo: { full_name: repository, private: false } } };
  assert.throws(() => candidateFromPullRequest(repository, falseVisibility, input), /Private PR repository visibility/);
  const unknown = { ...unauthorized, author_association: undefined, user: undefined };
  assert.throws(() => candidateFromPullRequest(repository, unknown, input), /authorization/);
  const allowed = privatePull(repository, 7, "COLLABORATOR", "maintainer", "User");
  assert.equal(candidateFromPullRequest(repository, allowed, input).headSha, headSha);
});

test("a signed failure for an older base does not suppress the current PR dispatch", async () => {
  const previousCandidate = candidate();
  const currentCandidate = candidate({ baseSha: nextBaseSha });
  const context = gateContextsForBranch(
    loadGateContract(),
    currentCandidate.repository,
    currentCandidate.targetBranch
  ).ci_evidence;
  const runId = 42001;
  const targetUrl = `https://github.com/fongap-labs/action-worker/actions/runs/${runId}`;
  const statuses = attestFixtureStatuses(
    [
      {
        state: "failure",
        context,
        description: "Central CI stopped before running tests",
        target_url: targetUrl,
        created_at: "2026-12-21T10:00:00Z",
      },
    ],
    currentCandidate.repository,
    currentCandidate.headSha
  );
  const previousRun = {
    id: runId,
    name: `Central CI ${requestIdForTask(previousCandidate)}`,
    display_title: `Central CI ${requestIdForTask(previousCandidate)}`,
    path: ".github/workflows/central-ci-dispatch.yml",
    event: "repository_dispatch",
    status: "completed",
    conclusion: "failure",
    repository: { full_name: "fongap-labs/action-worker" },
  };
  const targetReader = {
    async get(path: string): Promise<unknown> {
      if (path.endsWith("/status")) return { statuses };
      if (path.endsWith("/statuses?per_page=100")) return statuses;
      if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [] };
      throw new Error(`Unexpected target API request: ${path}`);
    },
  };
  const controlReader = {
    async get(path: string): Promise<unknown> {
      if (path.includes("/actions/workflows/central-ci-dispatch.yml/runs?")) {
        return { workflow_runs: [] };
      }
      if (path === `repos/fongap-labs/action-worker/actions/runs/${runId}`) return previousRun;
      throw new Error(`Unexpected control API request: ${path}`);
    },
  };

  const observation = await observePollerCandidate(
    targetReader,
    controlReader,
    currentCandidate,
    requestIdForTask(currentCandidate),
    "fongap-labs/action-worker"
  );

  assert.equal(observation.finalState, undefined);
  assert.equal(decidePollerTask(observation).shouldDispatch, true);
});

test("repeated scans are idempotent for the same immutable task", () => {
  const one = candidate();
  assert.deepEqual(deduplicateCandidates([one, { ...one }]), [one]);
  assert.equal(taskKey(one), "fongap-labs/app-source|pull_request|7|main|" + baseSha + "|" + headSha);
  assert.equal(requestIdForTask(one), requestIdForTask({ ...one }));
});

test("PR number, target branch, head and base create separate task keys", () => {
  assert.notEqual(taskKey(candidate()), taskKey(candidate({ prNumber: 8 })));
  assert.notEqual(taskKey(candidate()), taskKey(candidate({ targetBranch: "stable" })));
  assert.notEqual(taskKey(candidate()), taskKey(candidate({ headSha: nextHeadSha })));
  assert.notEqual(taskKey(candidate()), taskKey(candidate({ baseSha: nextBaseSha })));
  assert.equal(deduplicateCandidates([candidate(), candidate({ prNumber: 8 })]).length, 2);
});

test("bounded poller windows rotate so later private tasks are selected", () => {
  const candidates = Array.from({ length: 6 }, (_, index) => candidate({ prNumber: index + 1 }));
  assert.deepEqual(selectCandidates(candidates, 4, 0).map((item) => item.prNumber), [1, 2, 3, 4]);
  assert.deepEqual(selectCandidates(candidates, 4, 1).map((item) => item.prNumber), [2, 3, 4, 5]);
  assert.deepEqual(selectCandidates(candidates, 4, 2).map((item) => item.prNumber), [3, 4, 5, 6]);
});

test("poller accepts both the statuses endpoint array and combined status object", () => {
  const pending = { state: "pending", context: "ci_evidence" };
  assert.deepEqual(statusHistoryValues([pending]), [pending]);
  assert.deepEqual(statusHistoryValues({ statuses: [pending] }), [pending]);
  assert.deepEqual(statusHistoryValues({}), []);
});

test("closed PRs fail closed", () => {
  assert.throws(
    () =>
      candidateFromPullRequest(
        "fongap-labs/app-source",
        {
          number: 7,
          state: "closed",
          base: { ref: "main", sha: baseSha, repo: { full_name: "fongap-labs/app-source" } },
          head: { sha: headSha, repo: { full_name: "fongap-labs/app-source" } },
        },
        { repository: "fongap-labs/app-source", force: false }
      ),
    /closed/
  );
});

test("dispatch retries transient server errors and stop after success", async () => {
  let calls = 0;
  await dispatchWithRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new GithubHttpError(503);
    },
    3,
    async () => undefined
  );
  assert.equal(calls, 3);
});

test("dispatch does not retry permission or validation failures", async () => {
  for (const status of [401, 403, 404, 422]) {
    let calls = 0;
    await assert.rejects(
      dispatchWithRetry(async () => { calls += 1; throw new GithubHttpError(status); }, 3, async () => undefined),
      /bounded retry policy/
    );
    assert.equal(calls, 1, String(status));
  }
});

test("an active central run suppresses a duplicate scan", () => {
  const decision = decidePollerTask({ ...noResult(), activeRun: true });
  assert.equal(decision.state, "running");
  assert.equal(decision.shouldDispatch, false);
});

test("permission failures are classified without exposing credentials", () => {
  const reason = errorReason(new Error("Bearer private-token-value was rejected"), "private-token-value");
  assert.equal(reason, "Error");
  assert.doesNotMatch(reason, /private-token-value/);
});

test("poller diagnostics use opaque task IDs and omit private repository and commit identities", () => {
  const source = readFileSync("scripts/private-ci-poller.ts", "utf8");
  assert.match(source, /Private CI poller task id=\$\{taskId\}/);
  assert.match(source, /Private CI poller failed task_id=\$\{requestIdForTask\(candidate\)\}/);
  assert.doesNotMatch(source, /Private CI poller task repository=\$\{candidate\.repository\}/);
  assert.doesNotMatch(source, /failed repository=\$\{candidate\.repository\}.*base_sha=/);
});

test("manual force requests revalidate a completed result", () => {
  const decision = decidePollerTask({ ...noResult(), finalState: "passed" }, true);
  assert.equal(decision.shouldDispatch, true);
  const payload = pollerPayload(candidate(), "manual", true);
  assert.equal(payload.event_type, "run-central-ci");
  assert.equal((payload.client_payload as Record<string, unknown>).source, "manual");
  assert.equal((payload.client_payload as Record<string, unknown>).force, true);
});

test("poller payload carries the complete immutable identity", () => {
  const payload = pollerPayload(candidate(), "poller");
  const body = payload.client_payload as Record<string, unknown>;
  assert.equal(body.schema_version, "1");
  assert.equal(body.base_sha, baseSha);
  assert.equal(body.head_sha, headSha);
  assert.equal(body.pr_number, 7);
  assert.equal(body.target_branch, "main");
  assert.equal(body.source, "poller");
  assert.match(String(body.request_id), /^central-ci-[0-9a-f]{64}$/);
});

test("manual SHA input requires both complete SHAs", () => {
  assert.throws(
    () =>
      parsePollerInput({
        AW_POLLER_REPOSITORY: "fongap-labs/app-source",
        AW_POLLER_BASE_SHA: baseSha,
      }),
    /both base_sha and head_sha/
  );
});
