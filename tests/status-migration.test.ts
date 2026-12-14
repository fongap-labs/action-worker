import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hasVerifiedControlStatus } from "../scripts/ci-evidence.ts";
import { prCiScopeDescription } from "../scripts/ci-scope-receipt.ts";
import {
  hasValidStatusAttestation,
  signedStatusDescription,
  statusAttestationFingerprint,
} from "../scripts/status-attestation.ts";

const subject = {
  repository: "fongap-labs/ai-gateway",
  sha: "75f3a5c59ca0800395b07f55a913224fde87f3f1",
  context: "PR Governance",
};
const receipt = {
  id: 57943435163,
  context: subject.context,
  state: "success",
  description: "Action Worker PR governance passed",
  target_url: "https://github.com/fongap-labs/action-worker/actions/runs/41648017125",
  created_at: "2026-11-03T13:53:00Z",
};
const token = "migration-test-status-token";
process.env.AW_STATUS_KEYRING = JSON.stringify({
  schema_version: 1,
  active: "test",
  keys: { test: Buffer.alloc(32, 11).toString("base64url") },
  legacy_tokens: [token],
});

function signedAw1StatusDescription(status: typeof receipt, signingToken: string): string {
  const message = JSON.stringify([
    "action-worker-status-v1",
    subject.repository.toLowerCase(),
    subject.sha.toLowerCase(),
    status.context,
    status.state,
    status.description,
    status.target_url,
  ]);
  const signature = createHmac("sha256", signingToken).update(message).digest("base64url");
  return `${status.description} [aw1:${signature}]`;
}

test("the remaining migration contains 15 unique SHA-256 receipts from before signing", () => {
  const policy = JSON.parse(
    readFileSync(new URL("../policies/status-migration.json", import.meta.url), "utf8")
  );
  assert.equal(policy.schema_version, 1);
  assert.equal(policy.recorded_before, "2026-11-03T21:29:15Z");
  assert.equal(policy.fingerprints.length, 15);
  assert.equal(new Set(policy.fingerprints).size, 15);
  for (const digest of policy.fingerprints) assert.match(digest, /^[0-9a-f]{64}$/);
});

test("a recorded pre-signing status is recognized only for its exact subject and payload", () => {
  assert.equal(hasValidStatusAttestation(receipt, subject), true);
  for (const changed of [
    { id: receipt.id + 1 },
    { id: undefined },
    { state: "failure" },
    { state: "pending" },
    { description: "Forged success" },
    { context: "validate-merge" },
    { target_url: `${receipt.target_url}0` },
    { created_at: "2026-11-03T13:53:01Z" },
    { created_at: "2026-11-04T00:00:00Z" },
    { created_at: undefined },
    { description: `${receipt.description} [aw1:${"a".repeat(43)}]` },
  ])
    assert.equal(
      hasValidStatusAttestation({ ...receipt, ...changed }, subject),
      false,
      JSON.stringify(changed)
    );
  assert.equal(
    hasValidStatusAttestation(receipt, { ...subject, repository: "fongap-labs/other" }),
    false
  );
  assert.equal(hasValidStatusAttestation(receipt, { ...subject, sha: "a".repeat(40) }), false);
});

test("legacy aw1 and new aw2 signatures verify without a GitHub API token", () => {
  const status = { ...receipt, id: receipt.id + 1, created_at: "2026-11-04T00:00:00Z" };
  assert.equal(hasValidStatusAttestation(status, subject), false);
  const legacyDescription = signedAw1StatusDescription(status, token);
  assert.equal(
    hasValidStatusAttestation({ ...status, description: legacyDescription }, subject),
    true
  );
  const description = signedStatusDescription({
    ...subject,
    state: "success",
    description: receipt.description,
    targetUrl: receipt.target_url,
  });
  const originalStatusToken = process.env.AW_STATUS_TOKEN;
  process.env.AW_STATUS_TOKEN = "not-the-legacy-signing-key";
  try {
    assert.equal(hasValidStatusAttestation({ ...status, description }, subject), true);
    assert.equal(
      hasValidStatusAttestation({ ...status, description: legacyDescription }, subject),
      true
    );
  } finally {
    if (originalStatusToken === undefined) delete process.env.AW_STATUS_TOKEN;
    else process.env.AW_STATUS_TOKEN = originalStatusToken;
  }
});

test("approved recovery receipts accept only the exact reviewed status objects", () => {
  const policy = JSON.parse(
    readFileSync(new URL("../policies/dev-write-recoveries.json", import.meta.url), "utf8")
  );
  const recovery = policy.recoveries[0];
  const receipts = recovery.status_receipts as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(receipts).sort(), [
    "Dev CI Evidence",
    "Dev PR Governance",
    "validate-merge-dev",
  ]);
  for (const [context, receipt] of Object.entries(receipts)) {
    const subject = {
      repository: recovery.repository as string,
      sha: recovery.head_sha as string,
      context,
    };
    const status = { ...receipt };
    const fingerprint = statusAttestationFingerprint(status, subject);
    assert.match(fingerprint ?? "", /^[0-9a-f]{64}$/);
    assert.equal(hasValidStatusAttestation(status, subject), false);
    assert.equal(hasValidStatusAttestation(status, subject, fingerprint ?? undefined), true);
    for (const changed of [
      { id: Number(status.id) + 1 },
      { state: "failure" },
      { description: String(status.description) + " changed" },
      { context: "another status" },
      { target_url: String(status.target_url) + "0" },
      { created_at: "2026-12-01T13:14:35Z" },
    ]) {
      assert.equal(
        hasValidStatusAttestation({ ...status, ...changed }, subject, fingerprint ?? undefined),
        false,
        context + ": " + JSON.stringify(changed)
      );
    }
    assert.equal(
      hasValidStatusAttestation(
        status,
        { ...subject, repository: "fongap-labs/other" },
        fingerprint ?? undefined
      ),
      false
    );
  }
});

test("the app-source baseline recovery is pinned to the approved CI-only write and PR", () => {
  const policy = JSON.parse(
    readFileSync(new URL("../policies/dev-write-recoveries.json", import.meta.url), "utf8")
  );
  const recovery = policy.recoveries.find(
    (entry: Record<string, unknown>) => entry.id === "app-source-244"
  );
  assert.ok(recovery);
  assert.equal(recovery.mode, "baseline");
  assert.equal(recovery.repository, "fongap-labs/app-source");
  assert.equal(recovery.incident_number, 244);
  assert.equal(recovery.pr_number, 242);
  assert.equal(recovery.write_sha, "be8f4f36b119a22fbb0c6eb970e32048e15cec64");
  assert.equal(recovery.base_sha, "16765c3ae8b8df76a47f924a5379679ef05ac2d3");
  assert.equal(recovery.head_sha, "abfd56e67223f9b7b21c4691d06dd5a547245fb1");
  assert.equal(recovery.private_ci_run_id, 46795012569);
  assert.equal(recovery.gate_run_id, 46795396687);
  assert.equal(recovery.commit_shas.length, 4);
  assert.equal(recovery.changed_paths.length, 5);
  assert.deepEqual(Object.keys(recovery.status_receipts).sort(), [
    "Dev CI Evidence",
    "Dev PR Governance",
    "validate-merge-dev",
  ]);
});

test("the delta-212 recovery is pinned to the queue-merged write and reviewed gate", () => {
  const policy = JSON.parse(
    readFileSync(new URL("../policies/dev-write-recoveries.json", import.meta.url), "utf8")
  );
  const recovery = policy.recoveries.find(
    (entry: Record<string, unknown>) => entry.id === "delta-212"
  );
  assert.ok(recovery);
  assert.equal(recovery.mode, "merged-write");
  assert.equal(recovery.repository, "fongap-labs/delta");
  assert.equal(recovery.incident_number, 215);
  assert.equal(recovery.pr_number, 212);
  assert.equal(recovery.write_sha, "bd1d1845f1d2fb0b764c86088bc9a5b9ee0b332a");
  assert.equal(recovery.base_sha, "628e9264abeb8ee241aebc322ca19118397eb4e2");
  assert.equal(recovery.head_sha, "b44928285a23f39431e36503c0d2912514692124");
  assert.equal(recovery.merge_sha, "a6db1b62a70e42b25bcb3be62025c7ab5ed9158d");
  assert.equal(recovery.gate_failure_stage, "merge-execution");
  assert.equal(recovery.ci_run_id, 48920808768);
  assert.equal(recovery.gate_run_id, 48922050889);
  assert.equal(recovery.fix_pr_number, 2469);
  assert.equal(recovery.fix_run_id, 48715494618);
  assert.deepEqual(Object.keys(recovery.status_receipts).sort(), [
    "Dev CI Evidence",
    "Dev PR Governance",
    "validate-merge-dev",
  ]);
});

test("approved recovery CI receipt still requires the successful original publisher run", async () => {
  const policy = JSON.parse(
    readFileSync(new URL("../policies/dev-write-recoveries.json", import.meta.url), "utf8")
  );
  const recovery = policy.recoveries[0];
  const status = {
    ...recovery.status_receipts["Dev CI Evidence"],
    context: "Dev CI Evidence",
  };
  const subject = {
    repository: recovery.repository as string,
    sha: recovery.head_sha as string,
    context: status.context,
  };
  const fingerprint = statusAttestationFingerprint(status, subject) ?? "";
  const scope = {
    repository: recovery.repository as string,
    prNumber: recovery.pr_number as number,
    targetBranch: "dev" as const,
    baseSha: recovery.base_sha as string,
    headSha: recovery.head_sha as string,
    mergeSha: recovery.merge_sha as string,
  };
  const run = {
    id: recovery.ci_run_id as number,
    repository: { full_name: "fongap-labs/action-worker" },
    path: ".github/workflows/central-ci-dispatch.yml",
    head_branch: "main",
    head_sha: "22dfdf0cb1c2ed28eb7c6fb906bf7084264d21f3",
    event: "repository_dispatch",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    run_started_at: "2026-12-01T13:03:00Z",
    updated_at: "2026-12-01T13:12:46Z",
  };
  const reader = {
    async get() {
      return run;
    },
  };
  const statuses = { statuses: [status] };
  assert.equal(
    await hasVerifiedControlStatus(reader, statuses, subject.context, {
      targetRepository: subject.repository,
      targetSha: subject.sha,
      expectedPrScope: scope,
      approvedStatusFingerprint: fingerprint,
      retryDelayMs: 0,
    }),
    true
  );
  assert.equal(
    await hasVerifiedControlStatus(reader, statuses, subject.context, {
      targetRepository: subject.repository,
      targetSha: subject.sha,
      expectedPrScope: scope,
      approvedStatusFingerprint: "a".repeat(64),
      retryDelayMs: 0,
    }),
    false
  );
  assert.equal(prCiScopeDescription(scope), String(status.description).split(" [aw2:")[0]);
  const failingReader = {
    async get() {
      return { ...run, conclusion: "failure" };
    },
  };
  assert.equal(
    await hasVerifiedControlStatus(failingReader, statuses, subject.context, {
      targetRepository: subject.repository,
      targetSha: subject.sha,
      expectedPrScope: scope,
      approvedStatusFingerprint: fingerprint,
      retryDelayMs: 0,
    }),
    false
  );
});

test("a migrated status still requires the original successful publishing run and time window", async () => {
  const run = {
    id: 41648017125,
    repository: { full_name: "fongap-labs/action-worker" },
    path: ".github/workflows/handle-pr-dispatch.yml",
    head_branch: "main",
    status: "completed",
    conclusion: "success",
    run_started_at: "2026-11-03T13:50:53Z",
    updated_at: "2026-11-03T13:53:12Z",
  };
  const verify = (changed: Record<string, unknown>) =>
    hasVerifiedControlStatus(
      {
        async get() {
          return { ...run, ...changed };
        },
      },
      { statuses: [receipt] },
      subject.context,
      {
        targetRepository: subject.repository,
        targetSha: subject.sha,
        retryDelayMs: 0,
      }
    );
  assert.equal(await verify({}), true);
  for (const changed of [
    { conclusion: "failure" },
    { head_branch: "other" },
    { path: ".github/workflows/intake.yml" },
    { repository: { full_name: "attacker/fork" } },
    { run_started_at: "2026-11-04T00:00:00Z", updated_at: "2026-11-04T01:00:00Z" },
  ])
    assert.equal(await verify(changed), false, JSON.stringify(changed));
});
