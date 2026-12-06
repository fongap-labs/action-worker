import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { commonAgentRules } from "../scripts/generate-agent-guide.ts";

test("downstream agent-guide validation reads the complete central policy", async () => {
  const validator = await readFile("scripts/validate-change-record.ts", "utf8");
  const policy = await readFile("docs/AGENT_POLICY.md", "utf8");
  assert.match(validator, /new URL\("\.\.\/docs\/AGENT_POLICY\.md", import\.meta\.url\)/);
  assert.doesNotMatch(validator, /new URL\("\.\.\/AGENTS\.md", import\.meta\.url\)/);
  assert.ok(commonAgentRules(policy).length > 0);
});
