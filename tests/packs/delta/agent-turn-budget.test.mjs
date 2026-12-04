import assert from "node:assert/strict";
import test from "node:test";

import {
  AgentTurnBudget,
  AgentTurnBudgetExceededError,
  MAX_TURN_DURATION_MS,
} from "#target/packages/core/agent-loop/src/turn-budget.ts";

test("stops before exceeding the per-turn step limit", () => {
  const budget = new AgentTurnBudget({ maxStepsPerTurn: 2 });

  assert.equal(budget.shouldStopBeforeNextStep(1), false);
  assert.equal(budget.shouldStopBeforeNextStep(2), true);
});

test("caps each model request by the remaining per-turn output allowance", () => {
  const budget = new AgentTurnBudget({ maxOutputTokensPerTurn: 12 });

  assert.equal(budget.limitRequestOutputTokens(20), 12);
  budget.recordOutputTokens(7);
  assert.equal(budget.remainingOutputTokens, 5);
  assert.equal(budget.limitRequestOutputTokens(8), 5);
  budget.recordOutputTokens(5);
  assert.equal(budget.outputBudgetStopReason, "limit");
  assert.equal(
    budget.outputTokenBudgetError().code,
    "AGENT_TURN_OUTPUT_TOKEN_BUDGET_EXCEEDED",
  );
});

test("fails closed when provider output usage is missing", () => {
  const budget = new AgentTurnBudget({ maxOutputTokensPerTurn: 12 });

  budget.recordOutputTokens(undefined);
  assert.equal(budget.remainingOutputTokens, 0);
  assert.equal(budget.outputBudgetStopReason, "usage-unavailable");
  assert.equal(
    budget.outputTokenBudgetError().code,
    "AGENT_TURN_OUTPUT_TOKEN_USAGE_UNAVAILABLE",
  );
});

test("denies a tool batch atomically when it would exceed the limit", () => {
  const budget = new AgentTurnBudget({ maxToolCallsPerTurn: 2 });

  budget.reserveToolCalls(2);
  assert.throws(
    () => budget.reserveToolCalls(1),
    (error) =>
      error instanceof AgentTurnBudgetExceededError &&
      error.code === "AGENT_TOOL_CALL_BUDGET_EXCEEDED" &&
      error.message.includes("limit 2, used 2, requested 1"),
  );
});

test("caps duration to the platform timer range", () => {
  assert.equal(MAX_TURN_DURATION_MS, 2_147_483_647);
});
