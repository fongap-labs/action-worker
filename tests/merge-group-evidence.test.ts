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
  verifyCentralMergeGroupEvidence,
  verifyLiveQueuedMergeGroupEvidence,
  verifyReusablePrCiForQueue,
} from "../scripts/merge-group-evidence.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";
import {
  defaultBranch,
  repositoryBranches,
  supportsChannel,
} from "../scripts/branch-publication-policy.ts";

const controlRepository = "fongap-labs/action-worker";
const repository = "fongap-labs/plugins";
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

const current = async () => approved;

test("central queue evidence approves only the combined commit still queued for the PR", async () => {
  const expected = {
    baseRef: `refs/heads/${betaBranch}`,
    baseSha: approved.baseSha,
    headRef,
    headSha: queueSha,
  };
  assert.deepEqual(await listPullQueueRefs(queue(), approved), [expected]);
  assert.deepEqual(
    await verifyCentralMergeGroupEvidence(queue(), approved, controlRepository, current),
    expected
  );
});

test("later queue entries require full signed group CI and an ancestor of the current base", async () => {
  const commitPath = `${prefix}/git/commits/${queueSha}`;
  const comparisonPath = `${prefix}/compare/${approved.baseSha}...${otherSha}`;
  const combined = { sha: queueSha, parents: [{ sha: otherSha }, { sha: approved.headSha }], tree: { sha: otherSha } };
  const overrides = {
    [commitPath]: combined,
    [comparisonPath]: { status: "ahead", merge_base_commit: { sha: approved.baseSha } },
    [`${prefix}/commits/${approved.headSha}/status`]: evidence(prCiScopeDescription(approved), { sha: approved.headSha }),
  };
  assert.ok(await verifyCentralMergeGroupEvidence(queue(overrides), approved, controlRepository, current));
  assert.equal(await verifyReusablePrCiForQueue(queue(overrides), approved, controlRepository), undefined);
  for (const change of [
    { [comparisonPath]: { status: "diverged", merge_base_commit: { sha: approved.baseSha } } },
    { [comparisonPath]: { status: "ahead", merge_base_commit: { sha: otherSha } } },
    { [commitPath]: { ...combined, parents: [{ sha: otherSha }, { sha: otherSha }] } },
    { [statusPath]: evidence(prCiScopeDescription(approved)) },
  ]) {
    assert.equal(await verifyCentralMergeGroupEvidence(queue({ ...overrides, ...change }), approved, controlRepository, current), undefined);
  }
});

test("central queue evidence rejects PR scope, unsigned, foreign and stale queue proofs", async () => {
  const queueDescription = mergeGroupCiScopeDescription(queueScope);
  const otherPrRef = `refs/heads/gh-readonly-queue/${betaBranch}/pr-639-${approved.headSha}`;
  for (const overrides of [
    { [statusPath]: evidence(prCiScopeDescription(approved)) },
    { [statusPath]: evidence(queueDescription, { signed: false }) },
    { [statusPath]: evidence(queueDescription, { sha: otherSha }) },
    { [statusPath]: evidence(queueDescription, { context: "CI Evidence" }) },
    {
      [statusPath]: evidence(mergeGroupCiScopeDescription({ ...queueScope, baseSha: otherSha })),
    },
    { [statusPath]: undefined },
    { [matchingPath]: undefined },
    { [matchingPath]: [] },
    { [matchingPath]: [queueRef(otherPrRef)] },
    { [matchingPath]: [{ ref: headRef, object: { type: "tag", sha: queueSha } }] },
    { [matchingPath]: [queueRef(headRef, otherSha)] },
    { [refPath]: queueRef(headRef, otherSha) },
    { [refPath]: undefined },
  ]) {
    assert.equal(
      await verifyCentralMergeGroupEvidence(queue(overrides), approved, controlRepository, current),
      undefined
    );
  }
  for (const readCurrent of [
    async () => undefined,
    async () => ({ ...approved, headSha: otherSha }),
  ]) {
    assert.equal(
      await verifyCentralMergeGroupEvidence(queue(), approved, controlRepository, readCurrent),
      undefined
    );
  }
});

test("verified PR CI is reusable only for a queued commit with the identical tree", async () => {
  const headStatusPath = `${prefix}/commits/${approved.headSha}/status`;
  const expected = {
    baseRef: `refs/heads/${betaBranch}`,
    baseSha: approved.baseSha,
    headRef,
    headSha: queueSha,
  };
  const reusable = queue({
    [headStatusPath]: evidence(prCiScopeDescription(approved), { sha: approved.headSha }),
  });
  assert.deepEqual(
    await verifyReusablePrCiForQueue(reusable, approved, controlRepository),
    expected
  );
  for (const overrides of [
    { [headStatusPath]: undefined },
    {
      [headStatusPath]: evidence(prCiScopeDescription(approved), {
        sha: approved.headSha,
        signed: false,
      }),
    },
    { [headStatusPath]: evidence("scope-v1=foreign", { sha: approved.headSha }) },
    {
      [headStatusPath]: evidence(prCiScopeDescription(approved), {
        sha: approved.headSha,
        context: "CI Evidence",
      }),
    },
    {
      [`${prefix}/git/commits/${queueSha}`]: {
        sha: queueSha,
        parents: [{ sha: approved.baseSha }],
        tree: { sha: otherSha },
      },
    },
    { [matchingPath]: [] },
  ]) {
    assert.equal(
      await verifyReusablePrCiForQueue(
        queue({
          [headStatusPath]: evidence(prCiScopeDescription(approved), { sha: approved.headSha }),
          ...overrides,
        }),
        approved,
        controlRepository
      ),
      undefined
    );
  }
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
