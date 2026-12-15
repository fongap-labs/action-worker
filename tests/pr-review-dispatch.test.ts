import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReviewDispatch } from "../scripts/dispatch-pr-review.ts";
import { pullAllowsFacts } from "../scripts/resolve-pr-facts.ts";
import { validatePayload } from "../scripts/validate-pr-payload.ts";
import { attestFixtureStatuses } from "./attested-status-fixtures.ts";

const controlRepository = "fongap/control";
const headSha = "a".repeat(40);
const runUrl = `https://github.com/${controlRepository}/actions/runs/123`;
const repository = "fongap/example";

function pull(overrides: Record<string, unknown> = {}): unknown {
  return { state: "open", head: { sha: headSha }, ...overrides };
}

function statuses(...items: Array<Record<string, unknown>>): unknown {
  return attestFixtureStatuses({ statuses: items }, repository, headSha);
}

test("pull request facts accept a merged pull request only when the caller opts in", () => {
  const open = { state: "open" };
  const merged = { state: "closed", merged: true };
  const abandoned = { state: "closed", merged: false };
  assert.equal(pullAllowsFacts(open, false), true);
  assert.equal(pullAllowsFacts(merged, false), false);
  assert.equal(pullAllowsFacts(merged, true), true);
  assert.equal(pullAllowsFacts(abandoned, true), false);
  assert.equal(pullAllowsFacts({ state: "closed" }, true), false);
  assert.equal(pullAllowsFacts(undefined, true), false);
});

test("AI review dispatch builds a payload the shared PR payload contract accepts", () => {
  const body = JSON.parse(buildReviewDispatch("fongap/example", "42", "review-9-1", headSha)) as {
    event_type: string;
    client_payload: Record<string, unknown>;
  };
  assert.equal(body.event_type, "run-pr-review");
  assert.deepEqual(body.client_payload, {
    schema_version: "1",
    request_id: "review-9-1",
    repository: "fongap/example",
    pr_number: 42,
    head_sha: headSha,
  });
  validatePayload(body.client_payload);
});

test("AI review dispatch rejects malformed identity before any GitHub call", () => {
  assert.throws(
    () => buildReviewDispatch("bad repository", "42", "review-1", headSha),
    /repository/
  );
  assert.throws(() => buildReviewDispatch("fongap/example", "0", "review-1", headSha), /PR number/);
  assert.throws(
    () => buildReviewDispatch("fongap/example", "4x", "review-1", headSha),
    /PR number/
  );
  assert.throws(() => buildReviewDispatch("fongap/example", "42", "bad id", headSha), /request id/);
  assert.throws(() => buildReviewDispatch("fongap/example", "42", "review-1", "abc"), /head SHA/);
});
