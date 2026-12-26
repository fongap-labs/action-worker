import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cleanupBase, cleanupHead, cleanupTree, cleanupExpiry, cleanupWaiverMode, verifyCleanupFacts } from "../scripts/delta-cleanup-waiver.ts";
const scope = { repository: "fongap-labs/delta", branch: "main", private: "false",
  base: cleanupBase, head: cleanupHead, pr: "540", action: "run-central-ci", queueRef: "" };
const now = cleanupExpiry - 1000;
const queueHead = "a".repeat(40);
const queue = { ...scope, pr: "0", head: queueHead, action: "run-central-ci-merge-group",
  queueRef: `refs/heads/gh-readonly-queue/main/pr-540-${cleanupBase}` };
const facts = { actual: "b".repeat(40), tree: cleanupTree,
  parents: [cleanupBase, cleanupHead], files: Array.from({length: 100}, (_, i) => `evidence/${i}.md`) };

test("one-time cleanup waiver is exact and expires", () => {
  assert.equal(cleanupWaiverMode(scope, now), "pr");
  assert.equal(cleanupWaiverMode(queue, now), "queue");
  for (const invalid of [
    {...scope, repository: "fongap-labs/ai-gateway"}, {...scope, private: "true"},
    {...scope, branch: "next"}, {...scope, base: queueHead}, {...scope, head: queueHead},
    {...scope, pr: "541"}, {...scope, action: "run-central-ci-ref"},
    {...queue, queueRef: queue.queueRef.replace("540", "541")},
    {...queue, action: "run-central-ci-ref"}, {...queue, queueRef: ""}, {...queue, head: "invalid"},
  ]) assert.equal(cleanupWaiverMode(invalid, now), null);
  assert.equal(cleanupWaiverMode(scope, cleanupExpiry), null);
});
test("only the reviewed checkout and actual queue candidate pass", () => {
  assert.doesNotThrow(() => verifyCleanupFacts("pr", cleanupHead, facts));
  assert.doesNotThrow(() => verifyCleanupFacts("queue", queueHead, {...facts, actual: queueHead, parents: [cleanupBase]}));
  for (const invalid of [
    {...facts, tree: queueHead}, {...facts, parents: [queueHead, cleanupHead]},
    {...facts, parents: [cleanupBase, queueHead]}, {...facts, files: facts.files.slice(1)},
    {...facts, files: ["apps/desktop/main.ts", ...facts.files.slice(1)]},
  ]) assert.throws(() => verifyCleanupFacts("pr", cleanupHead, invalid));
  assert.throws(() => verifyCleanupFacts("queue", queueHead, facts));
});
test("both platform runners use current trusted controls and explicitly disclose the waiver", () => {
  const workflow = readFileSync(".github/workflows/central-ci-sandbox.yml", "utf8");
  assert.match(workflow, /aw-runtime\/scripts\/delta-cleanup-waiver\.ts/);
  assert.match(workflow, /aw-security\/scripts\/delta-cleanup-waiver\.ts/);
  assert.equal(workflow.match(/product platform tests WAIVED once; NOT a product or release acceptance/g)?.length, 2);
  const dispatch = readFileSync(".github/workflows/central-ci-dispatch.yml", "utf8");
  assert.match(dispatch, /name: Central CI \/ Security/);
});
