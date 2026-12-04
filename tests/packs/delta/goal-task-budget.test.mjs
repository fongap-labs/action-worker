import assert from "node:assert/strict";
import test from "node:test";

import { decodeGoalChange, foldGoal } from "#target/packages/goal/goal/src/fold.ts";

function goalChange(version, goal) {
  return {
    kind: "goal/change",
    version,
    operation: "create",
    goal: {
      id: goal.id,
      revision: 1,
      objective: "complete the task",
      phase: "active",
      maxGoalRounds: 8,
      ...goal,
    },
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function event(type, seq, time, data) {
  return { type, seq, time, data };
}

test("decodes legacy goal changes and version-two task caps", () => {
  const legacy = decodeGoalChange(goalChange(1, { id: "goal-legacy" }));
  assert.equal(legacy.version, 1);
  assert.equal(legacy.goal.maxGoalRounds, 8);
  assert.equal(legacy.goal.maxGoalOutputTokens, undefined);

  const current = decodeGoalChange(goalChange(2, {
    id: "goal-current",
    maxGoalOutputTokens: 900,
    maxGoalToolCalls: 24,
    maxGoalExecutionMs: 60_000,
  }));
  assert.equal(current.version, 2);
  assert.equal(current.goal.maxGoalOutputTokens, 900);
  assert.equal(current.goal.maxGoalToolCalls, 24);
  assert.equal(current.goal.maxGoalExecutionMs, 60_000);
});

test("replays cumulative usage only for admitted goal rounds", () => {
  const events = [
    event("goal/change", 0, 1, goalChange(2, {
      id: "goal-task",
      maxGoalOutputTokens: 100,
      maxGoalToolCalls: 5,
      maxGoalExecutionMs: 1_000,
    })),
    event("turn/start", 1, 100, { turn: 1 }),
    event("user/message", 2, 101, { source: { kind: "human" } }),
    event("assistant/message", 3, 105, {
      turn: 1,
      step: 1,
      message: { content: [{ type: "text", text: "unrelated" }] },
      usage: { inputTokens: 20, outputTokens: 90 },
      stream: [],
    }),
    event("turn/end", 4, 110, { turn: 1, reason: { kind: "completed" } }),
    event("turn/start", 5, 200, { turn: 2 }),
    event("user/message", 6, 201, {
      source: { kind: "goal", goalId: "goal-task", revision: 1, round: 1 },
    }),
    event("assistant/message", 7, 210, {
      turn: 2,
      step: 1,
      message: {
        content: [
          { type: "tool-call", id: "call-1", name: "read_file", arguments: "{}" },
          { type: "tool-call", id: "call-2", name: "list_files", arguments: "{}" },
        ],
      },
      usage: { inputTokens: 80, outputTokens: 7 },
      stream: [],
    }),
    event("turn/end", 8, 220, { turn: 2, reason: { kind: "completed" } }),
  ];

  assert.deepEqual(foldGoal(events), {
    goal: {
      id: "goal-task",
      revision: 1,
      objective: "complete the task",
      phase: "active",
      maxGoalRounds: 8,
      maxGoalOutputTokens: 100,
      maxGoalToolCalls: 5,
      maxGoalExecutionMs: 1_000,
    },
    roundsStarted: 1,
    createdAt: 1,
    updatedAt: 1,
    outputTokensUsed: 7,
    outputUsageAvailable: true,
    toolCallsUsed: 2,
    executionMsUsed: 20,
    executionUsageAvailable: true,
  });
});

test("fails closed when exact output usage or an open turn duration is unavailable", () => {
  const change = goalChange(2, {
    id: "goal-incomplete",
    maxGoalOutputTokens: 100,
    maxGoalExecutionMs: 1_000,
  });
  const missingUsage = foldGoal([
    event("goal/change", 0, 1, change),
    event("turn/start", 1, 10, { turn: 1 }),
    event("user/message", 2, 11, {
      source: { kind: "goal", goalId: "goal-incomplete", revision: 1, round: 1 },
    }),
    event("assistant/message", 3, 15, {
      turn: 1,
      step: 1,
      message: { content: [{ type: "text", text: "unmetered" }] },
      stream: [],
    }),
    event("turn/end", 4, 20, { turn: 1, reason: { kind: "completed" } }),
  ]);
  assert.equal(missingUsage.outputUsageAvailable, false);
  assert.equal(missingUsage.executionUsageAvailable, true);

  const interrupted = foldGoal([
    event("goal/change", 0, 1, change),
    event("turn/start", 1, 10, { turn: 1 }),
    event("user/message", 2, 11, {
      source: { kind: "goal", goalId: "goal-incomplete", revision: 1, round: 1 },
    }),
    event("turn/start", 3, 30, { turn: 2 }),
  ]);
  assert.equal(interrupted.executionUsageAvailable, false);
});
