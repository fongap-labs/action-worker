import assert from "node:assert/strict";
import { test } from "node:test";
import { prCiScopeDescription } from "../scripts/ci-scope-receipt.ts";
import { prTitleFingerprint } from "../scripts/pr-title-fingerprint.ts";
import { verifyNextGovernance } from "../scripts/verify-next-governance.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/delta";
const controlRepository = "fongap-labs/action-worker";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const mergeSha = "c".repeat(40);
const title = "feat(runtime): restore sandbox CI";
const scope = {
  repository,
  prNumber: 7,
  targetBranch: "next",
  baseSha,
  headSha,
  mergeSha,
};

function fixtureReader(pullOverrides: Record<string, unknown> = {}) {
  const runUrl = `https://github.com/${controlRepository}/actions/runs/42`;
  const statuses = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "Next CI Evidence",
          state: "success",
          target_url: runUrl,
          created_at: "2026-12-04T05:11:00Z",
          description: prCiScopeDescription(scope),
        },
      ],
    },
    repository,
    headSha
  );
  const pull = {
    number: 7,
    state: "open",
    merged: false,
    draft: false,
    title,
    head: { ref: "fix/sandbox", sha: headSha, repo: { full_name: repository } },
    base: {
      ref: "next",
      sha: baseSha,
      repo: { full_name: repository, private: false },
    },
    ...pullOverrides,
  };
  const responses = new Map<string, unknown>([
    [`repos/${repository}/pulls/7`, pull],
    [`repos/${repository}/branches/next`, { commit: { sha: baseSha } }],
    [`repos/${repository}/git/ref/pull/7/merge`, { object: { sha: mergeSha } }],
    [
      `repos/${repository}/git/commits/${mergeSha}`,
      { sha: mergeSha, parents: [{ sha: baseSha }, { sha: headSha }] },
    ],
    [`repos/${repository}/commits/${headSha}/status`, statuses],
    [
      `repos/${controlRepository}/actions/runs/42`,
      {
        id: 42,
        repository: { full_name: controlRepository },
        path: ".github/workflows/central-ci-dispatch.yml",
        head_branch: "main",
        status: "completed",
        conclusion: "success",
        run_started_at: "2026-12-04T05:10:00Z",
        updated_at: "2026-12-04T05:12:00Z",
      },
    ],
  ]);
  return {
    async get(path: string): Promise<unknown> {
      assert.ok(responses.has(path), path);
      return responses.get(path);
    },
  };
}

test("Next governance receipt requires public same-repository PR and exact signed CI scope", async () => {
  assert.match(
    await verifyNextGovernance(
      fixtureReader(),
      repository,
      7,
      headSha,
      baseSha,
      prTitleFingerprint(title),
      controlRepository
    ),
    /^next-v1=[A-Za-z0-9_-]{43}$/
  );
  await assert.rejects(
    verifyNextGovernance(
      fixtureReader({
        base: { ref: "next", sha: baseSha, repo: { full_name: repository, private: true } },
      }),
      repository,
      7,
      headSha,
      baseSha,
      prTitleFingerprint(title),
      controlRepository
    ),
    /repository, PR, or title changed/
  );
  await assert.rejects(
    verifyNextGovernance(
      fixtureReader(),
      repository,
      7,
      headSha,
      baseSha,
      prTitleFingerprint("different title"),
      controlRepository
    ),
    /repository, PR, or title changed/
  );
});
