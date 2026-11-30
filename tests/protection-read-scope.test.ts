import assert from "node:assert/strict";
import { test } from "node:test";
import { statusAwareReader } from "../scripts/github-api.ts";
import { withProtectionReads } from "../scripts/protection-read-scope.ts";

test("protection reads use the isolated identity; normal reads preserve App tokens", async () => {
  const original = globalThis.fetch;
  const tokens: string[] = [];
  let disclose = true;
  globalThis.fetch = async (_url, init) => {
    tokens.push(new Headers(init?.headers).get("authorization") ?? "");
    return Response.json(disclose ? { bypass_actors: [] } : {});
  };
  try {
    const repo = "fongap-labs/example";
    const reader = withProtectionReads(
      statusAwareReader("https://api.github.test", "control", "status"),
      "protection",
      [repo]
    );
    const detail = `repos/${repo}/rulesets/12?includes_parents=false`;
    await reader.get(detail);
    await reader.get(`repos/${repo}/commits/main/status`);
    await reader.get(`repos/${repo}/branches/main`);
    assert.deepEqual(tokens, ["Bearer protection", "Bearer status", "Bearer control"]);
    await assert.rejects(
      reader.get("repos/outside/repo/rulesets/12?includes_parents=false"),
      /outside the approved/
    );
    await assert.rejects(reader.get(`repos/${repo}/rulesets/12`), /query is not authorized/);
    disclose = false;
    await assert.rejects(reader.get(detail), /did not disclose bypass_actors/);
    const missing = withProtectionReads(
      statusAwareReader("https://api.github.test", "control", "status"),
      "",
      [repo]
    );
    await assert.rejects(missing.get(detail), /Missing admin-ops/);
  } finally {
    globalThis.fetch = original;
  }
});

test("private transfer reads only the undisclosed deletion setting using scoped admin credentials", async () => {
  const original = globalThis.fetch;
  const repo = "fongap-labs/example";
  const path = `repos/${repo}`;
  const tokens: string[] = [];
  let settings: Record<string, unknown> = {
    full_name: repo,
    private: true,
    delete_branch_on_merge: false,
  };
  let ordinary: Record<string, unknown> = { full_name: repo, private: true };
  globalThis.fetch = async (_url, init) => {
    const token = new Headers(init?.headers).get("authorization") ?? "";
    tokens.push(token);
    return Response.json(token === "Bearer protection" ? settings : ordinary);
  };
  try {
    const reader = withProtectionReads(
      statusAwareReader("https://api.github.test", "control", "status"),
      "protection",
      [repo],
      true
    );
    assert.deepEqual(await reader.get(path), { ...ordinary, delete_branch_on_merge: false });
    assert.deepEqual(tokens, ["Bearer control", "Bearer protection"]);
    settings = { ...settings, delete_branch_on_merge: true };
    assert.deepEqual(await reader.get(path), { ...ordinary, delete_branch_on_merge: true });
    settings = { full_name: repo, private: true };
    await assert.rejects(reader.get(path), /did not disclose/);
    ordinary = { ...ordinary, delete_branch_on_merge: true };
    tokens.length = 0;
    assert.deepEqual(await reader.get(path), ordinary);
    assert.deepEqual(tokens, ["Bearer control"]);
    ordinary = { full_name: "outside/repo", private: true };
    tokens.length = 0;
    assert.deepEqual(await reader.get("repos/outside/repo"), ordinary);
    assert.deepEqual(tokens, ["Bearer control"]);
    ordinary = { full_name: repo, private: true };
    const normal = withProtectionReads(
      statusAwareReader("https://api.github.test", "control", "status"),
      "protection",
      [repo]
    );
    tokens.length = 0;
    assert.deepEqual(await normal.get(path), ordinary);
    assert.deepEqual(tokens, ["Bearer control"]);
  } finally {
    globalThis.fetch = original;
  }
});
