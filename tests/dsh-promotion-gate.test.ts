import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { assertDshCandidateScope } from "../scripts/dsh-candidate-scope.ts";
import { test } from "node:test";
import { createEmptyLedger, validateDshPromotionReceipt, type DshCandidateRecord } from "../scripts/state-ledger.ts";
import {
  assertCurrentDshTag,
  matchingPromotionReceipt,
  parseDshArtifactCorrection,
  promotionPolicyDigest,
  verifyDshArtifactCorrection,
} from "../scripts/dsh-promotion-gate.ts";

const sha = (char: string) => char.repeat(40);
const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const base = sha("a");
const head = sha("b");
const commit = sha("c");
const lock = (version: string, source: string, artifact: string) =>
  `${JSON.stringify({
    schema_version: 1,
    engine: {
      repository: "https://github.com/deepseek-ai/deepseek-harness",
      ref: `dsh-v${version}`,
      version,
      commit: source,
    },
    source: { mode: "fixed-commit", tarball_integrity: `sha256:${artifact.repeat(64)}` },
  })}\n`;
const baseLock = lock("0.3.0-rc.5", sha("d"), "d");
const candidateLock = lock("0.4.0-rc.1", commit, "e");
const policyDigest = promotionPolicyDigest();
const receipt = {
  base_sha: base,
  head_sha: head,
  head_tree: sha("f"),
  base_lock_digest: digest(baseLock),
  candidate_lock_digest: digest(candidateLock),
  policy_digest: policyDigest,
  run_ids: [1, 2, 3] as [number, number, number],
};
const record: DshCandidateRecord = {
  candidate_key: "dsh-" + "a".repeat(64),
  target_repository: "fongap-labs/delta",
  target_branch: "main",
  upstream_repository: "deepseek-ai/deepseek-harness",
  tag: "dsh-v0.4.0-rc.1",
  version: "0.4.0-rc.1",
  commit_sha: commit,
  status: "VALIDATED",
  first_seen_at: "2026-12-27T00:00:00Z",
  updated_at: "2026-12-27T00:00:00Z",
  pr_number: 12,
  reason: null,
  rejected_at: null,
  promotion_receipt: receipt,
};
const make = () => {
  const doc = createEmptyLedger("dsh-upstream", "2026-12-27T00:00:00Z");
  doc.dsh_upstream.candidates[record.candidate_key] = { ...record };
  doc.dsh_upstream.observed_tags["a".repeat(64)] = {
    tag_key: "a".repeat(64),
    target_repository: record.target_repository,
    target_branch: record.target_branch,
    upstream_repository: record.upstream_repository,
    tag: record.tag,
    original_commit_sha: commit,
    current_commit_sha: commit,
    first_seen_at: record.first_seen_at,
    moved_at: null,
    moved_to_sha: null,
  };
  return doc;
};
const context = { base, head, pr: 12, baseLock, candidateLock, policyDigest };

test("only current complete immutable receipt permits candidate promotion", () => {
  assert.deepEqual(matchingPromotionReceipt(make(), context), receipt);
  for (const wrong of [
    { ...context, base: sha("1") },
    { ...context, head: sha("1") },
    { ...context, pr: 13 },
    { ...context, candidateLock: candidateLock + " " },
    { ...context, policyDigest: digest("other") },
  ]) {
    assert.throws(() => matchingPromotionReceipt(make(), wrong));
  }
  const noReceipt = make();
  delete noReceipt.dsh_upstream.candidates[record.candidate_key]!.promotion_receipt;
  assert.throws(() => matchingPromotionReceipt(noReceipt, context), /lacks current/);
  const moved = make();
  moved.dsh_upstream.observed_tags["a".repeat(64)]!.moved_at = record.updated_at;
  assert.throws(() => matchingPromotionReceipt(moved, context), /moved/);
  const failed = make();
  failed.dsh_upstream.candidates[record.candidate_key]!.status = "REVIEW_REQUIRED";
  assert.throws(() => matchingPromotionReceipt(failed, context), /lacks current/);
});

test("a complete legacy Beta receipt still cannot promote a Beta product release", () => {
  const doc = make();
  const beta = lock("0.4.1-beta.1", commit, "e");
  const betaRecord = doc.dsh_upstream.candidates[record.candidate_key]!;
  betaRecord.version = "0.4.1-beta.1";
  betaRecord.tag = "dsh-v0.4.1-beta.1";
  betaRecord.promotion_receipt = { ...receipt, candidate_lock_digest: digest(beta) };
  doc.dsh_upstream.observed_tags["a".repeat(64)]!.tag = betaRecord.tag;
  assert.throws(() => matchingPromotionReceipt(doc, { ...context, candidateLock: beta }), /stable or RC/u);
});

const officialFetch = (version: string, bytes: string): typeof fetch => {
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const tarball = `https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-${version}.tgz`;
  const meta = { name: "@deepseek-ai/dsh", version, dist: { tarball, integrity } };
  return (async (url: string | URL | Request) =>
    String(url).endsWith(".tgz") ? new Response(bytes) : Response.json(meta)) as typeof fetch;
};

type LockFixture = {
  engine: { repository: string; ref: string; version: string; commit: string };
  source: { mode: string; tarball_integrity: string };
  excluded?: string[];
};

const correctionFixture = () => {
  const bytes = "official rc1 tarball fixture";
  const official = digest(bytes);
  const value = JSON.parse(lock("0.4.0-rc.1", commit, "e")) as LockFixture;
  value.source.tarball_integrity = official;
  const prior = JSON.parse(lock("0.4.0-rc.1", commit, "d")) as LockFixture;
  return { bytes, official, prior, value };
};

test("same-release artifact correction is verified against the official npm tarball", async () => {
  const fixture = correctionFixture();
  const baseRaw = JSON.stringify(fixture.prior) + "\n";
  const candidateRaw = JSON.stringify(fixture.value) + "\n";
  const correction = parseDshArtifactCorrection(baseRaw, candidateRaw);
  assert.deepEqual(correction, { version: "0.4.0-rc.1", commit, digest: fixture.official });
  await verifyDshArtifactCorrection(correction!, officialFetch("0.4.0-rc.1", fixture.bytes));
  await assert.rejects(
    verifyDshArtifactCorrection(correction!, officialFetch("0.4.0-rc.1", "tampered tarball")),
    /does not match the official verified tarball digest/,
  );
  assert.throws(
    () => matchingPromotionReceipt(make(), { ...context, baseLock: baseRaw, candidateLock: candidateRaw }),
    /must pin a new version/,
  );
});

test("same-release correction rejects release identity or non-digest changes", () => {
  const fixture = correctionFixture();
  const parse = (prior: unknown, value: unknown) =>
    parseDshArtifactCorrection(JSON.stringify(prior) + "\n", JSON.stringify(value) + "\n");
  assert.notEqual(parse(fixture.prior, fixture.value), null);
  const candidateMutations: Array<(value: LockFixture) => void> = [
    (value) => { value.engine.repository = "https://example.test/fork"; },
    (value) => { value.engine.ref = "dsh-v0.4.0-rc.2"; },
    (value) => { value.engine.version = "0.4.0-rc.2"; },
    (value) => { value.engine.commit = sha("9"); },
    (value) => { value.source.mode = "registry"; },
    (value) => { value.source.tarball_integrity = fixture.prior.source.tarball_integrity; },
    (value) => { value.source.tarball_integrity = "sha256:not-a-digest"; },
    (value) => { value.excluded = [...(value.excluded ?? []), "packages/extra"]; },
  ];
  for (const mutate of candidateMutations) {
    const value = structuredClone(fixture.value);
    mutate(value);
    assert.equal(parse(fixture.prior, value), null);
  }
  const baseMutations: Array<(prior: LockFixture) => void> = [
    (prior) => { prior.engine.repository = "https://example.test/fork"; },
    (prior) => { prior.engine.ref = "dsh-v0.4.0-rc.2"; },
    (prior) => { prior.source.mode = "registry"; },
  ];
  for (const mutate of baseMutations) {
    const prior = structuredClone(fixture.prior);
    mutate(prior);
    assert.equal(parse(prior, fixture.value), null);
  }
  const mismatchedTag = structuredClone(fixture);
  mismatchedTag.prior.engine.version = "1.2.3";
  mismatchedTag.prior.engine.ref = "dsh-v1.2.4";
  mismatchedTag.value.engine.version = "1.2.3";
  mismatchedTag.value.engine.ref = "dsh-v1.2.4";
  assert.equal(parse(mismatchedTag.prior, mismatchedTag.value), null);
});

test("promotion receipt requires three distinct successful run identities", () => {
  assert.deepEqual(validateDshPromotionReceipt(receipt), receipt);
  assert.throws(() => validateDshPromotionReceipt({ ...receipt, run_ids: [1, 1, 3] }));
});

test("invalid upstream tag does not perform a network read", async () => {
  await assert.rejects(assertCurrentDshTag("../invalid", commit), /Invalid DSH/);
});

test("version-specific cohort cannot edit historical patches, product code or security policy", () => {
  const changes = [
    { path:"engine/lock.json",status:"M" },
    { path:"engine/runtime-inputs.json",status:"M" },
    { path:"engine/upstream-decisions.json",status:"M" },
    { path:"engine/dsh-dependencies/0.4.0-rc.1/package-lock.json",status:"A" },
    { path:"engine/dsh-patches/0.4.0-rc.1/manifest.json",status:"A" },
    { path:"engine/dsh-patches/0.4.0-rc.1/01-privacy.json",status:"A" },
  ];
  assert.doesNotThrow(()=>assertDshCandidateScope(baseLock,candidateLock,changes,true));
  assert.doesNotThrow(()=>assertDshCandidateScope(baseLock,candidateLock,changes.slice(0,1),false));
  assert.throws(()=>assertDshCandidateScope(baseLock,candidateLock,changes.slice(0,1),true),/incomplete/);
  for (const extra of [
    { path:".github/workflows/dsh-upstream-validation.yml",status:"M" },
    { path:"engine/dsh-patches/0.3.0-rc.5/01-privacy.json",status:"M" },
    { path:"engine/dsh-patches/0.4.0-rc.1/evil.mjs",status:"A" },
  ]) assert.throws(()=>assertDshCandidateScope(baseLock,candidateLock,[...changes,extra],true),/unexpected/);
  assert.throws(()=>assertDshCandidateScope(baseLock,candidateLock,changes.map(x=>x.path.endsWith("01-privacy.json")?{...x,status:"M"}:x),true),/unexpected/);
});
