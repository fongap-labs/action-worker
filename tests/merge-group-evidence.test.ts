import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hasVerifiedControlStatus } from "../scripts/ci-evidence.ts";
import {
  mergeGroupCiScopeDescription,
  type PrCiScope,
  prCiScopeDescription,
} from "../scripts/ci-scope-receipt.ts";
import {
  listPullQueueRefs,
  verifyLiveQueuedMergeGroupEvidence,
  hasCompletedQueueDelivery,
} from "../scripts/merge-group-evidence.ts";
import { prTitleFingerprint } from "../scripts/pr-title-fingerprint.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";
import {
  defaultBranch,
  repositoryBranches,
  supportsChannel,
} from "../scripts/branch-publication-policy.ts";

const controlRepository = "fongap-labs/action-worker";
const repository = "fongap-labs/ai-gateway";
const stableBranch = defaultBranch(repository);
const betaBranch = repositoryBranches(repository).find((record) =>
  supportsChannel(repository, record.branch, "beta")
)!.branch;
const approved: PrCiScope = {
  repository,
  prNumber: 638,
  targetBranch: betaBranch,
  baseSha: "a".repeat(40),
  headSha: "c".repeat(40),
  mergeSha: "d".repeat(40),
};
const queueSha = "b".repeat(40);
const otherSha = "e".repeat(40);
const tree = "f".repeat(40);
const headRef = `refs/heads/gh-readonly-queue/${betaBranch}/pr-638-${approved.headSha}`;
const prefix = `repos/${repository}`;
const matchingPath =
  `${prefix}/git/matching-refs/heads/gh-readonly-queue/${betaBranch}/pr-638-`;
const refPath = `${prefix}/git/ref/${headRef.slice("refs/".length)}`;
const statusPath = `${prefix}/commits/${queueSha}/status`;
const queueScope = {
  repository,
  targetBranch: betaBranch,
  headRef,
  baseSha: approved.baseSha,
  headSha: queueSha,
};
const run = {
  id: 42,
  repository: { full_name: controlRepository },
  path: ".github/workflows/central-ci-dispatch.yml",
  head_branch: stableBranch,
  status: "completed",
  conclusion: "success",
  run_started_at: "2026-10-02T13:10:15Z",
  updated_at: "2026-10-02T13:11:57Z",
};

function evidence(
  description: string,
  options: { context?: string; sha?: string; signed?: boolean } = {}
) {
  const raw = {
    statuses: [
      {
        context: options.context ?? "Next CI Evidence",
        state: "success",
        description,
        target_url: `https://github.com/${controlRepository}/actions/runs/42`,
        created_at: "2026-10-02T13:11:43Z",
      },
    ],
  };
  return options.signed === false
    ? raw
    : attestFixtureStatuses(raw, repository, options.sha ?? queueSha);
}

function queueRef(ref = headRef, sha = queueSha) {
  return { ref, object: { type: "commit", sha } };
}

function queue(overrides: Record<string, unknown> = {}) {
  const responses = new Map<string, unknown>([
    [matchingPath, [queueRef()]],
    [refPath, queueRef()],
    [
      `${prefix}/git/commits/${queueSha}`,
      { sha: queueSha, parents: [{ sha: approved.baseSha }], tree: { sha: tree } },
    ],
    [`${prefix}/git/commits/${approved.mergeSha}`, { sha: approved.mergeSha, tree: { sha: tree } }],
    [statusPath, evidence(mergeGroupCiScopeDescription(queueScope))],
    [`repos/${controlRepository}/actions/runs/42`, run],
  ]);
  for (const [path, value] of Object.entries(overrides)) {
    if (value === undefined) responses.delete(path);
    else responses.set(path, value);
  }
  return {
    get: async (path: string): Promise<unknown> => {
      if (!responses.has(path)) throw new CliError(`gh: Not Found (HTTP 404) ${path}`, 1);
      return responses.get(path);
    },
  };
}

const otherPrRef = `refs/heads/gh-readonly-queue/${betaBranch}/pr-639-${approved.headSha}`;

test("queue refs list only the combined commits still queued for the approved PR", async () => {
  const expected = {
    baseRef: `refs/heads/${betaBranch}`,
    baseSha: approved.baseSha,
    headRef,
    headSha: queueSha,
  };
  assert.deepEqual(await listPullQueueRefs(queue(), approved), [expected]);
  for (const matching of [
    undefined,
    [],
    [queueRef(otherPrRef)],
    [{ ref: headRef, object: { type: "tag", sha: queueSha } }],
  ]) {
    assert.deepEqual(await listPullQueueRefs(queue({ [matchingPath]: matching }), approved), []);
  }
  assert.deepEqual(
    await listPullQueueRefs(queue({ [matchingPath]: [queueRef(headRef, otherSha)] }), approved),
    [{ ...expected, headSha: otherSha }]
  );
});

test("native and intake duplicate delivery reuse only completed identical queue evidence and gate", async () => {
  const controlSha = "9".repeat(40);
  const currentRunId = 43;
  const title = "Fix queue receipt";
  const runUrl = `https://github.com/${controlRepository}/actions/runs/42`;
  const pullPath = `${prefix}/pulls/${approved.prNumber}`;
  const branchPath = `${prefix}/git/ref/heads/${betaBranch}`;
  const runPath = `repos/${controlRepository}/actions/runs/42`;
  const queueStatus = {
    context: "Next CI Evidence", state: "success",
    description: mergeGroupCiScopeDescription(queueScope),
    target_url: runUrl, created_at: "2026-10-02T13:11:43Z",
  };
  const gate = {
    context: "validate-merge-next", state: "success",
    description: `title-sha256=${prTitleFingerprint(title)} `,
    target_url: runUrl, created_at: "2026-10-02T13:11:44Z",
  };
  const signed = attestFixtureStatuses({ statuses: [queueStatus, gate] }, repository, queueSha);
  const actualRun = { ...run, head_sha: controlSha, event: "repository_dispatch", run_attempt: 1 };
  const pull = {
    number: approved.prNumber, state: "open", draft: false, merged: false, title,
    base: { ref: betaBranch }, head: { sha: approved.headSha },
  };
  const fixture = {
    [pullPath]: pull,
    [branchPath]: queueRef(`refs/heads/${betaBranch}`, approved.baseSha),
    [statusPath]: signed,
    [runPath]: actualRun,
  };
  const check = (overrides: Record<string, unknown> = {}, firstStatus: unknown = signed,
    candidateControl = controlSha, candidateRun = currentRunId) => hasCompletedQueueDelivery(
      queue({ ...fixture, ...overrides }), queueScope, controlRepository,
      candidateControl, candidateRun, firstStatus
    );
  assert.equal(await check(), true);
  // Different delivery IDs intentionally are not inputs. A different policy,
  // attempt, gate URL, signature, title, target or queue head cannot reuse it.
  for (const overrides of [
    { [runPath]: { ...actualRun, head_sha: otherSha } },
    { [runPath]: { ...actualRun, conclusion: "failure" } },
    { [runPath]: { ...actualRun, status: "in_progress" } },
    { [runPath]: { ...actualRun, run_attempt: 2 } },
    { [runPath]: { ...actualRun, path: ".github/workflows/handle-pr-dispatch.yml" } },
    { [runPath]: { ...actualRun, event: "push" } },
    { [pullPath]: { ...pull, title: "Changed title" } },
    { [pullPath]: { ...pull, draft: true } },
    { [refPath]: queueRef(headRef, otherSha) },
    { [statusPath]: attestFixtureStatuses({ statuses: [{ ...queueStatus, state: "pending" }, gate] }, repository, queueSha) },
  ]) {
    assert.equal(await check(overrides), false);
  }
  for (const firstStatus of [
    { statuses: [queueStatus, gate] },
    attestFixtureStatuses({ statuses: [queueStatus] }, repository, queueSha),
    attestFixtureStatuses({ statuses: [{ ...queueStatus, description: prCiScopeDescription(approved) }, gate] }, repository, queueSha),
    attestFixtureStatuses({ statuses: [queueStatus, { ...gate, target_url: runUrl + "0" }] }, repository, queueSha),
  ]) assert.equal(await check({}, firstStatus), false);
  assert.equal(await check({}, signed, otherSha), false);
  assert.equal(await check({}, signed, controlSha, 42), false);
});

test("queue-scoped Dev CI Evidence counts only when the caller names the verified queue scope", async () => {
  const reader = queue();
  const statuses = await reader.get(statusPath);
  const options = {
    controlRepository,
    targetRepository: repository,
    targetSha: queueSha,
    runAttempts: 1,
    retryDelayMs: 0,
  };
  const verify = (extra: Record<string, unknown>) =>
    hasVerifiedControlStatus(reader, statuses, "Next CI Evidence", { ...options, ...extra });
  assert.equal(await verify({ expectedMergeGroupScope: queueScope }), true);
  assert.equal(await verify({}), false);
  assert.equal(
    await verify({ expectedMergeGroupScope: queueScope, expectedPrScope: approved }),
    false
  );
  assert.equal(
    await verify({ expectedMergeGroupScope: { ...queueScope, headSha: otherSha } }),
    false
  );
  assert.equal(
    await verify({
      expectedMergeGroupScope: {
        ...queueScope,
        targetBranch: stableBranch,
        headRef: headRef.replace(`/${betaBranch}/`, `/${stableBranch}/`),
      },
    }),
    false
  );
});

test("live queue gate evidence accepts an active-run status on the exact rebuilt group", async () => {
  const mainBranch = defaultBranch(repository);
  const oldBase = "1".repeat(40);
  const currentBase = "2".repeat(40);
  const prHead = "3".repeat(40);
  const queueHead = "4".repeat(40);
  const queueRefName = `refs/heads/gh-readonly-queue/${mainBranch}/pr-638-${currentBase}`;
  const refPath = `${prefix}/git/ref/${queueRefName.slice("refs/".length)}`;
  const branchPath = `${prefix}/git/ref/heads/${mainBranch}`;
  const commitPath = `${prefix}/git/commits/${queueHead}`;
  const statusesPath = `${prefix}/commits/${queueHead}/status`;
  const runUrl = `https://github.com/${controlRepository}/actions/runs/77`;
  const queueScope = {
    repository,
    targetBranch: mainBranch,
    headRef: queueRefName,
    baseSha: currentBase,
    headSha: queueHead,
  };
  const statuses = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "CI Evidence",
          state: "success",
          description: mergeGroupCiScopeDescription(queueScope),
          target_url: runUrl,
          created_at: "2026-10-02T13:11:43Z",
        },
      ],
    },
    repository,
    queueHead
  );
  const live = new Map<string, unknown>([
    [refPath, { ref: queueRefName, object: { type: "commit", sha: queueHead } }],
    [branchPath, { ref: `refs/heads/${mainBranch}`, object: { type: "commit", sha: currentBase } }],
    [commitPath, { sha: queueHead, parents: [{ sha: currentBase }, { sha: prHead }] }],
    [statusesPath, statuses],
    [
      `repos/${controlRepository}/actions/runs/77`,
      {
        id: 77,
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        head_branch: mainBranch,
        status: "in_progress",
        conclusion: null,
        run_started_at: "2026-10-02T13:10:15Z",
        updated_at: "2026-10-02T13:12:00Z",
      },
    ],
  ]);
  const reader = {
    get: async (path: string): Promise<unknown> => {
      if (!live.has(path)) throw new CliError(`gh: Not Found (HTTP 404) ${path}`, 1);
      return live.get(path);
    },
  };
  const options = {
    repository,
    targetBranch: mainBranch,
    prNumber: 638,
    prHeadSha: prHead,
    baseSha: currentBase,
    headSha: queueHead,
    mergeGroupRef: queueRefName,
    controlRepository,
    activeControlRunUrl: runUrl,
  };
  assert.deepEqual(await verifyLiveQueuedMergeGroupEvidence(reader, options), {
    targetUrl: runUrl,
  });
  assert.equal(await verifyLiveQueuedMergeGroupEvidence(reader, { ...options, activeControlRunUrl: undefined }), undefined);
  assert.equal(await verifyLiveQueuedMergeGroupEvidence(reader, { ...options, baseSha: oldBase }), undefined);
  live.set(branchPath, { ref: `refs/heads/${mainBranch}`, object: { type: "commit", sha: oldBase } });
  assert.equal(await verifyLiveQueuedMergeGroupEvidence(reader, options), undefined);
  const liveMainHead = "5".repeat(40);
  const branchAdvanceCompare = `${prefix}/compare/${liveMainHead}...${currentBase}`;
  live.set(branchPath, { ref: `refs/heads/${mainBranch}`, object: { type: "commit", sha: liveMainHead } });
  live.set(branchAdvanceCompare, {
    status: "ahead",
    merge_base_commit: { sha: liveMainHead },
  });
  live.set(
    `${prefix}/git/commits/${queueHead}`,
    { sha: queueHead, parents: [{ sha: currentBase }] }
  );
  assert.deepEqual(await verifyLiveQueuedMergeGroupEvidence(reader, options), {
    targetUrl: runUrl,
  });
  live.set(branchAdvanceCompare, {
    status: "diverged",
    merge_base_commit: { sha: liveMainHead },
  });
  assert.equal(await verifyLiveQueuedMergeGroupEvidence(reader, options), undefined);
});

test("merge queue gate is published event-driven without runner polling", () => {
  const policy = JSON.parse(readFileSync("policies/rulesets.json", "utf8")) as {
    merge_queue: { parameters: Record<string, unknown> };
  };
  assert.equal(policy.merge_queue.parameters.check_response_timeout_minutes, 30);
  const dispatch = readFileSync(".github/workflows/handle-pr-dispatch.yml", "utf8");
  assert.doesNotMatch(dispatch, /^  dev-merge:$/m);
  assert.match(dispatch, /timeout-minutes: 10/);
  const central = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.match(central, /node scripts\/publish-merge-group-gate\.ts/);
});
