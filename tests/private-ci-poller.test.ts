import assert from "node:assert/strict";
import { test } from "node:test";
import {
  candidateFromPullRequest,
  decidePollerTask,
  deduplicateCandidates,
  dispatchWithRetry,
  errorReason,
  parsePollerInput,
  pollerPayload,
  requestIdForTask,
  resolvePollerRepositories,
  taskKey,
  type PollerCandidate,
} from "../scripts/private-ci-poller.ts";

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

test("repeated scans are idempotent for the same immutable task", () => {
  const one = candidate();
  assert.deepEqual(deduplicateCandidates([one, { ...one }]), [one]);
  assert.equal(taskKey(one), "fongap-labs/app-source|pull_request|" + baseSha + "|" + headSha);
  assert.equal(requestIdForTask(one), requestIdForTask({ ...one }));
});

test("a new head or base creates a separate task key", () => {
  assert.notEqual(taskKey(candidate()), taskKey(candidate({ headSha: nextHeadSha })));
  assert.notEqual(taskKey(candidate()), taskKey(candidate({ baseSha: nextBaseSha })));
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

test("dispatch retries are bounded and stop after success", async () => {
  let calls = 0;
  await dispatchWithRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error("temporary dispatch failure");
    },
    3,
    async () => undefined
  );
  assert.equal(calls, 3);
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
