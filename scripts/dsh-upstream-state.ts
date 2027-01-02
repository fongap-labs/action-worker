import { createHash } from "node:crypto";
import { CliError } from "./runtime-command.ts";
import type {
  DshCandidateRejection,
  DshCandidateAssessment,
  DshTagObservation,
} from "./dsh-upstream-discovery.ts";
import type {
  DshValidationDecision,
  DshValidationPolicy,
} from "./dsh-upstream-validation.ts";
import type {
  DshCandidateRecord,
  DshPromotionReceipt,
  DshTagObservationRecord,
  DshUpstreamLedgerState,
  StateLedgerDocument,
} from "./state-ledger.ts";

const protectedStatuses = new Set([
  "PR_OPEN",
  "VALIDATING",
  "VALIDATED",
  "REVIEW_REQUIRED",
  "MERGED",
  "SUPERSEDED",
  "REJECTED",
]);

function tagKey(policy: DshValidationPolicy, tag: string): string {
  return createHash("sha256")
    .update(
      [
        policy.target_repository,
        policy.target_branch,
        policy.upstream_repository,
        tag,
      ].join("\n"),
      "utf8",
    )
    .digest("hex");
}

function recordForPolicy(
  record: DshTagObservationRecord,
  policy: DshValidationPolicy,
): boolean {
  return (
    record.target_repository === policy.target_repository &&
    record.target_branch === policy.target_branch &&
    record.upstream_repository === policy.upstream_repository
  );
}

export function dshTagHistoryForPolicy(
  state: DshUpstreamLedgerState,
  policy: DshValidationPolicy,
): DshTagObservation[] {
  return Object.values(state.observed_tags)
    .filter((record) => recordForPolicy(record, policy))
    .map((record) => ({
      tag: record.tag,
      commit_sha: record.original_commit_sha,
      moved_at: record.moved_at,
    }));
}

export function dshRejectionsForPolicy(
  state: DshUpstreamLedgerState,
  policy: DshValidationPolicy,
): DshCandidateRejection[] {
  return Object.values(state.candidates)
    .filter(
      (record) =>
        record.status === "REJECTED" &&
        record.rejected_at !== null &&
        record.reason !== null &&
        record.target_repository === policy.target_repository &&
        record.target_branch === policy.target_branch &&
        record.upstream_repository === policy.upstream_repository,
    )
    .map((record) => ({
      target_repository: record.target_repository,
      target_branch: record.target_branch,
      upstream_repository: record.upstream_repository,
      version: record.version,
      commit_sha: record.commit_sha,
      rejected_at: record.rejected_at!,
      reason: record.reason!,
    }));
}

function nextTagRecord(
  current: DshTagObservationRecord | undefined,
  assessment: DshCandidateAssessment,
  policy: DshValidationPolicy,
  now: string,
): DshTagObservationRecord {
  const key = tagKey(policy, assessment.tag);
  if (!current) {
    return {
      tag_key: key,
      target_repository: policy.target_repository,
      target_branch: policy.target_branch,
      upstream_repository: policy.upstream_repository,
      tag: assessment.tag,
      original_commit_sha: assessment.commit_sha,
      current_commit_sha: assessment.commit_sha,
      first_seen_at: now,
      moved_at: null,
      moved_to_sha: null,
    };
  }
  if (current.current_commit_sha === assessment.commit_sha) return current;
  return {
    ...current,
    current_commit_sha: assessment.commit_sha,
    moved_at: current.moved_at ?? now,
    moved_to_sha: assessment.commit_sha,
  };
}

function isSameRecord(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function newCandidateRecord(
  assessment: DshCandidateAssessment,
  existing: DshCandidateRecord | undefined,
  now: string,
): DshCandidateRecord {
  const newlyPublished = existing?.status === "REVIEW_REQUIRED" &&
    existing.pr_number === null && existing.reason === "OFFICIAL_RELEASE_NOT_PUBLISHED" &&
    assessment.status === "CANDIDATE";
  if (existing && protectedStatuses.has(existing.status) && !newlyPublished) {
    if (
      existing.status === "REVIEW_REQUIRED" &&
      assessment.status === "REVIEW_REQUIRED" &&
      assessment.reason !== "OFFICIAL_RELEASE_NOT_PUBLISHED" &&
      existing.reason !== assessment.reason
    ) {
      return {
        ...existing,
        status: "REVIEW_REQUIRED",
        reason: assessment.reason,
        updated_at: now,
      };
    }
    return existing;
  }
  const status =
    assessment.status === "REVIEW_REQUIRED" ? "REVIEW_REQUIRED" : "DISCOVERED";
  const next: DshCandidateRecord = {
    candidate_key: assessment.candidate_key,
    target_repository: assessment.target_repository,
    target_branch: assessment.target_branch,
    upstream_repository: assessment.upstream_repository,
    version: assessment.version,
    tag: assessment.tag,
    commit_sha: assessment.commit_sha,
    status,
    first_seen_at: existing?.first_seen_at ?? now,
    updated_at: now,
    pr_number: existing?.pr_number ?? null,
    reason: assessment.reason,
    rejected_at: null,
  };
  return existing &&
    isSameRecord({ ...next, updated_at: existing.updated_at }, existing)
    ? existing
    : next;
}

/** Upsert tag history and stable candidate identities into the existing encrypted state ledger. */
export function recordDshDiscovery(
  document: StateLedgerDocument,
  policy: DshValidationPolicy,
  assessments: readonly DshCandidateAssessment[],
  now: string,
): StateLedgerDocument {
  if (!Number.isFinite(Date.parse(now)) || !/^\d{4}-\d{2}-\d{2}T/u.test(now)) {
    throw new CliError("DSH discovery state timestamp is invalid.", 65);
  }
  const current = document.dsh_upstream;
  const observedTags = { ...current.observed_tags };
  const candidates = { ...current.candidates };
  let changed = false;

  for (const assessment of assessments) {
    if (
      assessment.target_repository !== policy.target_repository ||
      assessment.target_branch !== policy.target_branch ||
      assessment.upstream_repository !== policy.upstream_repository
    ) {
      throw new CliError(
        "DSH discovery candidate is outside the configured target scope.",
        65,
      );
    }
    const key = tagKey(policy, assessment.tag);
    const previousTag = observedTags[key];
    const nextTag = nextTagRecord(previousTag, assessment, policy, now);
    if (!isSameRecord(previousTag, nextTag)) {
      observedTags[key] = nextTag;
      changed = true;
      if (nextTag.moved_at !== null) {
        for (const [candidateKey, candidate] of Object.entries(candidates)) {
          if (
            candidate.tag === assessment.tag &&
            candidate.target_repository === policy.target_repository &&
            candidate.target_branch === policy.target_branch &&
            candidate.upstream_repository === policy.upstream_repository &&
            !protectedStatuses.has(candidate.status)
          ) {
            candidates[candidateKey] = {
              ...candidate,
              status: "REVIEW_REQUIRED",
              reason: "UPSTREAM_TAG_MOVED",
              updated_at: now,
            };
          }
        }
      }
    }

    if (
      assessment.status !== "CANDIDATE" &&
      assessment.status !== "REVIEW_REQUIRED"
    )
      continue;
    const existing = candidates[assessment.candidate_key];
    const nextCandidate = newCandidateRecord(assessment, existing, now);
    if (!isSameRecord(existing, nextCandidate)) {
      candidates[assessment.candidate_key] = nextCandidate;
      changed = true;
    }
  }

  if (!changed) return document;
  return {
    ...document,
    dsh_upstream: { candidates, observed_tags: observedTags },
  };
}

/** Explicit human or governed workflow rejection; no polling operation clears this record. */
export function rejectDshCandidate(
  document: StateLedgerDocument,
  candidateKey: string,
  reason: string,
  now: string,
): StateLedgerDocument {
  const existing = document.dsh_upstream.candidates[candidateKey];
  if (!existing)
    throw new CliError(
      "DSH candidate is not present in the durable ledger.",
      66,
    );
  if (existing.status === "MERGED") {
    throw new CliError(
      "A merged DSH candidate requires rollback governance, not rejection.",
      65,
    );
  }
  if (
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.length > 512 ||
    /[\r\n\0]/.test(reason)
  ) {
    throw new CliError("DSH candidate rejection reason is invalid.", 64);
  }
  if (!Number.isFinite(Date.parse(now)) || !/^\d{4}-\d{2}-\d{2}T/u.test(now)) {
    throw new CliError("DSH candidate rejection timestamp is invalid.", 65);
  }
  const rejected: DshCandidateRecord = {
    ...existing,
    status: "REJECTED",
    updated_at: now,
    reason: reason.trim(),
    rejected_at: now,
  };
  return {
    ...document,
    dsh_upstream: {
      ...document.dsh_upstream,
      candidates: {
        ...document.dsh_upstream.candidates,
        [candidateKey]: rejected,
      },
    },
  };
}

/** Record the PR identity after a candidate branch has been proposed. */
export function markDshCandidatePrOpen(
  document: StateLedgerDocument,
  candidateKey: string,
  prNumber: number,
  now: string,
): StateLedgerDocument {
  const existing = document.dsh_upstream.candidates[candidateKey];
  if (!existing) {
    throw new CliError("DSH candidate is not present in the durable ledger.", 66);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new CliError("DSH candidate PR number is invalid.", 65);
  }
  if (!Number.isFinite(Date.parse(now)) || !/^\d{4}-\d{2}-\d{2}T/u.test(now)) {
    throw new CliError("DSH candidate PR timestamp is invalid.", 65);
  }
  if (existing.status === "PR_OPEN") {
    if (existing.pr_number === prNumber) return document;
    throw new CliError("DSH candidate is already linked to a different pull request.", 65);
  }
  if (existing.status !== "DISCOVERED") {
    throw new CliError("DSH candidate is not eligible to open a pull request.", 65);
  }
  return {
    ...document,
    dsh_upstream: {
      ...document.dsh_upstream,
      candidates: {
        ...document.dsh_upstream.candidates,
        [candidateKey]: {
          ...existing,
          status: "PR_OPEN",
          pr_number: prNumber,
          updated_at: now,
        },
      },
    },
  };
}

/** Reconcile a candidate PR merge whether its prior state write succeeded or not. */
export function markDshCandidateMerged(
  document: StateLedgerDocument,
  candidateKey: string,
  prNumber: number,
  now: string,
): StateLedgerDocument {
  const existing = document.dsh_upstream.candidates[candidateKey];
  if (!existing) {
    throw new CliError("DSH candidate is not present in the durable ledger.", 66);
  }
  if (
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    !Number.isFinite(Date.parse(now)) ||
    !/^\d{4}-\d{2}-\d{2}T/u.test(now)
  ) {
    throw new CliError("DSH candidate merge identity is invalid.", 65);
  }
  if (existing.status === "MERGED" && existing.pr_number === prNumber) return document;
  if (
    existing.status !== "DISCOVERED" &&
    existing.status !== "PR_OPEN" &&
    existing.status !== "VALIDATED" &&
    existing.status !== "REVIEW_REQUIRED"
  ) {
    throw new CliError("DSH candidate is not eligible to record a merged pull request.", 65);
  }
  return {
    ...document,
    dsh_upstream: {
      ...document.dsh_upstream,
      candidates: {
        ...document.dsh_upstream.candidates,
        [candidateKey]: {
          ...existing,
          status: "MERGED",
          pr_number: prNumber,
          updated_at: now,
        },
      },
    },
  };
}

/** Candidate records that still participate in the L1-L3 validation loop. */
export function dshCandidateHasPendingValidation(
  candidate: Pick<DshCandidateRecord, "status" | "reason" | "pr_number">,
): boolean {
  if (
    candidate.status === "PR_OPEN" ||
    candidate.status === "VALIDATING" ||
    candidate.status === "VALIDATED"
  ) {
    return true;
  }
  if (candidate.status === "REVIEW_REQUIRED") {
    return candidate.pr_number !== null;
  }
  return (
    candidate.status === "MERGED" &&
    candidate.pr_number !== null &&
    candidate.reason !== null
  );
}

/** Persist the central decision for a report tied to this exact candidate PR. */
export function recordDshValidationDecision(
  document: StateLedgerDocument,
  candidateKey: string,
  prNumber: number,
  decision: DshValidationDecision,
  reasons: readonly string[],
  now: string,
  promotionReceipt?: DshPromotionReceipt,
): StateLedgerDocument {
  const existing = document.dsh_upstream.candidates[candidateKey];
  if (!existing || existing.pr_number !== prNumber) {
    throw new CliError("DSH validation report does not match the recorded candidate PR.", 65);
  }
  if (
    !["PASS", "FAIL", "BLOCKED", "REVIEW_REQUIRED"].includes(decision) ||
    !Number.isFinite(Date.parse(now)) ||
    !/^\d{4}-\d{2}-\d{2}T/u.test(now) ||
    !reasons.every((reason) => typeof reason === "string" && !/[\r\n\0]/.test(reason))
  ) {
    throw new CliError("DSH validation decision is invalid.", 65);
  }
  if (
    !["PR_OPEN", "VALIDATING", "VALIDATED", "REVIEW_REQUIRED"].includes(existing.status) &&
    !(existing.status === "MERGED" && existing.reason !== null)
  ) {
    throw new CliError("DSH candidate is not awaiting validation.", 65);
  }
  const status = decision === "PASS" ? "VALIDATED" : "REVIEW_REQUIRED";
  const reason = decision === "PASS" ? null : `${decision}: ${reasons.join("; ")}`.slice(0, 512);
  const { promotion_receipt: oldReceipt, ...withoutReceipt } = existing;
  const nextReceipt = decision === "PASS" ? promotionReceipt : undefined;
  if (existing.status === status && existing.reason === reason &&
      JSON.stringify(oldReceipt) === JSON.stringify(nextReceipt)) return document;
  return {
    ...document,
    dsh_upstream: {
      ...document.dsh_upstream,
      candidates: {
        ...document.dsh_upstream.candidates,
        [candidateKey]: { ...withoutReceipt, status, reason, updated_at: now,
          ...(nextReceipt === undefined ? {} : { promotion_receipt: nextReceipt }) },
      },
    },
  };
}

/** Retire candidates that are already behind the target branch's current pin. */
export function supersedeDshCandidate(
  document: StateLedgerDocument,
  candidateKey: string,
  reason: string,
  now: string,
): StateLedgerDocument {
  const existing = document.dsh_upstream.candidates[candidateKey];
  if (!existing) {
    throw new CliError("DSH candidate is not present in the durable ledger.", 66);
  }
  if (
    !reason.trim() ||
    reason.length > 512 ||
    /[\r\n\0]/.test(reason) ||
    !Number.isFinite(Date.parse(now)) ||
    !/^\d{4}-\d{2}-\d{2}T/u.test(now)
  ) {
    throw new CliError("DSH candidate supersession record is invalid.", 65);
  }
  if (existing.status === "SUPERSEDED" && existing.reason === reason) return document;
  if (["PR_OPEN", "VALIDATING", "VALIDATED", "MERGED", "REJECTED"].includes(existing.status)) {
    throw new CliError("DSH candidate lifecycle state cannot be superseded.", 65);
  }
  return {
    ...document,
    dsh_upstream: {
      ...document.dsh_upstream,
      candidates: {
        ...document.dsh_upstream.candidates,
        [candidateKey]: {
          ...existing,
          status: "SUPERSEDED",
          reason,
          updated_at: now,
        },
      },
    },
  };
}
