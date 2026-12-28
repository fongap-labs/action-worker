import assert from "node:assert/strict";
import { test } from "node:test";
import { prCiScopeDescription, type PrCiScope } from "../scripts/ci-scope-receipt.ts";
import {
  MERGE_QUEUE_LEASE_MS,
  type MergeQueueEntry,
  mergeQueueDispatchPayload,
  scanMergeQueues,
} from "../scripts/intake-merge-queues.ts";
import { CliError } from "../scripts/runtime-command.ts";
import { attestFixtureResponseForPath } from "./attested-status-fixtures.ts";

const controlRepository = "fongap-labs/action-worker";
const repository = "fongap-labs/ai-gateway";
const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const prHeadSha = "cccccccccccccccccccccccccccccccccccccccc";
const mergeSha = "dddddddddddddddddddddddddddddddddddddddd";
const treeSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const headRef = `refs/heads/gh-readonly-queue/next/pr-638-${prHeadSha}`;
const runUrl = `https://github.com/${controlRepository}/actions/runs/55`;

type Fixture = {
  isPrivate?: boolean;
  statuses?: Record<string, unknown>[];
  runStatus?: string;
  refs?: unknown;
  reusePrCi?: boolean;
  queueTree?: string;
  previousQueueSha?: string;
};

function reader(fixture: Fixture = {}) {
  const paths: string[] = [];
  return {
    paths,
    async get(path: string): Promise<unknown> {
      paths.push(path);
      if (path === `repos/${repository}`) return { private: fixture.isPrivate ?? false };
      if (path === `repos/${repository}/branches/next`) {
        return { name: "next", commit: { sha: baseSha } };
      }
      if (path === `repos/${repository}/git/matching-refs/heads/gh-readonly-queue`) {
        return (
          fixture.refs ?? [
            { ref: headRef, object: { type: "commit", sha: headSha } },
            { ref: "refs/heads/gh-readonly-queue/next/not-a-queue", object: { type: "commit" } },
          ]
        );
      }
      if (
        path === `repos/${repository}/git/matching-refs/heads/gh-readonly-queue/next/pr-638-`
      ) {
        return [{ ref: headRef, object: { type: "commit", sha: headSha } }];
      }
      if (path === `repos/${repository}/git/ref/heads/gh-readonly-queue/next/pr-638-${prHeadSha}`) {
        return { ref: headRef, object: { type: "commit", sha: headSha } };
      }
      if (path === `repos/${repository}/git/commits/${headSha}`) {
        return {
          sha: headSha,
          parents: fixture.previousQueueSha ? [{ sha: fixture.previousQueueSha }, { sha: prHeadSha }] : [{ sha: baseSha }],
          tree: { sha: fixture.queueTree ?? treeSha },
        };
      }
      if (path === `repos/${repository}/commits/${headSha}/status`) {
        return attestFixtureResponseForPath(path, { statuses: fixture.statuses ?? [] });
      }
      if (path === `repos/${controlRepository}/actions/runs/55`) {
        if (fixture.reusePrCi) {
          return {
            id: 55,
            repository: { full_name: controlRepository },
            path: ".github/workflows/central-ci-dispatch.yml",
            head_branch: "main",
            status: "completed",
            conclusion: "success",
            run_started_at: "2026-10-02T13:10:15Z",
            updated_at: "2026-10-02T13:11:57Z",
          };
        }
        return { id: 55, status: fixture.runStatus ?? "completed" };
      }
      if (fixture.reusePrCi && path === `repos/${repository}/pulls/638`) {
        return {
          number: 638,
          state: "open",
          draft: false,
          mergeable: true,
          base: { ref: "next", sha: baseSha, repo: { full_name: repository, private: false } },
          head: { ref: "task/example", sha: prHeadSha, repo: { full_name: repository } },
        };
      }
      if (fixture.reusePrCi && path === `repos/${repository}/git/ref/pull/638/merge`) {
        return { ref: "refs/pull/638/merge", object: { type: "commit", sha: mergeSha } };
      }
      if (fixture.reusePrCi && path === `repos/${repository}/git/commits/${mergeSha}`) {
        return {
          sha: mergeSha,
          parents: [{ sha: baseSha }, { sha: prHeadSha }],
          tree: { sha: treeSha },
        };
      }
      if (fixture.reusePrCi && path === `repos/${repository}/commits/${prHeadSha}/status`) {
        const scope: PrCiScope = {
          repository,
          prNumber: 638,
          targetBranch: "next",
          baseSha,
          headSha: prHeadSha,
          mergeSha,
        };
        return attestFixtureResponseForPath(path, {
          statuses: [
            {
              context: "Next CI Evidence",
              state: "success",
              description: prCiScopeDescription(scope),
              target_url: runUrl,
              created_at: "2026-10-02T13:11:43Z",
            },
          ],
        });
      }
      throw new CliError(`gh: Not Found (HTTP 404) ${path}`, 1);
    },
  };
}

test("merge queue intake dispatches a queued commit that has no central verdict", async () => {
  const dispatched: MergeQueueEntry[] = [];
  const reserved: string[] = [];
  const result = await scanMergeQueues(
    { [repository]: ["pr"], [controlRepository]: ["pr"] },
    reader(),
    async (entry) => {
      dispatched.push(entry);
    },
    controlRepository,
    async (target, sha, context) => {
      reserved.push(`${target}@${sha}:${context}`);
    }
  );
  assert.equal(result.repositories, 1);
  assert.equal(result.queued_commits, 1);
  assert.equal(result.dispatched, 1);
  assert.deepEqual(reserved, [`${repository}@${headSha}:Next CI Evidence`]);
  assert.deepEqual(dispatched, [
    { repository, targetBranch: "next", prNumber: 638, headRef, headSha, baseSha },
  ]);
  const payload = mergeQueueDispatchPayload(dispatched[0]!);
  assert.equal(payload.target_branch, "next");
  assert.equal(payload.head_ref, headRef);
  assert.equal(payload.merge_group_base_sha, baseSha);
  assert.equal(payload.head_sha, headSha);
});

test("later queue entries retain the target branch base rather than the previous queue commit", async () => {
  const dispatched: MergeQueueEntry[] = [];
  await scanMergeQueues(
    { [repository]: ["pr"] }, reader({ previousQueueSha: treeSha }),
    async (entry) => { dispatched.push(entry); }, controlRepository
  );
  assert.equal(dispatched[0]?.baseSha, baseSha);
});

test("merge queue intake leaves a queued commit with a merge gate verdict alone", async () => {
  let dispatched = 0;
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    reader({
      statuses: [
        { context: "validate-merge-next", state: "failure", target_url: runUrl },
        { context: "Next CI Evidence", state: "failure", target_url: runUrl },
      ],
    }),
    async () => {
      dispatched += 1;
    },
    controlRepository
  );
  assert.equal(dispatched, 0);
  assert.equal(result.already_processed, 1);
});

test("merge queue intake requires queue CI even when a verified PR has the same tree", async () => {
  let dispatched = 0;
  let reserved = 0;
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    reader({ reusePrCi: true }),
    async () => {
      dispatched += 1;
    },
    controlRepository,
    async () => {
      reserved += 1;
    }
  );
  assert.equal(dispatched, 1);
  assert.equal(reserved, 1);
  assert.equal(result.dispatched, 1);
});

test("merge queue intake runs queue CI when the queued tree differs from verified PR CI", async () => {
  let dispatched = 0;
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    reader({ reusePrCi: true, queueTree: "9".repeat(40) }),
    async () => {
      dispatched += 1;
    },
    controlRepository
  );
  assert.equal(dispatched, 1);
  assert.equal(result.dispatched, 1);
});

test("merge queue intake never repeats CI after central queue evidence succeeds", async () => {
  let dispatched = 0;
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    reader({
      runStatus: "completed",
      statuses: [
        {
          context: "Next CI Evidence",
          state: "success",
          description: "queue-v1=verified",
          target_url: runUrl,
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    async () => {
      dispatched += 1;
    },
    controlRepository,
    async () => {
      throw new Error("successful evidence must not reserve another run");
    },
    "",
    Date.parse("2026-01-01T00:00:00Z") + MERGE_QUEUE_LEASE_MS + 1_000
  );
  assert.equal(dispatched, 0);
  assert.equal(result.in_flight, 1);
});

test("merge queue intake waits while a central run holds the queued commit lease", async () => {
  let dispatched = 0;
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    reader({
      runStatus: "in_progress",
      statuses: [
        {
          context: "Next CI Evidence",
          state: "pending",
          target_url: runUrl,
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    async () => {
      dispatched += 1;
    },
    controlRepository
  );
  assert.equal(dispatched, 0);
  assert.equal(result.in_flight, 1);
});

test("merge queue intake retries an expired lease whose run has finished", async () => {
  const updatedAt = "2026-01-01T00:00:00Z";
  const fixture = reader({
    statuses: [
      { context: "Next CI Evidence", state: "pending", target_url: runUrl, updated_at: updatedAt },
    ],
  });
  const fresh = await scanMergeQueues(
    { [repository]: ["pr"] },
    fixture,
    async () => {},
    controlRepository,
    undefined,
    "",
    Date.parse(updatedAt) + 1_000
  );
  assert.equal(fresh.in_flight, 1);
  const expired = await scanMergeQueues(
    { [repository]: ["pr"] },
    fixture,
    async () => {},
    controlRepository,
    undefined,
    "",
    Date.parse(updatedAt) + MERGE_QUEUE_LEASE_MS + 1_000
  );
  assert.equal(expired.dispatched, 1);
});

test("merge queue intake ignores unsigned statuses and private repositories", async () => {
  const unsigned = reader({
    statuses: [{ context: "validate-merge-next", state: "success", target_url: runUrl }],
  });
  // Strip the fixture signature so the forged verdict cannot count as processed.
  const forged = {
    paths: unsigned.paths,
    async get(path: string): Promise<unknown> {
      if (path.endsWith(`/commits/${headSha}/status`)) {
        return {
          statuses: [{ context: "validate-merge-next", state: "success", target_url: runUrl }],
        };
      }
      return unsigned.get(path);
    },
  };
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    forged,
    async () => {},
    controlRepository
  );
  assert.equal(result.dispatched, 1);

  const hidden = reader({ isPrivate: true });
  const skipped = await scanMergeQueues(
    { [repository]: ["pr"] },
    hidden,
    async () => {
      throw new Error("private queue must not dispatch");
    },
    controlRepository
  );
  assert.equal(skipped.skipped_private, 1);
  assert.ok(!hidden.paths.some((path) => path.includes("matching-refs")));
});

test("merge queue intake isolates one repository failure from the others", async () => {
  const result = await scanMergeQueues(
    { [repository]: ["pr"] },
    reader({ refs: { message: "not a list" } }),
    async () => {},
    controlRepository
  );
  assert.equal(result.errors, 1);
  assert.equal(result.dispatched, 0);
});
