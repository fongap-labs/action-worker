import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { commonAgentRules } from "../scripts/generate-agent-guide.ts";

test("downstream agent-guide validation reads the complete central policy", async () => {
  const validator = await readFile("rust-engine/src/change-record-gate.rs", "utf8");
  const policy = await readFile("docs/AGENT_POLICY.md", "utf8");
  assert.match(validator, /docs\/AGENT_POLICY\.md/);
  assert.doesNotMatch(validator, /docs\/AGENTS\.md/);
  assert.ok(commonAgentRules(policy).length > 0);
});
