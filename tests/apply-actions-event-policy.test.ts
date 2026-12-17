import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  allowEvents,
  allowedEvents,
  BRIDGE_WORKFLOW,
  policiesFrom,
  policyPayload,
  requiredEvents,
  targetsWorkflow,
} from "../scripts/apply-actions-event-policy.ts";

test("bridge events are read from the approved workflow itself", () => {
  const events = requiredEvents(
    readFileSync("templates/bridge/notify-action-worker.yml", "utf8")
  );
  assert.deepEqual(events, ["merge_group", "pull_request_target", "push", "workflow_run"]);
  assert.throws(() => requiredEvents("jobs: {}"), /events are invalid/);
  assert.throws(() => requiredEvents("on: merge_group\non: push\n"), /malformed/);
});

test("only policies that include the bridge workflow are targeted", () => {
  const policy = {
    conditions: { workflow_path: { include: [BRIDGE_WORKFLOW], exclude: [] } },
  };
  assert.equal(targetsWorkflow(policy, BRIDGE_WORKFLOW), true);
  assert.equal(
    targetsWorkflow(
      { conditions: { workflow_path: { include: [BRIDGE_WORKFLOW], exclude: [BRIDGE_WORKFLOW] } } },
      BRIDGE_WORKFLOW
    ),
    false
  );
  assert.equal(
    targetsWorkflow({ conditions: { workflow_path: { include: [".github/workflows/other.yml"] } } }, BRIDGE_WORKFLOW),
    false
  );
  assert.equal(targetsWorkflow({}, BRIDGE_WORKFLOW), false);
  assert.equal(
    targetsWorkflow(
      { conditions: { workflow_path: { include: ["~ALL"], exclude: [] } } },
      BRIDGE_WORKFLOW
    ),
    true
  );
  assert.equal(
    targetsWorkflow(
      { conditions: { workflow_path: { include: [".github/workflows/*.yml"], exclude: [] } } },
      BRIDGE_WORKFLOW
    ),
    true
  );
  assert.equal(
    targetsWorkflow(
      {
        conditions: {
          workflow_path: { include: ["~ALL"], exclude: [".github/workflows/*.yml"] },
        },
      },
      BRIDGE_WORKFLOW
    ),
    false
  );
});

test("allowing events only widens the allowlist and is idempotent", () => {
  const policy = {
    id: 7,
    name: "p",
    enforcement: "active",
    conditions: { workflow_path: { include: [BRIDGE_WORKFLOW], exclude: [] } },
    rules: [
      { type: "restrict_action_events", parameters: { allowed_events: ["push", "issues"] } },
    ],
  };
  const first = allowEvents(policy, ["merge_group", "push", "workflow_run"]);
  assert.deepEqual(first.added, ["merge_group", "workflow_run"]);
  assert.deepEqual(allowedEvents(first.policy), ["push", "issues", "merge_group", "workflow_run"]);
  const second = allowEvents(first.policy, ["merge_group", "push", "workflow_run"]);
  assert.deepEqual(second.added, []);
  assert.equal(second.policy, first.policy);
});

test("a policy without an event rule gains exactly one allowlist", () => {
  const { policy, added } = allowEvents({ name: "p" }, ["merge_group"]);
  assert.deepEqual(added, ["merge_group"]);
  assert.equal(policy.rules?.length, 1);
  assert.equal(policy.rules?.[0]?.type, "restrict_action_events");
  assert.deepEqual(allowedEvents(policy), ["merge_group"]);
});

test("policy payloads never send read-only identity fields", () => {
  const payload = policyPayload({
    id: 9,
    name: "named",
    enforcement: "active",
    conditions: { workflow_path: { include: [BRIDGE_WORKFLOW], exclude: [] } },
    rules: [],
  });
  assert.deepEqual(Object.keys(payload).sort(), ["conditions", "enforcement", "name", "rules"]);
  assert.equal(JSON.stringify(payload).includes('"id"'), false);
});

test("policy responses are accepted only in the documented shapes", () => {
  assert.deepEqual(policiesFrom([]), []);
  assert.deepEqual(policiesFrom({ policies: [{ name: "a" }] }), [{ name: "a" }]);
  assert.throws(() => policiesFrom({}), /malformed/);
  assert.throws(() => policiesFrom("no"), /malformed/);
});
