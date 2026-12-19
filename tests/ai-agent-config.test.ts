import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aiAgentRuntimeEntries,
  parseAiAgentConfig,
} from "../scripts/ai-agent-config.ts";

test("empty AI agent config disables all optional agents", () => {
  const config = parseAiAgentConfig("");
  assert.deepEqual(config, { schema_version: 1, agents: {} });
});

test("AI agent config supports independent capabilities and routed models", () => {
  const config = parseAiAgentConfig(
    JSON.stringify({
      schema_version: 1,
      agents: {
        triage: { enabled: true, model: "Code-Air" },
        review: {
          enabled: false,
          model: "Code-Pro",
          routes: {
            release: { model: "Code-Max" },
            security: { model: "Code-Ultra" },
            deep: { model: "Code-Ultra" },
          },
        },
        writing: { enabled: true, model: "Pro" },
      },
    })
  );

  assert.equal(config.agents.triage?.enabled, true);
  assert.equal(config.agents.review?.enabled, false);
  assert.equal(config.agents.writing?.enabled, true);
});

test("AI agent config remains strict when an enabled agent has no model", () => {
  assert.throws(() =>
    parseAiAgentConfig(
      JSON.stringify({
        schema_version: 1,
        agents: {
          review: { enabled: true },
        },
      })
    )
  );
  assert.throws(() =>
    parseAiAgentConfig(
      JSON.stringify({
        schema_version: 1,
        agents: {
          "Bad Agent": { enabled: false },
        },
      })
    )
  );
});

test("AI agent runtime entries expose enabled defaults and routes only", () => {
  const config = parseAiAgentConfig(
    JSON.stringify({
      schema_version: 1,
      agents: {
        triage: { enabled: true, model: "Code-Air" },
        review: { enabled: false, model: "Code-Pro" },
        writing: {
          enabled: true,
          model: "Pro",
          routes: {
            "market-brief": { model: "SenseNova" },
            "pharma-brief": { model: "Pro" },
          },
        },
      },
    })
  );

  assert.deepEqual(aiAgentRuntimeEntries(config), [
    ["AW_AI_AGENT_TRIAGE_MODEL", "Code-Air"],
    ["AW_AI_AGENT_WRITING_MODEL", "Pro"],
    ["AW_AI_AGENT_WRITING_MARKET_BRIEF_MODEL", "SenseNova"],
    ["AW_AI_AGENT_WRITING_PHARMA_BRIEF_MODEL", "Pro"],
  ]);
});
