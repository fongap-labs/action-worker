import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  annotatedLine,
  badgeSegment,
  buildBadge,
  buildStateDocument,
  contrastRatio,
  generate,
  globMatches,
  loadConfig,
  normalizePlatform,
  publicRepositoriesCsv,
  resolveSemantic,
  serializeStateDocument,
  statePath,
  stateUrl,
  targetEntries,
  validate,
} from '../../governance/readme-badges/generate.mjs';
import { planState } from '../../governance/readme-badges/refresh-state.mjs';

const config = loadConfig();
const results = generate(config);

test('central config satisfies badge governance rules', () => {
  assert.deepEqual(validate(config), []);
});

test('palette is exactly the mandated set', () => {
  assert.equal(config.palette.style, 'flat-square');
  assert.equal(config.palette.labelColor, '15171B');
  assert.equal(config.palette.text, 'FFFFFF');
  assert.deepEqual(config.palette.static, {
    license: '005A9C',
    platform: '2458CC',
    release: '286F78',
    runtime: '6554C0',
    other: '3D647F',
  });
  assert.deepEqual(config.palette.dynamic, {
    success: '16803C',
    failure: 'DC2626',
    waiting: 'B45309',
    unknown: '64748B',
  });
});

test('every registered repository branch is generated exactly once', () => {
  const keys = results.map((result) => `${result.repo}@${result.ref}`);
  assert.equal(new Set(keys).size, keys.length);
  const expected = config.registry.repos.flatMap((entry) =>
    entry.targets.map((target) => `${entry.repo}@${target.ref}`),
  );
  assert.deepEqual(keys, expected);
  assert.deepEqual(publicRepositoriesCsv(config).split(',').sort(), [...new Set(expected.map((key) => key.split('@')[0]))].sort());
});

test('long-lived branches keep independent badge state', () => {
  const delta = results.filter((result) => result.repo === 'delta');
  assert.deepEqual(delta.map((result) => result.ref).sort(), ['engine/dah', 'main']);
  const paths = delta.map((result) => statePath(config.registry, result.repo, result.ref, 'notify-action-worker.yml'));
  assert.equal(new Set(paths).size, paths.length);
  for (const [index, result] of delta.entries()) {
    const expected = result.ref === 'engine/dah' ? 'engine-dah' : 'main';
    assert.equal(paths[index], `badges/v1/delta/${expected}/notify-action-worker.yml.json`);
    assert.equal(result.badges.find((badge) => badge.type === 'license')?.value, result.ref === 'engine/dah' ? 'Apache 2.0' : 'MIT');
  }
});

test('dynamic badges point at the exact per-target state document', () => {
  for (const entry of config.registry.repos) {
    for (const target of entry.targets) {
      for (const badge of target.badges.filter((item) => item.type === 'ci')) {
        const built = buildBadge(
          config.registry.org,
          { repo: entry.repo, ref: target.ref, visibility: entry.visibility, badges: target.badges },
          badge,
          config,
        );
        const match = built.markdown.match(/url=([^)]+)\)/);
        assert.ok(match, 'endpoint url is missing');
        assert.ok(badge.workflow, 'CI badge workflow is missing');
        const decoded = decodeURIComponent(match[1] ?? '');
        assert.equal(decoded, stateUrl(config.registry, entry.repo, target.ref, badge.workflow));
        assert.ok(decoded.includes(`/aw-state/badges/v1/${entry.repo}/${target.ref.replace(/[^A-Za-z0-9._-]+/g, '-')}/`));
        assert.match(built.markdown, new RegExp(`https://github.com/fongap-labs/${entry.repo}/actions/workflows/`));
      }
    }
  }
});

test('static category colors are identical across targets', () => {
  /** @type {Map<string, string|null>} */
  const byType = new Map();
  for (const result of results) {
    for (const badge of result.badges) {
      if (badge.kind !== 'static') continue;
      if (byType.has(badge.type)) {
        assert.equal(badge.color, byType.get(badge.type), `${badge.type} color drift in ${result.repo}@${result.ref}`);
      }
      byType.set(badge.type, badge.color);
    }
  }
  assert.equal(byType.get('license'), config.palette.static.license);
  if (byType.has('platform')) assert.equal(byType.get('platform'), config.palette.static.platform);
});

test('adjacent static badges differ in color', () => {
  for (const result of results) {
    const statics = result.badges.filter((badge) => badge.kind === 'static');
    for (let i = 1; i < statics.length; i += 1) {
      assert.notEqual(statics[i - 1]?.color, statics[i]?.color, `${result.repo}@${result.ref} adjacent static collision`);
    }
  }
});

test('platform values come from the central vocabulary in canonical order', () => {
  assert.equal(normalizePlatform('macOS | Windows', config.categories), 'Windows | macOS');
  assert.equal(normalizePlatform('Linux', config.categories), 'Linux');
  assert.throws(() => normalizePlatform('Windows x64', config.categories), /not allowed/);
  assert.throws(() => normalizePlatform('Solaris', config.categories), /not allowed/);
  assert.throws(() => normalizePlatform('Windows | Windows', config.categories), /repeats/);
  const platform = config.registry.repos
    .flatMap((entry) => entry.targets)
    .flatMap((target) => target.badges)
    .filter((badge) => badge.type === 'platform');
  for (const badge of platform) {
    assert.ok(badge.value);
    assert.ok((config.categories.categories.platform?.values ?? []).includes(badge.value), badge.value);
  }
});

test('placeholder values are never registered', () => {
  const values = config.registry.repos
    .flatMap((entry) => entry.targets)
    .flatMap((target) => target.badges)
    .map((badge) => badge.value)
    .filter((value) => value !== undefined);
  for (const value of values) assert.doesNotMatch(value, /^(n\/?a|none|no release|unknown)$/i);
});

test('style tokens and English text are uniform', () => {
  for (const result of results) {
    for (const badge of result.badges) {
      if (badge.kind === 'static') assert.match(badge.markdown, /style=flat-square/);
      assert.doesNotMatch(badge.markdown, /logo=/);
      if (badge.value) assert.match(badge.value, /^[\x20-\x7E]+$/);
    }
  }
});

test('badge segments escape Shields path syntax', () => {
  assert.equal(badgeSegment('No default'), 'No%20default');
  assert.equal(badgeSegment('v1.2.3-beta'), 'v1.2.3--beta');
  assert.equal(badgeSegment('a_b'), 'a__b');
});

test('real workflow state maps through the configured semantics', () => {
  const semantics = config.categories.statusSemantics;
  assert.equal(resolveSemantic(null, semantics), 'unknown');
  assert.equal(resolveSemantic({ status: 'completed', conclusion: 'success' }, semantics), 'success');
  assert.equal(resolveSemantic({ status: 'completed', conclusion: 'failure' }, semantics), 'failure');
  assert.equal(resolveSemantic({ status: 'completed', conclusion: 'timed_out' }, semantics), 'failure');
  assert.equal(resolveSemantic({ status: 'in_progress', conclusion: null }, semantics), 'waiting');
  assert.equal(resolveSemantic({ status: 'queued', conclusion: null }, semantics), 'waiting');
  assert.equal(resolveSemantic({ status: 'unknown-state', conclusion: null }, semantics), 'unknown');
});

test('state documents carry only palette colors and the central style', () => {
  const legal = new Set([config.palette.labelColor, ...Object.values(config.palette.dynamic)]);
  for (const semantic of ['success', 'failure', 'waiting', 'unknown']) {
    const document = buildStateDocument(semantic, config);
    assert.equal(document.color, config.palette.dynamic[semantic]);
    assert.equal(document.labelColor, config.palette.labelColor);
    assert.equal(document.style, 'flat-square');
    assert.equal(document.label, config.categories.categories.ci?.label);
    assert.equal(document.message, config.categories.semanticMessages[semantic]);
    assert.ok(legal.has(document.color));
  }
  assert.throws(() => buildStateDocument('bogus', config), /Unknown semantic/);
});

test('all palette backgrounds meet WCAG AA against white text', () => {
  for (const color of [...Object.values(config.palette.static), ...Object.values(config.palette.dynamic)]) {
    assert.ok(contrastRatio(config.palette.text, color) >= 4.5, `${color} fails contrast`);
  }
  assert.ok(contrastRatio(config.palette.text, config.palette.labelColor) >= 4.5);
});

test('frozen refs match the declared exclusion pattern', () => {
  assert.equal(globMatches('legacy/**', 'legacy/v0.1.0'), true);
  assert.equal(globMatches('legacy/**', 'main'), false);
  const deltaEntry = config.registry.repos.find((entry) => entry.repo === 'delta');
  assert.ok(deltaEntry);
  const deltaBadges = deltaEntry.targets[0]?.badges;
  assert.ok(deltaBadges);
  assert.deepEqual(validate({
    ...config,
    registry: {
      ...config.registry,
      repos: config.registry.repos.map((entry) => ({
        ...entry,
        targets: [
          ...entry.targets,
          ...(entry.repo === 'delta' ? [{ ref: 'legacy/v0.1.0', badges: deltaBadges }] : []),
        ],
      })),
    },
  }).filter((issue) => issue.includes('frozen')), ['delta@legacy/v0.1.0: frozen ref must not be registered']);
});

test('action-worker README carries the generated badge line', async () => {
  const readme = (await readFile('README.md', 'utf8')).replaceAll('\r\n', '\n');
  const target = results.find((result) => result.repo === 'action-worker' && result.ref === 'main');
  assert.ok(target);
  const expected = annotatedLine(target);
  assert.ok(readme.includes(expected), 'README badge block drifted from the central generator');
});

test('T10: unchanged badge semantics plan no writes', () => {
  const current = new Map();
  const semantics = new Map();
  for (const target of targetEntries(config.registry)) {
    for (const badge of target.badges) {
      if (badge.type !== 'ci' || !badge.workflow) continue;
      const file = statePath(config.registry, target.repo, target.ref, badge.workflow);
      current.set(file, {
        sha: 'b'.repeat(40),
        text: serializeStateDocument(buildStateDocument('success', config)),
      });
      semantics.set(file, 'success');
    }
  }
  const unchanged = planState({ config, current, semantics });
  assert.deepEqual(unchanged.writes, []);
  assert.deepEqual(unchanged.deletes, []);

  const [firstFile] = current.keys();
  semantics.set(firstFile, 'failure');
  const changed = planState({ config, current, semantics });
  assert.equal(changed.writes.length, 1);
  assert.equal(changed.writes[0]?.path, firstFile);
  assert.equal(changed.deletes.length, 0);

  const removed = new Map(current);
  removed.delete(firstFile);
  semantics.set(firstFile, null);
  const recreated = planState({ config, current: removed, semantics });
  assert.equal(recreated.writes.length, 1);
  assert.equal(recreated.writes[0]?.path, firstFile);
  assert.match(recreated.writes[0]?.text ?? '', /unknown/);
});
