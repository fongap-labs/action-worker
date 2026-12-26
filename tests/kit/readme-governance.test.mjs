import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { annotatedLine, generate } from '../../governance/readme-badges/generate.mjs';

const root = new URL('../../', import.meta.url);
/** @param {string} path */
const read = (path) => readFileSync(new URL(path, root), 'utf8');
/** @type {{templates: Record<string, {path: string, sections: string[], section_aliases?: Record<string, string[]>}>, central_repository: {path: string, template: string, section_overrides: Record<string, string>, architecture: string}}} */
const policy = JSON.parse(read('governance/readme/policy.json'));
const repoReadme = read(policy.central_repository.path);

/** @param {string} markdown */
function visible(markdown) {
  return markdown.replace(/<!--[\s\S]*?-->/g, '').replace(/^\x60\x60\x60[^\n]*\n[\s\S]*?^\x60\x60\x60\s*$/gm, '');
}

/** @param {string} markdown */
function headings(markdown) {
  return [...visible(markdown).matchAll(/^## (.+)$/gm)].map((match) => (match[1] ?? "").trim());
}

/** @param {string} markdown @param {string[]} sections */
function verifyNav(markdown, sections) {
  for (const section of sections) assert.ok(markdown.includes('[' + section + '](#' + section + ')'), section);
}

/** @param {string} path */
function verifyLinks(path) {
  const content = visible(read(path));
  // Direct Markdown links and HTML image sources. Template placeholders are
  // intentionally resolved by each repository owner, not in this central test.
  const links = [
    ...[...content.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]),
    ...[...content.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]),
  ];
  for (const link of links) {
    if (!link) continue;
    if (/^(https?:\/\/|mailto:|#)/.test(link) || link.includes('{{') || (link === 'docs/assets/architecture.svg' && path.startsWith('templates/'))) continue;
    const local = link.split('#')[0] ?? '';
    assert.ok(existsSync(resolve(dirname(fileURLToPath(new URL(path, root))), local)), path + ': ' + link);
  }
}

test('the four templates follow the single policy and contain usable navigation', () => {
  assert.deepEqual(Object.keys(policy.templates), ['product', 'infrastructure', 'extension', 'utility']);
  for (const template of Object.values(policy.templates)) {
    const content = read(template.path);
    assert.equal(template.sections.length, 5);
    assert.equal(new Set(template.sections).size, 5);
    assert.deepEqual(headings(content), template.sections);
    assert.equal((visible(content).match(/^# /gm) || []).length, 1);
    verifyNav(content, template.sections);
    assert.match(content, /\{\{中央生成徽标（含来源注释）\}\}/);
    assert.match(content, /语言构成只由中央机制/);
    assert.doesNotMatch(content, /img\.shields\.io|BEGIN GENERATED readme-language-stats|\x60\x60\x60mermaid/);
    verifyLinks(template.path);
  }
});

test('the Action Worker README matches the infrastructure policy and generated badge output', () => {
  const template = policy.templates[policy.central_repository.template];
  assert.ok(template);
  const expected = template.sections.map((section) => {
    const override = policy.central_repository.section_overrides[section];
    if (override) assert.ok(template.section_aliases?.[section]?.includes(override));
    return override || section;
  });
  assert.deepEqual(headings(repoReadme), expected);
  verifyNav(repoReadme, expected);
  assert.equal((repoReadme.match(/^# /gm) || []).length, 1);
  assert.doesNotMatch(visible(repoReadme), /\{\{|\x60\x60\x60mermaid|## (Languages|仓库语言构成)/);
  const target = generate().find((entry) => entry.repo === 'action-worker' && entry.ref === 'main');
  assert.ok(target);
  assert.ok(repoReadme.includes(annotatedLine(target)));
  verifyLinks(policy.central_repository.path);
});

test('central documentation links resolve and SVG has a self-contained accessible envelope', () => {
  for (const path of ['governance/readme/README.md', 'governance/readme-badges/README.md', 'templates/readme/README.template.md', 'docs/README.md']) verifyLinks(path);
  assert.ok(repoReadme.includes(policy.central_repository.architecture));
  const svg = read(policy.central_repository.architecture);
  assert.match(svg, /^<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]+viewBox="[^"]+"/);
  assert.match(svg, /<title id="title">[^<]+<\/title>/);
  assert.match(svg, /<desc id="desc">[^<]+<\/desc>/);
  assert.match(svg, /prefers-color-scheme: dark/);
  assert.doesNotMatch(svg, /<script\b|<foreignObject\b|@import|(?:href|src)="(?:https?:|\/\/)|\bon\w+="/i);
  assert.match(svg, /<\/svg>\s*$/);
});
