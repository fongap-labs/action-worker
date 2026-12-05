from __future__ import annotations

import subprocess

import pytest
from kit_target import target_root


def test_workspace_memory_search_tokenizes_cjk_and_ranks_partial_matches() -> None:
    target = target_root()
    helper = target.joinpath("packages/delta/memory/src/workspace-memory-tools.ts")
    if not helper.is_file():
        pytest.skip("Delta has not introduced the workspace memory tools")

    script = """
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const { registerMemoryTools } = await import(pathToFileURL(process.argv[1]).href);
const records = new Map([
  ['memory-exact', {
    workspaceId: 'workspace',
    kind: 'fact',
    text: 'Windows中文偏好',
    createdAt: 1_700_000_000_001,
    updatedAt: 1_700_000_000_001,
    sourceSessionId: 'caller',
  }],
  ['memory-reordered', {
    workspaceId: 'workspace',
    kind: 'fact',
    text: '我偏好简体中文 Windows',
    createdAt: 1_700_000_000_002,
    updatedAt: 1_700_000_000_002,
    sourceSessionId: 'caller',
  }],
  ['memory-partial', {
    workspaceId: 'workspace',
    kind: 'fact',
    text: 'Windows 更新稳定',
    createdAt: 1_700_000_000_003,
    updatedAt: 1_700_000_000_003,
    sourceSessionId: 'caller',
  }],
]);
const workspace = {
  id: 'workspace',
  title: 'Engineering',
  sessionIds: ['caller'],
};
const tools = new Map();
const ctx = {
  tools: {
    register(tool) {
      tools.set(tool.name, tool);
    },
  },
  workspaceRegistry: {
    get(id) {
      return id === workspace.id ? workspace : undefined;
    },
  },
  approval: {
    async request() {
      return 'allowed-once';
    },
  },
};
registerMemoryTools(ctx, {
  get: (id) => records.get(id),
  entries: () => [...records.entries()][Symbol.iterator](),
  async put(id, value) { records.set(id, value); },
  async delete(id) { return records.delete(id); },
}, () => 'unused', () => 1_700_000_000_004);
const search = tools.get('memory_search');
const makeExec = () => ({
  agent: { session: { id: 'caller' } },
  callId: 'memory-search',
  signal: new AbortController().signal,
});

const matching = await search.execute({
  workspace_id: 'workspace',
  query: 'Windows中文偏好',
}, makeExec());
assert.equal(matching.status, 'success');
assert.deepEqual(matching.memories.map((memory) => memory.memory_id), [
  'memory-exact',
  'memory-reordered',
  'memory-partial',
]);

const punctuation = await search.execute({
  workspace_id: 'workspace',
  query: 'Windows,更新',
}, makeExec());
assert.equal(punctuation.status, 'success');
assert.deepEqual(punctuation.memories.map((memory) => memory.memory_id), [
  'memory-partial',
  'memory-reordered',
  'memory-exact',
]);
"""

    run = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", script, str(helper)],
        cwd=target,
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )
    assert run.returncode == 0, (
        "Delta workspace memory search regression failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
