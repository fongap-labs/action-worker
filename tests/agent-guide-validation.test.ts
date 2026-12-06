import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("downstream agent-guide validation reads the complete central policy", async () => {
  const source = await readFile("scripts/validate-change-record.ts", "utf8");
  assert.match(source, /new URL\("\.\.\/docs\/AGENT_POLICY\.md", import\.meta\.url\)/);
  assert.doesNotMatch(source, /new URL\("\.\.\/AGENTS\.md", import\.meta\.url\)/);
});
