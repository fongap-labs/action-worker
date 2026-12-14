import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { branchNameForRole } from "../scripts/branch-publication-policy.ts";
import {
  isCurrentFollowUpTarget,
  matchesFollowUpEvidence,
  parseFollowUpRequest,
} from "../scripts/verify-ci-follow-up.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/dsh-plugin";
const sha = "a".repeat(40);
const controlRepository = "fongap-labs/action-worker";
const runId = 41461735628;
const request = { repository, head_sha: sha, pr_number: 40, ci_run_id: runId };

test("CI follow-ups require a complete revision-bound dispatch payload", () => {
  assert.deepEqual(parseFollowUpRequest(request), request);
  const developmentBranch = branchNameForRole("development");
  const betaBranch = branchNameForRole("beta");
  assert.deepEqual(parseFollowUpRequest({ ...request, target_branch: developmentBranch }), {
    ...request,
    target_branch: developmentBranch,
  });
  assert.deepEqual(parseFollowUpRequest({ ...request, target_branch: betaBranch }), {
    ...request,
    target_branch: betaBranch,
  });
  assert.deepEqual(parseFollowUpRequest({ ...request, pr_number: 0 }), {
    ...request,
    pr_number: 0,
  });
  for (const invalid of [
    { ...request, head_sha: "short" },
    { ...request, ci_run_id: 0 },
    { ...request, pr_number: -1 },
    { ...request, repository: "other" },
    { ...request, unexpected: "value" },
    { ...request, target_branch: "other" },
    { ...request, target_branch: developmentBranch, pr_number: 0 },
    { ...request, target_branch: betaBranch, pr_number: 0 },
  ]) {
    assert.throws(() => parseFollowUpRequest(invalid));
  }
});

test("CI follow-ups cannot borrow another run's CI Evidence", () => {
  const status = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "CI Evidence",
          state: "success",
          target_url: `https://github.com/${controlRepository}/actions/runs/${runId}`,
        },
      ],
    },
    repository,
    sha
  );
  assert.equal(matchesFollowUpEvidence(status, controlRepository, runId, repository, sha), true);
  assert.equal(
    matchesFollowUpEvidence(status, controlRepository, runId + 1, repository, sha),
    false
  );
  assert.equal(
    matchesFollowUpEvidence(
      { statuses: [{ ...status.statuses[0], state: "pending" }] },
      controlRepository,
      runId,
      repository,
      sha
    ),
    false
  );
  assert.equal(
    matchesFollowUpEvidence(
      {
        statuses: [
          {
            ...status.statuses[0],
            target_url: "https://github.com/other/repo/actions/runs/41461735628",
          },
        ],
      },
      controlRepository,
      runId,
      repository,
      sha
    ),
    false
  );
});

test("CI completion dispatches follow-ups independently of its merge verdict", async () => {
  const main = parse(await readFile(".github/workflows/central-ci-dispatch.yml", "utf8")) as {
    jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
  };
  const next = parse(await readFile(".github/workflows/ci-follow-up.yml", "utf8")) as {
    on: { repository_dispatch: { types: string[] } };
    jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
  };
  assert.equal(main.jobs["follow-up"], undefined);
  assert.match(JSON.stringify(main.jobs.finalize), /run-ci-follow-up/);
  assert.deepEqual(next.on.repository_dispatch.types, ["run-ci-follow-up"]);
  assert.match(JSON.stringify(next.jobs["follow-up"]), /verify-ci-follow-up.ts/);
  assert.match(JSON.stringify(next.jobs["follow-up"]), /dispatch-security-scan.ts/);
  assert.match(JSON.stringify(next.jobs["follow-up"]), /audit-main-writes.ts/);
  assert.match(JSON.stringify(next.jobs["follow-up"]), /dispatch-central-deploy.ts/);
});

test("superseded main commits and stale PRs are not current follow-up targets", () => {
  const mainRequest = { ...request, pr_number: 0 };
  assert.equal(isCurrentFollowUpTarget(mainRequest, { sha }), true);
  assert.equal(isCurrentFollowUpTarget(mainRequest, { sha: "b".repeat(40) }), false);
  assert.equal(isCurrentFollowUpTarget(mainRequest, {}), false);
  const stableBranch = branchNameForRole("stable");
  const developmentBranch = branchNameForRole("development");
  const pull = { state: "open", base: { ref: stableBranch }, head: { sha, ref: "fix/example" } };
  assert.equal(isCurrentFollowUpTarget(request, pull), true);
  assert.equal(isCurrentFollowUpTarget(request, { ...pull, base: { ref: developmentBranch } }), false);
  assert.equal(isCurrentFollowUpTarget(request, { ...pull, head: { sha, ref: developmentBranch } }), false);
  assert.equal(isCurrentFollowUpTarget(request, { state: "closed", head: { sha } }), false);
  assert.equal(
    isCurrentFollowUpTarget(request, { state: "open", head: { sha: "b".repeat(40) } }),
    false
  );
});

test("only current CI follow-ups can dispatch scans, audit main or deploy", async () => {
  const next = parse(await readFile(".github/workflows/ci-follow-up.yml", "utf8")) as {
    jobs: Record<string, { steps: Array<{ name?: string; if?: string }> }>;
  };
  const steps = next.jobs["follow-up"]!.steps;
  for (const name of [
    "Dispatch central security scan",
    "Attest deploy source main write",
    "Dispatch automatic deploy",
  ]) {
    const step = steps.find((item) => item.name === name);
    assert.ok(step, `Missing ${name} step`);
    assert.match(step.if ?? "", /steps\.verified\.outputs\.current == 'true'/);
    assert.match(step.if ?? "", /steps\.verified\.outputs\.target_role == 'stable'/);
  }
});

test("dev follow-up requires its own signed evidence and ordinary same-repo PR", () => {
  const developmentBranch = branchNameForRole("development");
  const stableBranch = branchNameForRole("stable");
  const devRequest = { ...request, target_branch: developmentBranch };
  const pull = {
    state: "open",
    base: { ref: developmentBranch, repo: { full_name: repository, private: false } },
    head: { sha, ref: "fix/example", repo: { full_name: repository } },
  };
  assert.equal(isCurrentFollowUpTarget(devRequest, pull), true);
  assert.equal(isCurrentFollowUpTarget(request, pull), false);
  assert.equal(
    isCurrentFollowUpTarget(devRequest, { ...pull, base: { ...pull.base, ref: stableBranch } }),
    false
  );
  assert.equal(
    isCurrentFollowUpTarget(devRequest, { ...pull, head: { ...pull.head, ref: stableBranch } }),
    false
  );
  assert.equal(
    isCurrentFollowUpTarget(devRequest, {
      ...pull,
      head: { ...pull.head, repo: { full_name: "other/repo" } },
    }),
    false
  );
  assert.equal(
    isCurrentFollowUpTarget(devRequest, {
      ...pull,
      base: { ...pull.base, repo: { full_name: repository, private: true } },
    }),
    true
  );
  assert.equal(
    isCurrentFollowUpTarget(devRequest, {
      ...pull,
      base: { ...pull.base, repo: { full_name: repository } },
    }),
    false
  );
  const status = attestFixtureStatuses(
    {
      statuses: [
        {
          context: "Dev CI Evidence",
          state: "success",
          target_url: `https://github.com/${controlRepository}/actions/runs/${runId}`,
        },
      ],
    },
    repository,
    sha
  );
  assert.equal(
    matchesFollowUpEvidence(status, controlRepository, runId, repository, sha, "dev"),
    true
  );
  assert.equal(
    matchesFollowUpEvidence(status, controlRepository, runId, repository, sha, "main"),
    false
  );
  assert.equal(
    matchesFollowUpEvidence(status, controlRepository, runId + 1, repository, sha, "dev"),
    false
  );
});

test("next follow-up requires its own signed evidence and public same-repo PR", () => {
  const betaBranch = branchNameForRole("beta");
  const stableBranch = branchNameForRole("stable");
  const nextRequest = { ...request, target_branch: betaBranch };
  const pull = {
    state: "open",
    base: { ref: betaBranch, repo: { full_name: repository, private: false } },
    head: { sha, ref: "fix/example", repo: { full_name: repository } },
  };
  assert.equal(isCurrentFollowUpTarget(nextRequest, pull), true);
  assert.equal(isCurrentFollowUpTarget(request, pull), false);
  assert.equal(
    isCurrentFollowUpTarget(nextRequest, { ...pull, base: { ...pull.base, ref: stableBranch } }),
    false
  );
  assert.equal(
    isCurrentFollowUpTarget(nextRequest, {
      ...pull,
      base: { ...pull.base, repo: { ...pull.base.repo, private: true } },
    }),
    false
  );
  assert.equal(
    isCurrentFollowUpTarget(nextRequest, {
      ...pull,
      head: { ...pull.head, repo: { full_name: "other/fork" } },
    }),
    false
  );
});
