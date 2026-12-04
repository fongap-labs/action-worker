import assert from "node:assert/strict";
import test from "node:test";

import { MAX_REPEATED_TOOL_CALL_BATCHES } from "#target/packages/core/agent-loop/src/constants.ts";
import {
  AgentLoopDetectedError,
  RepeatedToolCallBatchGuard,
} from "#target/packages/core/agent-loop/src/tool-loop-guard.ts";

const toolCall = (id, name, argumentsValue) => ({
  type: "tool-call",
  id,
  name,
  arguments: JSON.stringify(argumentsValue),
});

test("normalizes argument keys and ignores provider call identifiers", () => {
  const guard = new RepeatedToolCallBatchGuard();
  const first = toolCall("provider-1", "read", { path: "private/path", limit: 2 });
  const same = toolCall("provider-2", "read", { limit: 2, path: "private/path" });

  assert.equal(MAX_REPEATED_TOOL_CALL_BATCHES, 3);
  assert.doesNotThrow(() => guard.observe([first]));
  assert.doesNotThrow(() => guard.observe([same]));
  assert.throws(
    () => guard.observe([first]),
    (error) =>
      error instanceof AgentLoopDetectedError &&
      error.code === "AGENT_LOOP_DETECTED" &&
      error.message.includes("read") &&
      !error.message.includes("private/path"),
  );
});

test("preserves call order and distinguishes changed arguments", () => {
  const guard = new RepeatedToolCallBatchGuard();
  const read = toolCall("read-1", "read", { path: "/input" });
  const write = toolCall("write-1", "write", { path: "/output" });

  assert.doesNotThrow(() => guard.observe([read, write]));
  assert.doesNotThrow(() => guard.observe([write, read]));
  assert.doesNotThrow(() => guard.observe([read, write]));
  assert.throws(
    () => guard.observe([read, write]),
    { code: "AGENT_LOOP_DETECTED" },
  );

  const changed = new RepeatedToolCallBatchGuard();
  assert.doesNotThrow(() => changed.observe([read]));
  assert.doesNotThrow(
    () => changed.observe([toolCall("read-2", "read", { path: "/other" })]),
  );
});
