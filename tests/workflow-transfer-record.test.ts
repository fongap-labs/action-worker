import assert from "node:assert/strict";
import { test } from "node:test";
import { isSingleWorkflowTransfer } from "../scripts/validate-change-record.ts";

const workflow = ".github/workflows/notify-action-worker.yml";

test("changelog exemption is limited to authorized single workflow transfers", () => {
  assert.equal(isSingleWorkflowTransfer(true, "chore", false, [workflow]), true);
  assert.equal(isSingleWorkflowTransfer(false, "chore", false, [workflow]), false);
  assert.equal(isSingleWorkflowTransfer(true, "fix", false, [workflow]), false);
  assert.equal(isSingleWorkflowTransfer(true, "chore", true, [workflow]), false);
  assert.equal(isSingleWorkflowTransfer(true, "chore", false, [workflow, "README.md"]), false);
  assert.equal(
    isSingleWorkflowTransfer(true, "chore", false, [".github/workflows/other.yml"]),
    false
  );
  assert.equal(isSingleWorkflowTransfer(true, "chore", false, []), false);
});
