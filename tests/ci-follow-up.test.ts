import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parse } from "yaml";
import { defaultBranch, repositoryBranches } from "../scripts/branch-publication-policy.ts";
import {
  isCurrentFollowUpTarget,
  matchesFollowUpEvidence,
  parseFollowUpRequest,
} from "../scripts/verify-ci-follow-up.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const repository = "fongap-labs/ai-gateway";
const stableBranch = defaultBranch(repository);
const betaBranch = repositoryBranches(repository).find(
  (record) => !record.isDefault && record.channels.includes("beta")
)!.branch;
const sha = "a".repeat(40);
const controlRepository = "fongap-labs/action-worker";
const runId = 41461735628;
const request = { repository, head_sha: sha, pr_number: 40, ci_run_id: runId };

test("CI follow-ups require a complete revision-bound dispatch payload", () => {
  assert.deepEqual(parseFollowUpRequest(request), request);
  assert.deepEqual(parseFollowUpRequest({ ...request, target_branch: betaBranch }), {
    ...request,
    target_branch: betaBranch,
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
    { ...request, target_branch: betaBranch, pr_number: 0 },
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
  const pull = { state: "open", base: { ref: stableBranch }, head: { sha, ref: "fix/example" } };
  assert.equal(isCurrentFollowUpTarget(request, pull), true);
  assert.equal(isCurrentFollowUpTarget(request, { ...pull, base: { ref: betaBranch } }), false);
  assert.equal(isCurrentFollowUpTarget(request, { ...pull, head: { sha, ref: betaBranch } }), false);
  assert.equal(isCurrentFollowUpTarget(request, { state: "closed", head: { sha } }), false);
  assert.equal(
    isCurrentFollowUpTarget(request, { state: "open", head: { sha: "b".repeat(40) } }),
    false
  );
});

test("only current CI follow-ups can dispatch scans, audit main or deploy", async () => {
  const next = parse(await readFile(".github/workflows/ci-follow-up.yml", "utf8")) as {
    jobs: Record<string, { steps: Array<{ name?: string; if?: string; env?: Record<string, string> }> }>;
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
  }
  const deploy = steps.find((item) => item.name === "Dispatch automatic deploy");
  assert.match(deploy?.if ?? "", /steps\.verified\.outputs\.target_is_default == 'true'/);
  // Security scan and Main Write Guard attestation cover every governed branch,
  // not only whichever branch is currently the repository default.
  const scan = steps.find((item) => item.name === "Dispatch central security scan");
  const attest = steps.find((item) => item.name === "Attest deploy source main write");
  assert.doesNotMatch(scan?.if ?? "", /target_is_default/);
  assert.doesNotMatch(attest?.if ?? "", /target_is_default/);
  assert.match(attest?.env?.MAIN_WRITE_AUDIT_BRANCH ?? "", /steps\.verified\.outputs\.target_branch/);
});

test("next follow-up requires its own signed evidence and public same-repo PR", () => {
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

test("CI-only branch resumes PR governance and current push security scans, never publication", async () => {
  const repo = "fongap-labs/delta";
  const branch = repositoryBranches(repo).find((record) => record.ciOnly)!.branch;
  const scoped = { ...request, repository: repo, target_branch: branch };
  const pull = {
    state: "open",
    base: { ref: branch, repo: { full_name: repo, private: false } },
    head: { sha, ref: "fix/ci-only", repo: { full_name: repo } },
  };
  assert.deepEqual(parseFollowUpRequest(scoped), scoped);
  assert.equal(isCurrentFollowUpTarget(scoped, pull), true);
  assert.equal(isCurrentFollowUpTarget(scoped, { ...pull, base: { ...pull.base, repo: { full_name: repo, private: true } } }), false);
  assert.equal(isCurrentFollowUpTarget(scoped, { ...pull, head: { ...pull.head, repo: { full_name: "other/fork" } } }), false);
  const push = { ...scoped, pr_number: 0 };
  assert.deepEqual(parseFollowUpRequest(push), push);
  assert.equal(isCurrentFollowUpTarget(push, { sha }), true);
  assert.equal(isCurrentFollowUpTarget(push, { sha: "b".repeat(40) }), false);
  const followup = parse(await readFile(".github/workflows/ci-follow-up.yml", "utf8")) as {
    jobs: Record<string, { steps: Array<{ name?: string; if?: string }> }>;
  };
  const steps = followup.jobs["follow-up"]!.steps;
  assert.doesNotMatch(steps.find((step) => step.name === "Dispatch central security scan")!.if!, /target_ci_only/);
  for (const name of ["Mint deploy source status token", "Mint deploy source issue token", "Attest deploy source main write", "Dispatch automatic deploy"]) {
    assert.match(steps.find((step) => step.name === name)!.if!, /target_ci_only == 'false'/);
  }
  const workflow = parse(await readFile(".github/workflows/central-ci-dispatch.yml", "utf8")) as {
    jobs: Record<string, { outputs?: Record<string, string>; steps?: Array<{ name?: string; if?: string }> }>;
  };
  assert.match(workflow.jobs.prepare!.outputs!.branch_role!, /steps\.payload\.outputs\.target_ci_only == 'true' && 'ci-only'/);
  assert.match(workflow.jobs.prepare!.outputs!.branch_role!, /\|\| 'unmanaged'/);
  for (const name of ["Dispatch asynchronous CI follow-ups", "Send CI follow-up event"]) {
    const step = workflow.jobs.finalize!.steps!.find((item) => item.name === name)!;
    assert.match(step.if!, /branch_role != 'unmanaged' && needs\.prepare\.outputs\.pr_number != '0'/);
    assert.match(step.if!, /branch_role == 'ci-only'/);
    assert.match(step.if!, /steps\.ci_publish\.outputs\.state == 'success'/);
  }
});
