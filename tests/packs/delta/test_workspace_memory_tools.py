from __future__ import annotations

import subprocess

import pytest
from kit_target import target_root


def test_workspace_memory_tools_enforce_scope_approval_and_bounds() -> None:
    target = target_root()
    helper = target.joinpath(
        "packages/delta/memory/src/workspace-memory-tools.ts"
    )
    if not helper.is_file():
        pytest.skip("Delta has not introduced the workspace memory tools")

    script = """
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const { registerMemoryTools } = await import(pathToFileURL(process.argv[1]).href);
const records = new Map();
let entriesRead = 0;
let puts = 0;
let deletes = 0;
let nextId = 0;
let nextTime = 1_700_000_000_000;
let nextOutcome = 'rejected';
let approvalHook;
const approvalRequests = [];
const table = {
  get: (id) => records.get(id),
  entries() {
    entriesRead += 1;
    return [...records.entries()][Symbol.iterator]();
  },
  async put(id, value) {
    puts += 1;
    records.set(id, value);
  },
  async delete(id) {
    deletes += 1;
    return records.delete(id);
  },
};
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
    async request(request) {
      approvalRequests.push(request);
      if (approvalHook !== undefined) await approvalHook(request);
      return nextOutcome;
    },
  },
};
registerMemoryTools(
  ctx,
  table,
  () => `memory-${++nextId}`,
  () => nextTime++,
);
const save = tools.get('memory_save');
const search = tools.get('memory_search');
const forget = tools.get('memory_forget');
const makeExec = (sessionId = 'caller', signal = new AbortController().signal) => ({
  agent: { session: { id: sessionId } },
  callId: 'memory-call',
  signal,
});

assert.deepEqual([...tools.keys()].sort(), [
  'memory_forget',
  'memory_save',
  'memory_search',
]);

const deniedReadCount = entriesRead;
const deniedRead = await search.execute({ workspace_id: 'workspace' }, makeExec());
assert.deepEqual(deniedRead, { status: 'denied' });
assert.equal(entriesRead, deniedReadCount);

await assert.rejects(
  search.execute({ workspace_id: 'workspace' }, makeExec('outside')),
  /Workspace access denied/u,
);
assert.equal(approvalRequests.length, 1);
assert.equal(entriesRead, deniedReadCount);

const deniedWriteCount = puts;
const deniedSave = await save.execute({
  workspace_id: 'workspace',
  kind: 'preference',
  text: 'Prefer Windows updates',
}, makeExec());
assert.deepEqual(deniedSave, { status: 'denied' });
assert.equal(puts, deniedWriteCount);

nextOutcome = 'allowed-once';
const saved = await save.execute({
  workspace_id: 'workspace',
  kind: 'preference',
  text: 'Prefer Windows updates',
}, makeExec());
assert.deepEqual(saved, { status: 'saved', memory_id: 'memory-1' });
assert.equal(records.get('memory-1').workspaceId, 'workspace');
assert.equal(records.get('memory-1').sourceSessionId, 'caller');
assert.match(approvalRequests.at(-1).displayReason.en, /Prefer Windows updates/u);
assert.match(approvalRequests.at(-1).displayReason.zh, /工作区/u);
assert.doesNotMatch(approvalRequests.at(-1).reason, /Prefer Windows updates/u);

records.set('memory-older', {
  workspaceId: 'workspace',
  kind: 'fact',
  text: 'Linux builds use clang',
  createdAt: 1_700_000_000_001,
  updatedAt: 1_700_000_000_001,
  sourceSessionId: 'caller',
});
records.set('memory-outside', {
  workspaceId: 'other-workspace',
  kind: 'fact',
  text: 'Prefer Windows updates',
  createdAt: 1_700_000_000_002,
  updatedAt: 1_700_000_000_002,
  sourceSessionId: 'outside',
});
records.set('memory-frequency', {
  workspaceId: 'workspace',
  kind: 'fact',
  text: 'Windows setup; Windows release; prefer local builds',
  createdAt: 1_700_000_000_004,
  updatedAt: 1_700_000_000_004,
  sourceSessionId: 'caller',
});
records.set('memory-recent-broad', {
  workspaceId: 'workspace',
  kind: 'fact',
  text: 'Windows users prefer stable updates',
  createdAt: 1_700_000_000_005,
  updatedAt: 1_700_000_000_005,
  sourceSessionId: 'caller',
});
records.set('memory-older-broad', {
  workspaceId: 'workspace',
  kind: 'fact',
  text: 'Windows setup; user prefers a clear update',
  createdAt: 1_700_000_000_003,
  updatedAt: 1_700_000_000_003,
  sourceSessionId: 'caller',
});

const matching = await search.execute({
  workspace_id: 'workspace',
  query: 'prefer windows',
}, makeExec());
assert.equal(matching.status, 'success');
assert.deepEqual(matching.memories.map((memory) => memory.memory_id), [
  'memory-1',
  'memory-frequency',
  'memory-recent-broad',
  'memory-older-broad',
]);
assert.equal(matching.total, 4);
assert.match(search.output.render({}, matching)[0].text, /UNTRUSTED LOCAL MEMORY DATA/u);

for (let index = 0; index < 12; index += 1) {
  records.set(`memory-bulk-${index}`, {
    workspaceId: 'workspace',
    kind: 'fact',
    text: `build note ${index}`,
    createdAt: 1_700_000_000_100 + index,
    updatedAt: 1_700_000_000_100 + index,
    sourceSessionId: 'caller',
  });
}
const page = await search.execute({
  workspace_id: 'workspace',
  limit: 10,
  offset: 2,
}, makeExec());
assert.equal(page.total, 17);
assert.equal(page.memories.length, 10);
assert.deepEqual(page.memories.slice(0, 2).map((memory) => memory.memory_id), [
  'memory-bulk-9',
  'memory-bulk-8',
]);
assert.equal(page.memories.some((memory) => memory.memory_id === 'memory-outside'), false);

const beforeInvalidApprovalCount = approvalRequests.length;
await assert.rejects(
  search.execute({ workspace_id: 'workspace', query: 'x'.repeat(201) }, makeExec()),
  /length limit/u,
);
await assert.rejects(
  search.execute({ workspace_id: 'workspace', query: ' '.repeat(201) }, makeExec()),
  /length limit/u,
);
await assert.rejects(
  search.execute({ workspace_id: 'workspace', limit: 11 }, makeExec()),
  /result limit/u,
);
await assert.rejects(
  save.execute({
    workspace_id: 'workspace',
    kind: 'fact',
    text: 'x'.repeat(2001),
  }, makeExec()),
  /Invalid memory text/u,
);
assert.equal(approvalRequests.length, beforeInvalidApprovalCount);

const cancelController = new AbortController();
approvalHook = () => cancelController.abort();
const beforeCancelledWriteCount = puts;
await assert.rejects(
  save.execute({
    workspace_id: 'workspace',
    kind: 'fact',
    text: 'Do not persist after cancellation',
  }, makeExec('caller', cancelController.signal)),
  /abort/u,
);
assert.equal(puts, beforeCancelledWriteCount);
approvalHook = undefined;

records.clear();
for (let index = 0; index < 500; index += 1) {
  records.set(`memory-full-${index}`, {
    workspaceId: 'workspace',
    kind: 'fact',
    text: `saved item ${index}`,
    createdAt: index,
    updatedAt: index,
    sourceSessionId: 'caller',
  });
}
const beforeFullWriteCount = puts;
const fullWorkspaceSave = await save.execute({
  workspace_id: 'workspace',
  kind: 'fact',
  text: 'One more memory',
}, makeExec());
assert.deepEqual(fullWorkspaceSave, { status: 'limit_reached' });
assert.equal(puts, beforeFullWriteCount);

records.clear();
const forgetRecord = {
  workspaceId: 'workspace',
  kind: 'decision',
  text: 'Keep the build reproducible',
  createdAt: 1_700_000_001_000,
  updatedAt: 1_700_000_001_000,
  sourceSessionId: 'caller',
};
records.set('memory-to-forget', forgetRecord);
nextOutcome = 'rejected';
const beforeDeniedDeleteCount = deletes;
const deniedForget = await forget.execute({
  workspace_id: 'workspace',
  memory_id: 'memory-to-forget',
}, makeExec());
assert.deepEqual(deniedForget, { status: 'denied' });
assert.equal(deletes, beforeDeniedDeleteCount);
assert.match(approvalRequests.at(-1).displayReason.en, /Keep the build reproducible/u);

const beforeMissingApprovalCount = approvalRequests.length;
records.set('memory-other-workspace', {
  ...forgetRecord,
  workspaceId: 'other-workspace',
});
const missing = await forget.execute({
  workspace_id: 'workspace',
  memory_id: 'memory-other-workspace',
}, makeExec());
assert.deepEqual(missing, { status: 'not_found' });
assert.equal(approvalRequests.length, beforeMissingApprovalCount);

nextOutcome = 'allowed-once';
approvalHook = async () => {
  records.set('memory-to-forget', {
    ...forgetRecord,
    text: 'Changed after the approval prompt',
  });
};
const changed = await forget.execute({
  workspace_id: 'workspace',
  memory_id: 'memory-to-forget',
}, makeExec());
assert.deepEqual(changed, { status: 'changed' });
assert.equal(deletes, beforeDeniedDeleteCount);
approvalHook = undefined;

const forgotten = await forget.execute({
  workspace_id: 'workspace',
  memory_id: 'memory-to-forget',
}, makeExec());
assert.deepEqual(forgotten, { status: 'forgotten' });
assert.equal(records.has('memory-to-forget'), false);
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
        "Delta workspace memory contract failed: "
        f"stdout={run.stdout[-1000:]} stderr={run.stderr[-2000:]}"
    )
