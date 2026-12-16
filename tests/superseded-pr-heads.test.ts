import assert from "node:assert/strict";
import { test } from "node:test";
import { supersededHeadShas } from "../scripts/superseded-pr-heads.ts";

const CONTROL = "fongap-labs/action-worker";
const REPOSITORY = "fongap-labs/delta";
const OLD_HEAD = "a".repeat(40);
const BASE_PARENT = "b".repeat(40);
const TIP = "c".repeat(40);
const GATE_CONTEXTS = new Set(["PR Governance", "CI Evidence", "validate-merge"]);

function centralStatus(context = "CI Evidence", runId = 42) {
  return {
    context,
    state: "pending",
    target_url: `https://github.com/${CONTROL}/actions/runs/${runId}`,
    description: "Central CI running",
  };
}

function discover(overrides: Partial<Parameters<typeof supersededHeadShas>[0]> = {}): string[] {
  return supersededHeadShas({
    parents: [OLD_HEAD],
    targetTip: TIP,
    comparisons: new Map([[OLD_HEAD, "diverged"]]),
    statuses: new Map([[OLD_HEAD, { statuses: [centralStatus()] }]]),
    gateContexts: GATE_CONTEXTS,
    controlRepository: CONTROL,
    attest: () => true,
    ...overrides,
  });
}

test("a PR-only parent with a signed central status is superseded", () => {
  assert.deepEqual(discover(), [OLD_HEAD]);
  assert.deepEqual(discover({ comparisons: new Map([[OLD_HEAD, "ahead"]]) }), [OLD_HEAD]);
});

test("base history merged into the branch is never superseded", () => {
  for (const relation of ["behind", "identical", ""]) {
    assert.deepEqual(discover({ comparisons: new Map([[OLD_HEAD, relation]]) }), [], relation);
  }
  assert.deepEqual(discover({ parents: [TIP] }), []);
});

test("only signed central gate statuses justify a cancellation", () => {
  assert.deepEqual(
    discover({ statuses: new Map([[OLD_HEAD, { statuses: [centralStatus("Unrelated")] }]]) }),
    []
  );
  assert.deepEqual(
    discover({
      statuses: new Map([
        [OLD_HEAD, { statuses: [centralStatus("CI Evidence", 42)].map((item) => ({ ...item, target_url: "https://example.com/actions/runs/42" })) }],
      ]),
    }),
    []
  );
  assert.deepEqual(discover({ attest: () => false }), []);
  assert.deepEqual(discover({ statuses: new Map([[OLD_HEAD, { statuses: [] }]]) }), []);
  assert.deepEqual(discover({ statuses: new Map([[OLD_HEAD, { statuses: "invalid" }]]) }), []);
});

test("a status from another repository or a malformed run URL is ignored", () => {
  for (const url of [
    "https://github.com/fongap-labs/other/actions/runs/42",
    "https://github.com/fongap-labs/action-worker/actions/runs/not-a-number",
    "",
  ]) {
    assert.deepEqual(
      discover({
        statuses: new Map([
          [OLD_HEAD, { statuses: [{ ...centralStatus(), target_url: url }] }],
        ]),
      }),
      [],
      url
    );
  }
});

test("each superseded head is returned once across merge parents", () => {  assert.deepEqual(
    discover({
      parents: [BASE_PARENT, OLD_HEAD, OLD_HEAD],
      comparisons: new Map([
        [BASE_PARENT, "behind"],
        [OLD_HEAD, "diverged"],
      ]),
      statuses: new Map([
        [BASE_PARENT, { statuses: [centralStatus()] }],
        [OLD_HEAD, { statuses: [centralStatus("PR Governance"), centralStatus("validate-merge")] }],
      ]),
    }),
    [OLD_HEAD]
  );
});
