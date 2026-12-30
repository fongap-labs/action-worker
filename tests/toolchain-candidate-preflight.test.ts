import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseDependencyPolicy } from "../scripts/dependency-version-policy.ts";
import { buildToolchainCandidatePreflight } from "../scripts/toolchain-candidate-preflight.ts";
import { createEmptyLedger, recordDedupe } from "../scripts/state-ledger.ts";

const policyBytes = readFileSync(new URL("../policies/dependency-versions.json", import.meta.url));
const policyHash = createHash("sha256").update(policyBytes).digest("hex");
const policy = parseDependencyPolicy(JSON.parse(policyBytes.toString("utf8")) as unknown, "fongap-labs");
const now = "2026-12-24T05:00:00.000Z";
const expiresAt = "2027-06-22T05:00:00.000Z";
const ghsa = "GHSA-2345-6789-CFGH";

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function ledgerWithCandidate(options: {
  policyHash?: string;
  currentVersion?: string;
  candidateVersion?: string;
  candidateId?: string;
  advisoryIds?: string[];
}) {
  const targetPolicyHash = options.policyHash ?? policyHash;
  const currentVersion = options.currentVersion ?? "24.24.0";
  const candidateVersion = options.candidateVersion ?? "24.25.0";
  const advisoryIds = options.advisoryIds ?? [];
  const candidateId = options.candidateId ?? digest(
    advisoryIds.length
      ? ["tool:node", currentVersion, candidateVersion, targetPolicyHash, advisoryIds]
      : ["tool:node", currentVersion, candidateVersion, targetPolicyHash],
  );
  const nowMs = Date.parse(now);
  let document = createEmptyLedger("toolchain-discovery", now);
  document = recordDedupe(
    document,
    `toolchain:candidate:tool:node:${candidateId}`,
    `tool:node|${currentVersion}|${candidateVersion}|${targetPolicyHash}`,
    expiresAt,
    nowMs,
  );
  for (const advisoryId of advisoryIds) {
    document = recordDedupe(
      document,
      `toolchain:advisory:tool:node:${advisoryId}:${targetPolicyHash}`,
      `tool:node:${advisoryId}`,
      expiresAt,
      nowMs,
    );
  }
  return document;
}

test("missing ledger reports no candidates without claiming validation", () => {
  const report = buildToolchainCandidatePreflight(policy, policyHash, null, now);
  assert.equal(report.status, "no_candidates");
  assert.equal(report.ledger_status, "missing");
  assert.deepEqual(report.candidates, []);
});

test("current candidate facts are ready for isolated validation only", () => {
  const report = buildToolchainCandidatePreflight(policy, policyHash, ledgerWithCandidate({}), now);
  assert.equal(report.status, "ready");
  assert.equal(report.candidates[0]?.status, "ready");
  assert.equal(report.candidates[0]?.candidate_version, "24.25.0");
  assert.equal(report.candidates[0]?.reason, null);
});

test("advisory candidate identity is rechecked against durable advisory IDs", () => {
  const report = buildToolchainCandidatePreflight(
    policy,
    policyHash,
    ledgerWithCandidate({ advisoryIds: [ghsa] }),
    now,
  );
  assert.equal(report.status, "ready");
  assert.deepEqual(report.candidates[0]?.advisory_ids, [ghsa]);
});

test("stale policy and altered candidate identities cannot proceed", () => {
  const stale = buildToolchainCandidatePreflight(
    policy,
    policyHash,
    ledgerWithCandidate({ policyHash: "a".repeat(64) }),
    now,
  );
  assert.equal(stale.status, "blocked");
  assert.equal(stale.candidates[0]?.reason, "policy_digest_changed");

  const altered = buildToolchainCandidatePreflight(
    policy,
    policyHash,
    ledgerWithCandidate({ candidateId: "b".repeat(64) }),
    now,
  );
  assert.equal(altered.status, "blocked");
  assert.equal(altered.candidates[0]?.reason, "candidate_identity_mismatch");
});

test("toolchain candidate help needs no ledger credentials and unknown flags are not report paths", () => {
  const script = fileURLToPath(new URL("../scripts/toolchain-candidate-preflight.ts", import.meta.url));
  const invoke = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 5000,
    env: { PATH: "", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
  });
  const help = invoke("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /report-path/);
  assert.match(help.stdout, /read-only/i);
  for (const args of [["--dry-run"], ["--bogus"], ["report.json", "--bad"]]) {
    const error = invoke(...args);
    assert.equal(error.status, 64, error.stderr);
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /Usage:/);
  }
});
