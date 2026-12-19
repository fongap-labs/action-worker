import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildStateDocument,
  loadConfig,
  serializeStateDocument,
  statePath,
  targetEntries,
} from '../../governance/readme-badges/generate.mjs';
import { applyPlan, GitHubApiError, planState } from '../../governance/readme-badges/refresh-state.mjs';

const config = loadConfig();

/** @returns {string[]} */
function ciPaths() {
  return targetEntries(config.registry).flatMap((target) =>
    target.badges
      .filter((badge) => badge.type === 'ci')
      .map((badge) => statePath(config.registry, target.repo, target.ref, badge.workflow ?? '')),
  );
}

/**
 * @param {string} semantic
 * @returns {Map<string, {sha: string, text: string}>}
 */
function currentDocuments(semantic) {
  return new Map(
    ciPaths().map((file) => [file, { sha: 'old', text: serializeStateDocument(buildStateDocument(semantic, config)) }]),
  );
}

/**
 * @param {string} semantic
 * @returns {Map<string, import('../../governance/readme-badges/generate.mjs').Semantic|null>}
 */
function semanticsFor(semantic) {
  return new Map(
    ciPaths().map((file) => [
      file,
      /** @type {import('../../governance/readme-badges/generate.mjs').Semantic} */ (semantic),
    ]),
  );
}

test('first run seeds unknown documents for every dynamic badge', () => {
  const plan = planState({ config, current: new Map(), semantics: new Map() });
  assert.deepEqual(plan.writes.map((write) => write.path).sort(), ciPaths().sort());
  assert.deepEqual(plan.deletes, []);
  for (const write of plan.writes) {
    assert.equal(JSON.parse(write.text).color, config.palette.dynamic.unknown);
  }
});

test('matching real state produces no writes', () => {
  assert.deepEqual(planState({ config, current: currentDocuments('success'), semantics: semanticsFor('success') }), {
    writes: [],
    deletes: [],
  });
});

test('changed real state rewrites only the affected document', () => {
  const paths = ciPaths();
  const first = paths[0];
  assert.ok(first);
  const semantics = semanticsFor('success');
  semantics.set(first, 'failure');
  const plan = planState({ config, current: currentDocuments('success'), semantics });
  assert.deepEqual(plan.writes.map((write) => write.path), [first]);
  const [write] = plan.writes;
  assert.ok(write);
  assert.equal(JSON.parse(write.text).color, config.palette.dynamic.failure);
});

test('unreadable status keeps the previous valid document', () => {
  const paths = ciPaths();
  const first = paths[0];
  assert.ok(first);
  const semantics = semanticsFor('success');
  semantics.set(first, null);
  assert.deepEqual(planState({ config, current: currentDocuments('success'), semantics }).writes, []);
});

test('unreadable status without history falls back to unknown', () => {
  const paths = ciPaths();
  const first = paths[0];
  assert.ok(first);
  const plan = planState({ config, current: new Map(), semantics: new Map([[first, null]]) });
  const write = plan.writes.find((item) => item.path === first);
  assert.ok(write);
  assert.equal(JSON.parse(write.text).color, config.palette.dynamic.unknown);
});

test('stale documents outside the registry are pruned', () => {
  const stale = `${config.registry.state.base_path}/retired/repo/main/ci.yml.json`;
  const current = currentDocuments('success');
  current.set(stale, { sha: 'stale', text: '{}\n' });
  assert.deepEqual(planState({ config, current, semantics: semanticsFor('success') }).deletes, [stale]);
});

/**
 * @param {{failures?: number}} [options]
 * @returns {{api: any, state: {head: string, calls: any[][]}}}
 */
function fakeApi({ failures = 0 } = {}) {
  const state = { head: 'a'.repeat(40), calls: /** @type {any[][]} */ ([]) };
  const api = {
    /** @param {string} endpoint */
    get: async (endpoint) => {
      state.calls.push(['GET', endpoint]);
      if (endpoint.includes('/git/ref/heads/')) return { object: { sha: state.head } };
      if (endpoint.includes('/git/commits/')) return { tree: { sha: 'base-tree' } };
      throw new Error(`unexpected GET ${endpoint}`);
    },
    /**
     * @param {string} endpoint
     * @param {unknown} body
     */
    post: async (endpoint, body) => {
      state.calls.push(['POST', endpoint, body]);
      if (endpoint.endsWith('/git/blobs')) return { sha: `blob-${state.calls.length}` };
      if (endpoint.endsWith('/git/trees')) return { sha: 'new-tree' };
      if (endpoint.endsWith('/git/commits')) return { sha: 'b'.repeat(40) };
      throw new Error(`unexpected POST ${endpoint}`);
    },
    /**
     * @param {string} method
     * @param {string} endpoint
     * @param {unknown} body
     */
    request: async (method, endpoint, body) => {
      state.calls.push([method, endpoint, body]);
      if (failures > 0) {
        failures -= 1;
        state.head = 'c'.repeat(40);
        throw new GitHubApiError(422, 'ref moved');
      }
      return null;
    },
  };
  return { api, state };
}

test('applyPlan writes one tree containing writes and deletes', async () => {
  const { api, state } = fakeApi();
  const plan = {
    writes: [{ path: 'badges/v1/delta/main/notify-action-worker.yml.json', text: '{}\n' }],
    deletes: ['badges/v1/old/main/ci.yml.json'],
  };
  assert.equal(await applyPlan(api, config.registry.state, plan), 'b'.repeat(40));
  const tree = state.calls.find((call) => call[0] === 'POST' && call[1].endsWith('/git/trees'))?.[2];
  assert.equal(tree.base_tree, 'base-tree');
  assert.deepEqual(
    tree.tree.map((/** @type {any} */ entry) => [entry.path, entry.sha === null ? 'delete' : 'write']),
    [
      ['badges/v1/delta/main/notify-action-worker.yml.json', 'write'],
      ['badges/v1/old/main/ci.yml.json', 'delete'],
    ],
  );
  const ref = state.calls.find((call) => call[0] === 'PATCH');
  assert.deepEqual(ref?.[2], { sha: 'b'.repeat(40), force: false });
});

test('applyPlan retries after a concurrent ref move', async () => {
  const { api, state } = fakeApi({ failures: 1 });
  const plan = { writes: [{ path: 'badges/v1/x.json', text: '{}\n' }], deletes: [] };
  assert.equal(await applyPlan(api, config.registry.state, plan), 'b'.repeat(40));
  assert.equal(state.calls.filter((call) => call[0] === 'PATCH').length, 2);
});

test('applyPlan does nothing for an empty plan', async () => {
  const { api, state } = fakeApi();
  assert.equal(await applyPlan(api, config.registry.state, { writes: [], deletes: [] }), null);
  assert.deepEqual(state.calls, []);
});
