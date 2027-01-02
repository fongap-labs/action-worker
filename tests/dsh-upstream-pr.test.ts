import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  buildDshCandidatePullRequest,
  dshCandidateBranchName,
  mergedCandidateRequiresValidation,
  newerCandidateAfterReview,
  prepareDshCandidateEngineLock,
  resolveDshNpmArtifact,
  retireMergedMissingReportReview,
  selectDshCandidateForPr,
} from "../scripts/dsh-upstream-pr.ts";
import { createEmptyLedger, type DshCandidateRecord } from "../scripts/state-ledger.ts";

const candidate = {
  version: "0.3.0-rc.4",
  tag: "dsh-v0.3.0-rc.4",
  commit_sha: "a".repeat(40),
};

const artifactDigest = "sha256:" + "c".repeat(64);
const baseline = {
  schema_version: 1 as const,
  engine: {
    repository: "https://github.com/deepseek-ai/deepseek-harness",
    ref: "master",
    commit: "b".repeat(40),
    version: "0.2.3-alpha.2",
    contract_version: "0.2",
    selected_at: "2026-12-22",
    selection: "Existing baseline selection.",
  },
  source: { mode: "fixed-commit" as const, tarball_integrity: null },
  excluded: ["packages/experimental"],
  patches: [],
};

test("candidate branch is deterministic and bound to the immutable SHA", () => {
  const branch = dshCandidateBranchName(candidate.version, candidate.commit_sha);
  assert.equal(branch, "automation/dsh-upgrade-0.3.0-rc.4-aaaaaaaaaaaa");
  assert.equal(dshCandidateBranchName(candidate.version, candidate.commit_sha), branch);
  assert.throws(() => dshCandidateBranchName("0.3.0\ninvalid", candidate.commit_sha), /identity/u);
  assert.throws(() => dshCandidateBranchName(candidate.version, "bad"), /identity/u);
});

test("candidate lock changes only the authoritative engine pin and preserves product policy", () => {
  const output = prepareDshCandidateEngineLock(
    `${JSON.stringify(baseline, null, 2)}\n`,
    candidate,
    "deepseek-ai/deepseek-harness",
    "dsh-v",
    "2026-12-23",
    artifactDigest,
  );
  const updated = JSON.parse(output) as typeof baseline;
  assert.equal(updated.engine.version, candidate.version);
  assert.equal(updated.engine.ref, candidate.tag);
  assert.equal(updated.engine.commit, candidate.commit_sha);
  assert.equal(updated.engine.selected_at, "2026-12-23");
  assert.deepEqual(updated.excluded, baseline.excluded);
  assert.deepEqual(updated.patches, baseline.patches);
  assert.deepEqual(updated.source, {...baseline.source, tarball_integrity: artifactDigest});
  assert.match(updated.engine.selection, /validation and review are required/u);
});

test("candidate lock rejects a mismatched tag, SHA, source, or date", () => {
  const raw = JSON.stringify(baseline);
  assert.throws(
    () => prepareDshCandidateEngineLock(raw, { ...candidate, tag: "dsh-v0.3.0-rc.3" }, "deepseek-ai/deepseek-harness", "dsh-v", "2026-12-23", artifactDigest),
    /release tag and commit/u,
  );
  assert.throws(
    () => prepareDshCandidateEngineLock(raw, { ...candidate, commit_sha: "bad" }, "deepseek-ai/deepseek-harness", "dsh-v", "2026-12-23", artifactDigest),
    /release tag and commit/u,
  );
  assert.throws(
    () => prepareDshCandidateEngineLock(raw, candidate, "another-owner/dsh", "dsh-v", "2026-12-23", artifactDigest),
    /configured fixed upstream/u,
  );
  assert.throws(
    () => prepareDshCandidateEngineLock(raw, candidate, "deepseek-ai/deepseek-harness", "dsh-v", "not-a-date", artifactDigest),
    /release tag and commit/u,
  );
});

test("candidate pull requests are created as drafts and retain validation after an early merge", () => {
  const payload = buildDshCandidatePullRequest(
    candidate,
    baseline,
    "automation/dsh-upgrade-0.3.0-rc.4-aaaaaaaaaaaa",
    "custom",
  );
  assert.equal(payload.draft, true);
  assert.equal(payload.title, "chore(deps): propose DSH 0.3.0-rc.4");
  assert.equal(payload.head, "automation/dsh-upgrade-0.3.0-rc.4-aaaaaaaaaaaa");
  assert.equal(payload.base, "custom");
  assert.match(String(payload.body), /完整 L1-L3/u);
  assert.equal(mergedCandidateRequiresValidation({ status: "REVIEW_REQUIRED" }), true);
  assert.equal(mergedCandidateRequiresValidation({ status: "PR_OPEN" }), true);
  assert.equal(mergedCandidateRequiresValidation({ status: "VALIDATING" }), true);
  assert.equal(mergedCandidateRequiresValidation({ status: "VALIDATED" }), true);
});

test("only the newest discovered candidate is selected and an open PR serializes candidates", () => {
  const candidateRecord = (
    version: string,
    status: DshCandidateRecord["status"] = "DISCOVERED",
  ): DshCandidateRecord => ({
    candidate_key: `dsh-${"a".repeat(64)}`,
    target_repository: "fongap-labs/delta",
    target_branch: "custom",
    upstream_repository: "deepseek-ai/deepseek-harness",
    version,
    tag: `dsh-v${version}`,
    commit_sha: "c".repeat(40),
    status,
    first_seen_at: "2026-12-23T12:00:00.000Z",
    updated_at: "2026-12-23T12:00:00.000Z",
    pr_number: status === "PR_OPEN" ? 27 : null,
    reason: null,
    rejected_at: null,
  });
  const empty = createEmptyLedger("dsh-upstream", "2026-12-23T12:00:00.000Z");
  const queued = {
    ...empty,
    dsh_upstream: {
      candidates: {
        first: candidateRecord("0.4.0-rc.1"),
        second: {
          ...candidateRecord("0.3.1"),
          candidate_key: `dsh-${"d".repeat(64)}`,
        },
      },
      observed_tags: {},
    },
  };
  queued.dsh_upstream.candidates = {
    ...queued.dsh_upstream.candidates,
    second: candidateRecord("0.5.0-beta.1"),
  };
  assert.equal(selectDshCandidateForPr(queued)?.version, "0.4.0-rc.1");
  assert.throws(() => prepareDshCandidateEngineLock(JSON.stringify(baseline), {
    ...candidate, version: "0.5.0-beta.1", tag: "dsh-v0.5.0-beta.1",
  }, "deepseek-ai/deepseek-harness", "dsh-v", "2026-12-23", artifactDigest), /release tag and commit/u);
  const serialized = {
    ...queued,
    dsh_upstream: {
      ...queued.dsh_upstream,
      candidates: {
        ...queued.dsh_upstream.candidates,
        first: candidateRecord("0.4.0-rc.1", "PR_OPEN"),
      },
    },
  };
  assert.equal(selectDshCandidateForPr(serialized), null);
});

test("candidate artifact is freshly verified and baseline hash cannot be reused", async () => {
  const bytes = Buffer.from("official fixture");
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const sha256 = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const tarball = "https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0-rc.4.tgz";
  const meta = {name:"@deepseek-ai/dsh",version:candidate.version,dist:{tarball,integrity}};
  const mock = (async (url: string | URL | Request) => String(url).endsWith(".tgz") ? new Response(bytes) : Response.json(meta)) as typeof fetch;
  assert.equal(await resolveDshNpmArtifact(candidate.version,mock),sha256);
  const wrong = (async (url: string | URL | Request) => String(url).endsWith(".tgz") ? new Response("bad") : Response.json(meta)) as typeof fetch;
  await assert.rejects(resolveDshNpmArtifact(candidate.version,wrong),/integrity mismatch/);
  assert.throws(() => prepareDshCandidateEngineLock(JSON.stringify({...baseline,source:{...baseline.source,tarball_integrity:artifactDigest}}),
    candidate,"deepseek-ai/deepseek-harness","dsh-v","2026-12-23",artifactDigest));
});

test("only a failed unpromoted review draft yields its automation slot to a newer release", () => {
  const doc = createEmptyLedger("dsh-upstream","2026-12-29T00:00:00Z");
  const review: DshCandidateRecord = {
    candidate_key: "dsh-"+"a".repeat(64),
    target_repository:"fongap-labs/delta",target_branch:"product",upstream_repository:"deepseek-ai/deepseek-harness",
    version:"0.4.0-rc.1",tag:"dsh-v0.4.0-rc.1",commit_sha:"a".repeat(40),status:"REVIEW_REQUIRED",pr_number:12,
    reason:"FAIL: PATCH_REBASE_REQUIRED",first_seen_at:doc.updated_at,updated_at:doc.updated_at,rejected_at:null,
  };
  const newer: DshCandidateRecord = {...review,candidate_key:"dsh-"+"b".repeat(64),version:"0.4.0-rc.2",tag:"dsh-v0.4.0-rc.2",commit_sha:"b".repeat(40),status:"DISCOVERED",pr_number:null,reason:null};
  doc.dsh_upstream.candidates[review.candidate_key] = review;
  doc.dsh_upstream.candidates[newer.candidate_key] = newer;
  assert.deepEqual(newerCandidateAfterReview(doc),{review,newer});
  for (const override of [{status:"VALIDATING"},{status:"VALIDATED"},{reason:"UPSTREAM_TAG_MOVED"},{pr_number:null}] as const) {
    doc.dsh_upstream.candidates[review.candidate_key] = {...review,...override};
    assert.equal(newerCandidateAfterReview(doc),null);
  }
  doc.dsh_upstream.candidates[review.candidate_key] = review;
  doc.dsh_upstream.candidates[newer.candidate_key] = {...newer,version:"0.3.9"};
  assert.equal(newerCandidateAfterReview(doc),null);
});

test("a historical merged review with missing report releases only its automation slot", () => {
  const now = "2026-12-29T19:00:00Z";
  const doc = createEmptyLedger("dsh-upstream", now);
  const review: DshCandidateRecord = {
    candidate_key: "dsh-"+"a".repeat(64),
    target_repository:"fongap-labs/delta",target_branch:"product",upstream_repository:"deepseek-ai/deepseek-harness",
    version:"0.4.0-rc.1",tag:"dsh-v0.4.0-rc.1",commit_sha:"a".repeat(40),status:"REVIEW_REQUIRED",
    pr_number:545,reason:"REVIEW_REQUIRED: REPORT_ARTIFACT_MISSING",first_seen_at:now,updated_at:now,rejected_at:null,
  };
  const newer: DshCandidateRecord = {...review,candidate_key:"dsh-"+"b".repeat(64),version:"0.4.0-rc.2",tag:"dsh-v0.4.0-rc.2",commit_sha:"b".repeat(40),status:"DISCOVERED",pr_number:null,reason:null};
  doc.dsh_upstream.candidates[review.candidate_key] = review;
  doc.dsh_upstream.candidates[newer.candidate_key] = newer;
  const pull = {number:545,state:"closed",merged:true,base:{ref:"product",repo:{full_name:"fongap-labs/delta"}}};
  const lock = {...baseline,engine:{...baseline.engine,ref:review.tag,commit:review.commit_sha,version:review.version}};
  const expected = {review,newer};
  assert.equal(selectDshCandidateForPr(doc),null);
  const retired = retireMergedMissingReportReview(doc,expected,pull,lock,now);
  const historical = retired.dsh_upstream.candidates[review.candidate_key]!;
  assert.equal(historical.status,"SUPERSEDED");
  assert.match(historical.reason!,/REPORT_ARTIFACT_MISSING/);
  assert.equal(historical.pr_number,545);
  assert.equal(historical.promotion_receipt,undefined);
  assert.deepEqual(selectDshCandidateForPr(retired),newer);
  // The same recovery re-reads durable state before selecting; another writer
  // reserving the newer candidate (or moving its tag) must still stop creation.
  retired.dsh_upstream.candidates[newer.candidate_key] = {...newer,status:"PR_OPEN",pr_number:546};
  assert.equal(selectDshCandidateForPr(retired),null);
  retired.dsh_upstream.candidates[newer.candidate_key] = {...newer,status:"REVIEW_REQUIRED",reason:"UPSTREAM_TAG_MOVED"};
  assert.equal(selectDshCandidateForPr(retired),null);
  retired.dsh_upstream.candidates[newer.candidate_key] = newer;
  assert.equal(retireMergedMissingReportReview(retired,expected,pull,lock,now),retired);

  for (const changedPull of [
    {...pull,merged:false},{...pull,state:"open"},{...pull,number:546},
    {...pull,base:{...pull.base,ref:"wrong"}},{...pull,base:{...pull.base,repo:{full_name:"other/repo"}}}
  ]) assert.equal(retireMergedMissingReportReview(doc,expected,changedPull,lock,now),doc);
  for (const engine of [
    {...lock.engine,version:newer.version},{...lock.engine,commit:newer.commit_sha},
    {...lock.engine,ref:newer.tag},{...lock.engine,repository:"https://github.com/other/repo"}
  ]) assert.equal(retireMergedMissingReportReview(doc,expected,pull,{...lock,engine},now),doc);
  for (const override of [{status:"VALIDATING"},{status:"VALIDATED"},{reason:"FAIL: SECURITY"},{reason:"UPSTREAM_TAG_MOVED"},{pr_number:546}] as const) {
    doc.dsh_upstream.candidates[review.candidate_key] = {...review,...override};
    assert.equal(retireMergedMissingReportReview(doc,expected,pull,lock,now),doc);
  }
  doc.dsh_upstream.candidates[review.candidate_key] = review;
  doc.dsh_upstream.observed_tags.old = {tag_key:"old",target_repository:review.target_repository,
    target_branch:review.target_branch,upstream_repository:review.upstream_repository,tag:review.tag,
    original_commit_sha:review.commit_sha,current_commit_sha:newer.commit_sha,first_seen_at:now,moved_at:now,moved_to_sha:newer.commit_sha};
  assert.equal(retireMergedMissingReportReview(doc,expected,pull,lock,now),doc);
});
