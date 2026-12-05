from __future__ import annotations

import subprocess

import pytest
from kit_target import target_root


def test_search_session_history_enforces_workspace_and_rechecks_scope(
) -> None:
    target = target_root()
    helper = target.joinpath(
        "packages/session-query", "tool-session-list", "src", "search-session-history.ts"
    )
    if not helper.is_file():
        pytest.skip("Delta has not introduced the session history search helper")

    script = """
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const { searchSessionHistory } = await import(pathToFileURL(process.argv[1]).href);
const member = { id: 'member', origin: 'interactive' };
const archived = { id: 'archived', origin: 'interactive' };
const child = { id: 'child', origin: 'subagent' };
const outside = { id: 'outside', origin: 'interactive' };
let headers = [member, archived, child];
let archivedIds = new Set(['archived']);
const workspace = { getSessionHeaders: () => headers };
const requests = [];
const ctx = {
  workspaceRegistry: {
    get: (id) => id === 'primary' ? workspace : undefined,
    get archivedSessionIds() { return archivedIds; },
  },
  sessionQuery: {
    async searchSessions(request, exec) {
      requests.push({ request, signal: exec.signal });
      return { items: [
        hit('outside', 'outside result'),
        hit('archived', 'archived result'),
        hit('child', 'subagent result'),
        hit('member', '猫'.repeat(300)),
        hit('member', 'mismatched source', 'outside'),
      ] };
    },
  },
};
function hit(id, snippet, sourceSessionId = id) {
  return {
    header: { id },
    bestMatch: {
      sessionId: sourceSessionId,
      seq: 7,
      type: 'user/message',
      surface: 'current',
      time: 1_700_000_000_000,
      snippet,
    },
  };
}

const controller = new AbortController();
const rows = await searchSessionHistory(ctx, {
  workspace_id: 'primary',
  query: 'database migration',
}, controller.signal);
assert.deepEqual(rows, [{
  session_id: 'member',
  event_seq: 7,
  event_type: 'user/message',
  surface: 'current',
  occurred_at: new Date(1_700_000_000_000).toISOString(),
  snippet: '猫'.repeat(239) + '…',
}]);
assert.deepEqual(requests[0], {
  request: {
    query: 'database migration',
    sessionFilters: [{ kind: 'id', values: ['member'] }],
    limit: 3,
  },
  signal: controller.signal,
});

const archivedRows = await searchSessionHistory(ctx, {
  workspace_id: 'primary',
  query: 'database migration',
  archived: true,
  limit: 2,
}, new AbortController().signal);
assert.deepEqual(archivedRows.map((row) => row.session_id), ['archived']);
assert.deepEqual(requests[1].request.sessionFilters, [
  { kind: 'id', values: ['archived'] },
]);
assert.equal(requests[1].request.limit, 2);

archivedIds = new Set();
ctx.sessionQuery.searchSessions = async () => {
  archivedIds = new Set(['member']);
  return { items: [hit('member', 'now archived')] };
};
assert.deepEqual(await searchSessionHistory(ctx, {
  workspace_id: 'primary',
  query: 'database migration',
}, new AbortController().signal), []);

ctx.sessionQuery.searchSessions = async () => {
  headers = [];
  return { items: [hit('member', 'removed from workspace')] };
};
assert.deepEqual(await searchSessionHistory(ctx, {
  workspace_id: 'primary',
  query: 'database migration',
}, new AbortController().signal), []);

for (const input of [
  { query: 'text' },
  { workspace_id: 'absent', query: 'text' },
  { workspace_id: 'primary', query: '   ' },
  { workspace_id: 'primary', query: 'text', limit: 6 },
]) {
  await assert.rejects(
    searchSessionHistory(ctx, input, new AbortController().signal),
    (error) => error.name === 'ToolArgsError',
  );
}
"""
    run = subprocess.run(
        [
            "node",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            script,
            str(helper),
        ],
        cwd=target,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta session history contract failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
