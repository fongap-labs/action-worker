import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessDshCandidates,
  type DshReleaseTag,
  type DshTagObservation,
} from "../scripts/dsh-upstream-discovery.ts";
import { readDshValidationPolicy } from "../scripts/dsh-upstream-validation.ts";
import {
  dshCandidateHasPendingValidation,
  dshRejectionsForPolicy,
  dshTagHistoryForPolicy,
  markDshCandidateMerged,
  markDshCandidatePrOpen,
  recordDshDiscovery,
  recordDshValidationDecision,
  rejectDshCandidate,
  supersedeDshCandidate,
} from "../scripts/dsh-upstream-state.ts";
import {
  createEmptyLedger,
  validateStateLedgerDocument,
  type StateLedgerDocument,
} from "../scripts/state-ledger.ts";

const policy = readDshValidationPolicy();
const now = "2026-12-23T12:00:00.000Z";
const sha = (letter: string) => letter.repeat(40);

function release(commitSha = sha("a")): DshReleaseTag {
  return {
    tag: "dsh-v0.4.0-rc.1",
    version: "0.4.0-rc.1",
    channel: "rc",
    commit_sha: commitSha,
  };
}

function assessments(
  tags: readonly DshReleaseTag[],
  prior: readonly DshTagObservation[] = [],
) {
  return assessDshCandidates(
    policy,
    { version: "0.3.0", commit_sha: sha("b") },
    tags,
    prior,
  );
}

function empty(): StateLedgerDocument {
  return createEmptyLedger("dsh-upstream", now);
}

test("durable discovery records candidates once and leaves unchanged scans untouched", () => {
  const firstAssessments = assessments([release()]);
  const first = recordDshDiscovery(empty(), policy, firstAssessments, now);
  const candidate =
    first.dsh_upstream.candidates[firstAssessments[0]!.candidate_key];
  assert.equal(candidate?.status, "DISCOVERED");
  assert.equal(candidate?.first_seen_at, now);
  assert.equal(Object.keys(first.dsh_upstream.observed_tags).length, 1);
  assert.equal(
    validateStateLedgerDocument({ ...first, revision: 1 }).dsh_upstream
      .candidates[candidate!.candidate_key]?.status,
    "DISCOVERED",
  );

  const history = dshTagHistoryForPolicy(first.dsh_upstream, policy);
  const secondAssessments = assessments([release()], history);
  const second = recordDshDiscovery(
    first,
    policy,
    secondAssessments,
    "2026-12-23T13:00:00.000Z",
  );
  assert.equal(second, first);
});

test("publication delay does not permanently block the same release or erase unrelated review", () => {
  const [ready] = assessments([release()]);
  const waiting = { ...ready!, status: "REVIEW_REQUIRED" as const,
    reason: "OFFICIAL_RELEASE_NOT_PUBLISHED", channel_allows_automatic_upgrade: false };
  const pending = recordDshDiscovery(empty(), policy, [waiting], now);
  const key = ready!.candidate_key;
  assert.equal(pending.dsh_upstream.candidates[key]?.status, "REVIEW_REQUIRED");
  const later = "2026-12-23T13:00:00.000Z";
  const published = recordDshDiscovery(pending, policy, [ready!], later);
  assert.equal(published.dsh_upstream.candidates[key]?.status, "DISCOVERED");
  assert.equal(published.dsh_upstream.candidates[key]?.first_seen_at, now);
  pending.dsh_upstream.candidates[key]!.reason = "MANUAL_REVIEW_REQUIRED";
  assert.equal(recordDshDiscovery(pending, policy, [waiting], later), pending);
  assert.equal(recordDshDiscovery(pending, policy, [ready!], later), pending);
});

test("a moved upstream tag persists its original SHA and review requirement", () => {
  const originalAssessment = assessments([release(sha("a"))]);
  const first = recordDshDiscovery(empty(), policy, originalAssessment, now);
  const movedAssessments = assessments(
    [release(sha("c"))],
    dshTagHistoryForPolicy(first.dsh_upstream, policy),
  );
  assert.equal(movedAssessments[0]?.reason, "UPSTREAM_TAG_MOVED");
  const moved = recordDshDiscovery(
    first,
    policy,
    movedAssessments,
    "2026-12-23T13:00:00.000Z",
  );
  const history = dshTagHistoryForPolicy(moved.dsh_upstream, policy);
  assert.deepEqual(history, [
    {
      tag: "dsh-v0.4.0-rc.1",
      commit_sha: sha("a"),
      moved_at: "2026-12-23T13:00:00.000Z",
    },
  ]);
  assert.ok(
    Object.values(moved.dsh_upstream.candidates).some(
      (item) => item.status === "REVIEW_REQUIRED",
    ),
  );
  assert.doesNotThrow(() =>
    validateStateLedgerDocument({ ...moved, revision: 1 }),
  );
});

test("tag movement does not erase an open candidate pull request", () => {
  const initialAssessment = assessments([release(sha("a"))]);
  const first = recordDshDiscovery(empty(), policy, initialAssessment, now);
  const key = initialAssessment[0]!.candidate_key;
  const candidate = first.dsh_upstream.candidates[key]!;
  const withPr: StateLedgerDocument = {
    ...first,
    dsh_upstream: {
      ...first.dsh_upstream,
      candidates: {
        ...first.dsh_upstream.candidates,
        [key]: { ...candidate, status: "PR_OPEN", pr_number: 19 },
      },
    },
  };
  const movedAssessments = assessments(
    [release(sha("c"))],
    dshTagHistoryForPolicy(withPr.dsh_upstream, policy),
  );
  const moved = recordDshDiscovery(
    withPr,
    policy,
    movedAssessments,
    "2026-12-23T13:00:00.000Z",
  );
  assert.equal(moved.dsh_upstream.candidates[key]?.status, "PR_OPEN");
  assert.equal(moved.dsh_upstream.candidates[key]?.pr_number, 19);
  assert.doesNotThrow(() =>
    validateStateLedgerDocument({ ...moved, revision: 1 }),
  );
});

test("candidate PR lifecycle records the PR identity and is idempotent", () => {
  const assessment = assessments([release()]);
  const first = recordDshDiscovery(empty(), policy, assessment, now);
  const key = assessment[0]!.candidate_key;
  const opened = markDshCandidatePrOpen(first, key, 27, now);
  assert.equal(opened.dsh_upstream.candidates[key]?.status, "PR_OPEN");
  assert.equal(opened.dsh_upstream.candidates[key]?.pr_number, 27);
  assert.equal(markDshCandidatePrOpen(opened, key, 27, now), opened);
  assert.throws(() => markDshCandidatePrOpen(opened, key, 28, now), /different pull request/u);
  assert.throws(() => markDshCandidatePrOpen(first, key, 0, now), /PR number/u);
  assert.doesNotThrow(() =>
    validateStateLedgerDocument({ ...opened, revision: 1 }),
  );
});

test("stale discovered candidates are superseded and cannot reopen", () => {
  const assessment = assessments([release()]);
  const first = recordDshDiscovery(empty(), policy, assessment, now);
  const key = assessment[0]!.candidate_key;
  const superseded = supersedeDshCandidate(first, key, "TARGET_BASELINE_ADVANCED", now);
  assert.equal(superseded.dsh_upstream.candidates[key]?.status, "SUPERSEDED");
  assert.equal(superseded.dsh_upstream.candidates[key]?.reason, "TARGET_BASELINE_ADVANCED");
  assert.throws(() => markDshCandidatePrOpen(superseded, key, 31, now), /not eligible/u);
  assert.doesNotThrow(() => validateStateLedgerDocument({ ...superseded, revision: 1 }));
});

test("central validation decisions stay bound to the candidate PR lifecycle", () => {
  const assessment = assessments([release()]);
  const discovered = recordDshDiscovery(empty(), policy, assessment, now);
  const key = assessment[0]!.candidate_key;
  const open = markDshCandidatePrOpen(discovered, key, 42, now);
  const validated = recordDshValidationDecision(open, key, 42, "PASS", [], now);
  assert.equal(validated.dsh_upstream.candidates[key]?.status, "VALIDATED");
  assert.equal(validated.dsh_upstream.candidates[key]?.reason, null);
  assert.throws(
    () => recordDshValidationDecision(open, key, 43, "PASS", [], now),
    /recorded candidate PR/u,
  );
  const review = recordDshValidationDecision(
    open,
    key,
    42,
    "REVIEW_REQUIRED",
    ["UPSTREAM_SOURCE_CHANGED"],
    now,
  );
  assert.equal(review.dsh_upstream.candidates[key]?.status, "REVIEW_REQUIRED");
  assert.equal(review.dsh_upstream.candidates[key]?.reason, "REVIEW_REQUIRED: UPSTREAM_SOURCE_CHANGED");
  assert.doesNotThrow(() => validateStateLedgerDocument({ ...review, revision: 1 }));
});

test("merged candidates with unresolved review reasons remain in validation until a final PASS", () => {
  const assessment = assessments([release()]);
  const discovered = recordDshDiscovery(empty(), policy, assessment, now);
  const key = assessment[0]!.candidate_key;
  const open = markDshCandidatePrOpen(discovered, key, 42, now);
  const blocked = recordDshValidationDecision(
    open,
    key,
    42,
    "BLOCKED",
    ["REPORT_SCHEMA_INVALID"],
    now,
  );
  const mergedPending = markDshCandidateMerged(
    blocked,
    key,
    42,
    "2026-12-23T14:00:00.000Z",
  );
  const pending = mergedPending.dsh_upstream.candidates[key]!;
  assert.equal(pending.status, "MERGED");
  assert.notEqual(pending.reason, null);
  assert.equal(dshCandidateHasPendingValidation(pending), true);
  assert.equal(dshCandidateHasPendingValidation({ ...pending, reason: null }), false);

  const rejected = recordDshValidationDecision(
    mergedPending,
    key,
    42,
    "REVIEW_REQUIRED",
    ["REPORT_MISSING"],
    "2026-12-23T14:06:00.000Z",
  );
  assert.equal(rejected.dsh_upstream.candidates[key]?.status, "REVIEW_REQUIRED");
  assert.equal(dshCandidateHasPendingValidation(rejected.dsh_upstream.candidates[key]!), true);

  const validated = recordDshValidationDecision(
    mergedPending,
    key,
    42,
    "PASS",
    [],
    "2026-12-23T14:05:00.000Z",
  );
  assert.equal(validated.dsh_upstream.candidates[key]?.status, "VALIDATED");
  assert.equal(validated.dsh_upstream.candidates[key]?.reason, null);
  const mergedDone = markDshCandidateMerged(
    validated,
    key,
    42,
    "2026-12-23T14:10:00.000Z",
  );
  assert.equal(mergedDone.dsh_upstream.candidates[key]?.status, "MERGED");
  assert.equal(dshCandidateHasPendingValidation(mergedDone.dsh_upstream.candidates[key]!), false);
});

test("explicit candidate rejection survives discovery and applies to the exact target identity", () => {
  const initialAssessment = assessments([release()]);
  const first = recordDshDiscovery(empty(), policy, initialAssessment, now);
  const key = initialAssessment[0]!.candidate_key;
  const rejected = rejectDshCandidate(
    first,
    key,
    "fails compatibility review",
    "2026-12-23T13:00:00.000Z",
  );
  const futureAssessment = assessments(
    [release()],
    dshTagHistoryForPolicy(rejected.dsh_upstream, policy),
  );
  const withRejection = assessDshCandidates(
    policy,
    { version: "0.3.0", commit_sha: sha("b") },
    [release()],
    dshTagHistoryForPolicy(rejected.dsh_upstream, policy),
    dshRejectionsForPolicy(rejected.dsh_upstream, policy),
  );
  assert.equal(futureAssessment[0]?.status, "CANDIDATE");
  assert.equal(withRejection[0]?.status, "REJECTED");
  assert.equal(
    recordDshDiscovery(
      rejected,
      policy,
      withRejection,
      "2026-12-23T14:00:00.000Z",
    ),
    rejected,
  );
});

test("candidate history is scoped to the configured Delta branch", () => {
  const otherPolicy = { ...policy, target_branch: "main" };
  const first = recordDshDiscovery(
    empty(),
    policy,
    assessments([release()]),
    now,
  );
  const otherAssessment = assessDshCandidates(
    otherPolicy,
    { version: "0.3.0", commit_sha: sha("b") },
    [release(sha("d"))],
  );
  const combined = recordDshDiscovery(
    first,
    otherPolicy,
    otherAssessment,
    "2026-12-23T13:00:00.000Z",
  );
  assert.equal(dshTagHistoryForPolicy(combined.dsh_upstream, policy).length, 1);
  assert.equal(
    dshTagHistoryForPolicy(combined.dsh_upstream, otherPolicy).length,
    1,
  );
});
