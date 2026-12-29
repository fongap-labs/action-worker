import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildStateDocument,
  loadConfig,
  serializeStateDocument,
  statePath,
  targetEntries,
} from '../../governance/readme-badges/generate.mjs';
import { applyPlan, GitHubApi, GitHubApiError, isRefConflict, planState, refresh, readCurrentState, fetchSemantic } from '../../governance/readme-badges/refresh-state.mjs';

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
  assert.deepEqual(planState({ config, current: currentDocuments('success'), semantics }), { writes: [], deletes: [] });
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

// In-memory GitHub service: immutable commits/trees, real parent checks,
// unrelated file updates, and deliberately moved refs. The production
// GitHubApi transport is used so inner HTTP retries cannot be hidden.
const noWait = async () => {};
const noLog = () => {};
const options = { wait: noWait, log: noLog };
const treePath = '/git/trees';
const statePathPrefix = '/git/ref/heads/';
const patchPathPrefix = '/git/refs/heads/';
const stateSettings = config.registry.state;

/**
 * @param {{current?: Map<string, {sha: string, text: string}>, beforePatch?: (model: any, attempt: number) => void, patchStatus?: {status: number, message: string}, truncated?: boolean, missingBlob?: boolean}} [settings]
 */
function gitHubFixture({ current = currentDocuments('success'), beforePatch, patchStatus, truncated = false, missingBlob = false } = {}) {
  const blobs = /** @type {Map<string, string>} */ (new Map());
  const trees = /** @type {Map<string, Map<string, string>>} */ (new Map());
  const commits = /** @type {Map<string, {tree: string, parent: string|null}>} */ (new Map());
  const calls = /** @type {any[][]} */ ([]);
  const patches = /** @type {string[]} */ ([]);
  let seq = 0;
  const id = () => (++seq).toString(16).padStart(40, '0');
  /** @param {string} text */
  function addBlob(text) {
    const sha = id();
    blobs.set(sha, text);
    return sha;
  }
  /** @param {Map<string, string>} entries */
  function saveTree(entries) {
    const sha = id();
    trees.set(sha, new Map(entries));
    return sha;
  }
  /** @param {string} tree @param {string|null} parent */
  function saveCommit(tree, parent) {
    const sha = id();
    commits.set(sha, { tree, parent });
    return sha;
  }
  const initial = new Map([...current].map(([path, value]) => [path, addBlob(value.text)]));
  initial.set('ledger/core.json', addBlob('initial ledger'));
  const model = {
    head: saveCommit(saveTree(initial), null),
    calls,
    patches,
    commits,
    trees,
    /** @param {Record<string, string|null>} changes */
    compete(changes) {
      const parent = this.head;
      const next = new Map(trees.get(commits.get(parent)?.tree ?? ''));
      for (const [path, text] of Object.entries(changes)) {
        if (text === null) next.delete(path);
        else next.set(path, addBlob(text));
      }
      this.head = saveCommit(saveTree(next), parent);
    },
    /** @param {string} path */
    contents(path) {
      const sha = trees.get(commits.get(this.head)?.tree ?? '')?.get(path);
      return sha === undefined ? undefined : blobs.get(sha);
    },
  };
  const body = (/** @type {unknown} */ val, status = 200) => new Response(JSON.stringify(val), { status });
  const api = new GitHubApi('fixture-token', {
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = init?.method ?? 'GET';
      const data = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push([method, path, data]);
      if (method === 'GET' && path.endsWith('/git/matching-refs/tags/aw-state-maintenance-')) return body([]);
      if (method === 'GET' && path.includes(statePathPrefix)) {
        assert.ok(path.endsWith(statePathPrefix + stateSettings.branch));
        return body({ object: { sha: model.head } });
      }
      const tail = path.split('/').at(-1) ?? '';
      if (method === 'GET' && path.includes('/git/commits/')) {
        return body({ tree: { sha: commits.get(tail)?.tree } });
      }
      if (method === 'GET' && path.includes(treePath + '/')) {
        return body({
          truncated,
          tree: [...(trees.get(tail) ?? [])].map(([p, sha]) => ({ path: p, type: 'blob', sha })),
        });
      }
      if (method === 'GET' && path.includes('/git/blobs/')) {
        if (missingBlob) return body({}, 404);
        return body({ encoding: 'base64', content: Buffer.from(blobs.get(tail) ?? '').toString('base64') });
      }
      if (method === 'POST' && path.endsWith('/git/blobs')) return body({ sha: addBlob(data.content) });
      if (method === 'POST' && path.endsWith(treePath)) {
        const base = new Map(trees.get(data.base_tree));
        for (const entry of data.tree) {
          if (entry.sha === null) base.delete(entry.path);
          else base.set(entry.path, entry.sha);
        }
        return body({ sha: saveTree(base) });
      }
      if (method === 'POST' && path.endsWith('/git/commits')) {
        assert.equal(data.parents.length, 1);
        return body({ sha: saveCommit(data.tree, data.parents[0]) });
      }
      if (method === 'PATCH' && path.includes(patchPathPrefix)) {
        assert.ok(path.endsWith(patchPathPrefix + stateSettings.branch));
        assert.equal(data.force, false);
        patches.push(data.sha);
        beforePatch?.(model, patches.length);
        if (patchStatus) return body({ message: patchStatus.message }, patchStatus.status);
        if (commits.get(data.sha)?.parent !== model.head) {
          return body({ message: 'Update is not a fast forward' }, 422);
        }
        model.head = data.sha;
        return body({ object: { sha: model.head } });
      }
      throw new Error(`unexpected API call ${method} ${path}`);
    },
  });
  return { api, model };
}

test('applyPlan writes one tree containing writes and deletes and retains unrelated state', async () => {
  const stale = `${stateSettings.base_path}/retired/ci.json`;
  const current = currentDocuments('success');
  current.set(stale, { sha: 'stale', text: '{}\n' });
  const { api, model } = gitHubFixture({ current });
  const first = ciPaths()[0] ?? '';
  const previous = model.head;
  const plan = { writes: [{ path: first, text: '{}\n' }], deletes: [stale] };
  const result = await applyPlan(api, stateSettings, async () => plan, options);
  assert.equal(result.commit, model.head);
  assert.equal(model.commits.get(model.head)?.parent, previous);
  assert.equal(model.contents(first), '{}\n');
  assert.equal(model.contents(stale), undefined);
  assert.equal(model.contents('ledger/core.json'), 'initial ledger');
  assert.equal(model.patches.length, 1);
});

test('applyPlan replans on each true conflict and stops after five distinct CAS attempts', async () => {
  const { api, model } = gitHubFixture({
    beforePatch: (state, attempt) => state.compete({ 'ledger/core.json': String(attempt) }),
  });
  const plan = { writes: [{ path: ciPaths()[0] ?? '', text: '{}\n' }], deletes: [] };
  const seen = /** @type {string[]} */ ([]);
  const delays = /** @type {number[]} */ ([]);
  await assert.rejects(
    applyPlan(api, stateSettings, async (head) => { seen.push(head.sha); return plan; }, {
      ...options, wait: async (ms) => { delays.push(ms); },
    }),
    /Update is not a fast forward/,
  );
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5);
  assert.equal(model.patches.length, 5);
  assert.equal(new Set(model.patches).size, 5);
  assert.equal(delays.length, 4);
  assert.ok(delays.every((ms, index) => ms >= 200 * 2 ** index && ms < 200 * 2 ** index + 100));
  assert.ok(delays.reduce((sum, ms) => sum + ms, 0) < 3400);
  assert.equal(model.contents('ledger/core.json'), '5');
  assert.equal(model.contents(ciPaths()[0] ?? ''), serializeStateDocument(buildStateDocument('success', config)));
});

test('ref conflict classification excludes policy, validation and missing-ref errors', async () => {
  assert.equal(isRefConflict(new GitHubApiError(409, 'Conflict')), true);
  assert.equal(isRefConflict(new GitHubApiError(422, 'Update is not a fast forward')), true);
  assert.equal(isRefConflict(new GitHubApiError(422, 'Validation Failed')), false);
  assert.equal(isRefConflict(new GitHubApiError(422, 'Reference update failed: rule violation')), false);
  assert.equal(isRefConflict(new GitHubApiError(404, 'Not Found')), false);
  assert.equal(isRefConflict(new GitHubApiError(403, 'Forbidden')), false);
  for (const status of [422, 404]) {
    const { api, model } = gitHubFixture({ patchStatus: { status, message: 'Validation failed' } });
    const previous = model.head;
    const plan = { writes: [{ path: ciPaths()[0] ?? '', text: '{}\n' }], deletes: [] };
    await assert.rejects(applyPlan(api, stateSettings, async () => plan, options), /Validation failed/);
    assert.equal(model.patches.length, 1);
    assert.equal(model.head, previous);
  }
});

test('applyPlan does no writes when re-reading the tree yields an empty plan', async () => {
  const { api, model } = gitHubFixture();
  const plan = { writes: [], deletes: [] };
  assert.deepEqual(await applyPlan(api, stateSettings, async () => plan, options), { plan, commit: null });
  assert.ok(model.calls.every((entry) => entry[0] === 'GET'));
});

/** @param {() => 'success'|'failure'|null} observation */
function actionsFixture(observation) {
  const calls = /** @type {string[]} */ ([]);
  const api = new GitHubApi('fixture-actions-token', {
    fetchImpl: async (input) => {
      calls.push(String(input));
      const observed = observation();
      // fetchSemantic handles a failed API read by retaining previous state.
      if (observed === null) return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ workflow_runs: [{ status: 'completed', conclusion: observed }] }));
    },
  });
  return { api, calls };
}

test('refresh recovers a real 422 after a concurrent ledger commit, re-reading the latest tree and CI', async () => {
  const { api, model } = gitHubFixture({
    beforePatch: (state, attempt) => {
      if (attempt === 1) state.compete({ 'ledger/core.json': 'changed by another writer' });
    },
  });
  const { api: actionsApi, calls } = actionsFixture(() => 'failure');
  const result = await refresh({ config, stateApi: api, actionsApi, ...options });
  assert.equal(result.commit, model.head);
  assert.equal(model.contents('ledger/core.json'), 'changed by another writer');
  for (const file of ciPaths()) {
    assert.equal(model.contents(file), serializeStateDocument(buildStateDocument('failure', config)));
  }
  assert.equal(model.patches.length, 2);
  assert.notEqual(model.patches[0], model.patches[1]);
  assert.equal(calls.length, ciPaths().length * 2);
});

test('refresh never overwrites another refresher’s newer badge if the next CI read fails', async () => {
  let observed = /** @type {'success'|'failure'|null} */ ('failure');
  const first = ciPaths()[0] ?? '';
  const newer = serializeStateDocument(buildStateDocument('waiting', config));
  const { api, model } = gitHubFixture({
    beforePatch: (state, attempt) => {
      if (attempt === 1) {
        state.compete({ [first]: newer, 'ledger/core.json': 'changed by another writer' });
        observed = null;
      }
    },
  });
  const { api: actionsApi, calls } = actionsFixture(() => observed);
  const result = await refresh({ config, stateApi: api, actionsApi, ...options });
  assert.equal(result.commit, null);
  assert.deepEqual(result.plan, { writes: [], deletes: [] });
  assert.equal(model.contents(first), newer);
  assert.equal(model.contents('ledger/core.json'), 'changed by another writer');
  assert.equal(model.patches.length, 1);
  assert.equal(calls.length, ciPaths().length * 2);
});

test('refresh observes changed CI conclusions on each attempt instead of replaying a stale plan', async () => {
  let observed = /** @type {'success'|'failure'|null} */ ('failure');
  const { api, model } = gitHubFixture({
    beforePatch: (state, attempt) => {
      if (attempt === 1) {
        state.compete({ 'ledger/core.json': 'changed by another writer' });
        observed = 'success';
      }
    },
  });
  const { api: actionsApi } = actionsFixture(() => observed);
  const result = await refresh({ config, stateApi: api, actionsApi, ...options });
  assert.equal(result.commit, null);
  assert.deepEqual(result.plan, { writes: [], deletes: [] });
  assert.equal(model.contents('ledger/core.json'), 'changed by another writer');
  assert.equal(model.patches.length, 1);
});

test('incomplete state reads fail closed and dry-run never writes on a valid snapshot', async () => {
  for (const fixture of [{ truncated: true }, { missingBlob: true }]) {
    const { api, model } = gitHubFixture(fixture);
    await assert.rejects(readCurrentState(api, stateSettings), /missing|unreadable|truncated/);
    assert.ok(model.calls.every((entry) => entry[0] === 'GET'));
  }
  const { api, model } = gitHubFixture();
  const { api: actionsApi } = actionsFixture(() => 'failure');
  const result = await refresh({ config, stateApi: api, actionsApi, dryRun: true, ...options });
  assert.equal(result.commit, null);
  assert.equal(result.plan.writes.length, ciPaths().length);
  assert.ok(model.calls.every((entry) => entry[0] === 'GET'));
});

test('403/429 and a transient transport failure retain existing bounded HTTP retry behavior', async () => {
  const endpoint = `/repos/${stateSettings.repository}/git/refs/heads/${stateSettings.branch}`;
  const request = { sha: 'a'.repeat(40), force: false };
  for (const transient of [403, 429, 'network']) {
    let count = 0;
    const api = new GitHubApi('fixture-token', {
      retries: 2,
      fetchImpl: async (input, init) => {
        assert.ok(String(input).endsWith(endpoint));
        assert.equal(init?.method, 'PATCH');
        assert.deepEqual(JSON.parse(String(init.body)), request);
        if (++count === 1) {
          if (typeof transient !== 'number') throw new TypeError('fetch failed');
          return new Response(JSON.stringify({ message: 'Rate limited' }), { status: transient });
        }
        return new Response(JSON.stringify({ object: { sha: request.sha } }));
      },
    });
    assert.deepEqual(await api.request('PATCH', endpoint, request), { object: { sha: request.sha } });
    assert.equal(count, 2);
  }
});

test('a missing or malformed Actions response differs from a successful empty run list', async () => {
  for (const observation of [
    { status: 404, body: { message: 'Not found' }, expected: null },
    { status: 200, body: {}, expected: null },
    { status: 200, body: { workflow_runs: [] }, expected: 'unknown' },
  ]) {
    const api = new GitHubApi('fixture-actions-token', {
      fetchImpl: async () => new Response(JSON.stringify(observation.body), { status: observation.status }),
    });
    assert.equal(
      await fetchSemantic(api, config.registry.org, 'action-worker', 'fixture.yml', 'fixture-ref', config.categories.statusSemantics),
      observation.expected,
    );
  }
});

test('a ref update without the expected SHA in its success response is not reported as committed', async () => {
  const { api, model } = gitHubFixture({ patchStatus: { status: 200, message: 'no ref proof' } });
  const original = model.head;
  const plan = { writes: [{ path: ciPaths()[0] ?? '', text: '{}\n' }], deletes: [] };
  await assert.rejects(applyPlan(api, stateSettings, async () => plan, options), /no matching commit proof/);
  assert.equal(model.head, original);
  assert.equal(model.patches.length, 1);
});

/** Narrow completion wake uses only the current live push run, never the event conclusion. */
test('control completion refresh writes only its current badge, not retired or other repository state', async () => {
  const control = targetEntries(config.registry).find((target) => target.repo === stateSettings.repository.split('/')[1] &&
    target.badges.some((badge) => badge.workflow === 'validate-ci.yml'));
  assert.ok(control);
  const file = statePath(config.registry, control.repo, control.ref, 'validate-ci.yml');
  const stale = `${stateSettings.base_path}/retired/ci.json`;
  const current = currentDocuments('waiting');
  current.set(stale, { sha: 'stale', text: '{}\n' });
  for (const observation of [
    { status: 'completed', conclusion: 'success', expected: 'success' },
    { status: 'completed', conclusion: 'failure', expected: 'failure' },
    { status: 'in_progress', conclusion: null, expected: 'waiting' },
  ]) {
    const { api, model } = gitHubFixture({ current });
    const calls = [];
    const actionsApi = new GitHubApi('fixture-actions-token', {
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        calls.push(url);
        assert.equal(url.pathname, `/repos/${stateSettings.repository}/actions/workflows/validate-ci.yml/runs`);
        assert.equal(url.searchParams.get('branch'), control.ref);
        assert.equal(url.searchParams.get('event'), 'push');
        assert.equal(url.searchParams.get('per_page'), '1');
        return new Response(JSON.stringify({ workflow_runs: [{ status: observation.status, conclusion: observation.conclusion }] }));
      },
    });
    const result = await refresh({ config, stateApi: api, actionsApi, controlCiRef: control.ref, ...options });
    assert.equal(calls.length, 1);
    assert.equal(model.contents(file), serializeStateDocument(buildStateDocument(observation.expected, config)));
    for (const other of ciPaths().filter((path) => path !== file)) {
      assert.equal(model.contents(other), current.get(other)?.text);
    }
    assert.equal(model.contents(stale), '{}\n');
    assert.equal(model.contents('ledger/core.json'), 'initial ledger');
    assert.deepEqual(result.plan.deletes, []);
    assert.equal(model.patches.length, observation.expected === 'waiting' ? 0 : 1);
    const same = await refresh({ config, stateApi: api, actionsApi, controlCiRef: control.ref, ...options });
    assert.equal(same.commit, null);
    assert.equal(model.patches.length, observation.expected === 'waiting' ? 0 : 1);
  }
});

test('older completion cannot overwrite newer running observation after state ref changes', async () => {
  const control = targetEntries(config.registry).find((target) => target.repo === stateSettings.repository.split('/')[1] &&
    target.badges.some((badge) => badge.workflow === 'validate-ci.yml'));
  assert.ok(control);
  const file = statePath(config.registry, control.repo, control.ref, 'validate-ci.yml');
  let run = /** @type {{status: string, conclusion: string|null}} */ ({ status: 'completed', conclusion: 'success' });
  const waiting = serializeStateDocument(buildStateDocument('waiting', config));
  const { api, model } = gitHubFixture({
    current: currentDocuments('failure'),
    beforePatch: (state, attempt) => {
      if (attempt === 1) {
        run = { status: 'in_progress', conclusion: null };
        state.compete({ [file]: waiting, 'ledger/core.json': 'new ledger' });
      }
    },
  });
  const actionsApi = new GitHubApi('fixture-actions-token', {
    fetchImpl: async () => new Response(JSON.stringify({ workflow_runs: [run] })),
  });
  const result = await refresh({ config, stateApi: api, actionsApi, controlCiRef: control.ref, ...options });
  assert.equal(result.commit, null);
  assert.equal(model.contents(file), waiting);
  assert.equal(model.contents('ledger/core.json'), 'new ledger');
  assert.equal(model.patches.length, 1);
  await assert.rejects(refresh({ config, stateApi: api, actionsApi, controlCiRef: 'unregistered', ...options }), /not registered/);
});

test('badge publication fails closed on the shared maintenance lock', async () => {
  const { api, model } = gitHubFixture();
  const get = api.get.bind(api);
  api.get = async (endpoint) => endpoint.includes('/git/matching-refs/tags/aw-state-maintenance-')
    ? [{ ref: 'refs/tags/aw-state-maintenance-lock' }] : get(endpoint);
  await assert.rejects(applyPlan(api, stateSettings, async () => ({ writes: [{ path: ciPaths()[0] ?? '', text: '{}' }], deletes: [] }), options), /maintenance lock is held/);
  assert.equal(model.patches.length, 0);
});
