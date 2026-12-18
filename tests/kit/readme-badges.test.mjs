import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildBadge,
  contrastRatio,
  generate,
  loadConfig,
  resolveSemantic,
  validate,
} from '../../governance/readme-badges/generate.mjs';

/** @typedef {{repo: string, visibility: string, badges: Array<{kind: string, type: string, color: string|null, markdown: string}>, line: string}} GeneratedRepo */
/** @typedef {{type: string, value?: string, link?: string, workflow?: string}} BadgeSpec */
/** @typedef {{repo: string, badges: BadgeSpec[]}} RegistryRepo */

const config = loadConfig();
/** @type {(org: string, repo: string, workflow: string) => Promise<'success'|'failure'|'waiting'|'unknown'>} */
const successResolver = async () => 'success';
const results = await generate(config, successResolver);

test('central config satisfies badge governance rules', () => {
  assert.deepEqual(validate(config), []);
});

test('palette is exactly the mandated set', () => {
  assert.equal(config.palette.style, 'flat-square');
  assert.equal(config.palette.labelColor, '19283E');
  assert.equal(config.palette.text, 'FFFFFF');
  assert.deepEqual(config.palette.static, {
    license: '376D9C',
    platform: '286F78',
    release: '70608F',
    runtime: '89684D',
    other: '54677D',
  });
  assert.deepEqual(config.palette.dynamic, {
    success: '367A48',
    failure: 'B84242',
    waiting: '8C682B',
    unknown: '64748B',
  });
});

test('public-repo coverage and unchanged badge counts', () => {
  assert.deepEqual(
    results.map(/** @param {GeneratedRepo} r */ (r) => r.repo).sort(),
    ['action-worker', 'ai-gateway', 'delta', 'external-vault', 'mcp-hub', 'plugins'],
  );
  /** @type {Record<string, number>} */
  const currentCounts = {
    'action-worker': 2,
    'ai-gateway': 2,
    'external-vault': 2,
    plugins: 2,
    'mcp-hub': 2,
    delta: 3,
  };
  for (const result of results) {
    assert.equal(result.visibility, 'public', `${result.repo} is not in the public-only scope`);
    assert.equal(result.badges.length, currentCounts[result.repo], `${result.repo} badge count changed`);
    assert.ok(result.badges.length <= config.categories.max_badges, `${result.repo} exceeds badge ceiling`);
  }
});

test('static category colors are identical across repositories', () => {
  const byType = new Map();
  for (const result of results) {
    for (const badge of result.badges) {
      if (badge.kind !== 'static') continue;
      if (byType.has(badge.type)) {
        assert.equal(badge.color, byType.get(badge.type), `${badge.type} color drift in ${result.repo}`);
      }
      byType.set(badge.type, badge.color);
    }
  }
  assert.equal(byType.get('license'), config.palette.static.license);
  assert.equal(byType.get('platform'), config.palette.static.platform);
});

test('adjacent static badges differ in color', () => {
  for (const result of results) {
    const statics = result.badges.filter(/** @param {GeneratedRepo['badges'][number]} b */ (b) => b.kind === 'static');
    for (let i = 1; i < statics.length; i += 1) {
      const previous = statics[i - 1];
      const current = statics[i];
      if (previous && current) assert.notEqual(previous.color, current.color, `${result.repo} adjacent static collision`);
    }
  }
});

test('style tokens and English text are uniform', () => {
  for (const result of results) {
    for (const badge of result.badges) {
      assert.match(badge.markdown, /style=flat-square/);
      assert.match(badge.markdown, /labelColor=19283E/);
      assert.doesNotMatch(badge.markdown, /logo=|labelColor=1B2A41/);
      if (badge.value) assert.match(badge.value, /^[\x20-\x7E]+$/);
    }
  }
});

test('dynamic badges use only palette colors from real state', () => {
  const legal = new Set(Object.values(config.palette.dynamic));
  for (const result of results) {
    const dynamic = result.badges.filter(/** @param {GeneratedRepo['badges'][number]} b */ (b) => b.kind === 'dynamic');
    if (result.visibility === 'private') assert.equal(dynamic.length, 0);
    for (const badge of dynamic) {
      assert.ok(badge.color && legal.has(badge.color), `${result.repo} uses a non-palette CI color`);
      assert.match(badge.markdown, /[?&]color=[0-9A-Fa-f]{6}/);
      assert.match(badge.markdown, /img\.shields\.io\/github\/actions\/workflow\/status\/fongap-labs\//);
      assert.ok(badge.markdown.includes(`https://github.com/fongap-labs/${result.repo}/actions/workflows/`));
    }
  }
});

test('real workflow state maps to exactly one legal semantic color', () => {
  assert.equal(resolveSemantic(null), 'unknown');
  assert.equal(resolveSemantic({ status: 'completed', conclusion: 'success' }), 'success');
  assert.equal(resolveSemantic({ status: 'completed', conclusion: 'failure' }), 'failure');
  assert.equal(resolveSemantic({ status: 'completed', conclusion: 'timed_out' }), 'failure');
  assert.equal(resolveSemantic({ status: 'in_progress', conclusion: null }), 'waiting');
  assert.equal(resolveSemantic({ status: 'queued', conclusion: null }), 'waiting');
  assert.equal(resolveSemantic({ status: 'unknown-state', conclusion: null }), 'unknown');
  for (const semantic of ['success', 'failure', 'waiting', 'unknown']) {
    assert.match(config.palette.dynamic[semantic] ?? '', /^[0-9A-F]{6}$/);
  }
});

test('all palette backgrounds meet WCAG AA against white text', () => {
  for (const color of [...Object.values(config.palette.static), ...Object.values(config.palette.dynamic)]) {
    assert.ok(contrastRatio(config.palette.text, color) >= 4.5, `${color} fails contrast`);
  }
  assert.ok(contrastRatio(config.palette.text, config.palette.labelColor) >= 4.5);
});

test('generator output matches a known canonical line', () => {
  const entry = config.registry.repos.find(/** @param {RegistryRepo} r */ (r) => r.repo === 'delta');
  if (!entry) throw new Error('delta missing from registry');
  const badges = entry.badges.map(/** @param {BadgeSpec} b */ (b) =>
    buildBadge('fongap-labs', entry.repo, b, config.palette, config.categories, config.palette.dynamic.success),
  );
  assert.equal(
    badges[0]?.color,
    '367A48',
  );
  assert.equal(
    badges[1]?.markdown,
    '[![License](https://img.shields.io/badge/License-Apache%202.0-376D9C?style=flat-square&labelColor=19283E)](LICENSE)',
  );
  assert.equal(
    badges[2]?.markdown,
    '[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-286F78?style=flat-square&labelColor=19283E)](#快速开始)',
  );
});
