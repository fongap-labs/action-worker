// Central README badge generator for fongap-labs.
// Source of truth: this directory in fongap-labs/action-worker.
// Downstream repositories contain generated markdown only and never keep a copy
// of the palette, category map, status logic, or this script.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * @typedef {Object} BadgeSpec
 * @property {string} type
 * @property {string} [workflow]
 * @property {string} [value]
 * @property {string} [link]
 * @typedef {Object} RepoSpec
 * @property {string} repo
 * @property {'public'|'private'} visibility
 * @property {BadgeSpec[]} badges
 * @typedef {Object} Palette
 * @property {string} style
 * @property {string} labelColor
 * @property {string} text
 * @property {Record<string, string>} static
 * @property {Record<string, string>} dynamic
 * @typedef {Object} Categories
 * @property {string[]} order
 * @property {number} max_badges
 * @property {Record<string, {kind: string, label: string, paletteKey: string|null}>} categories
 * @property {Record<string, string>} statusSemantics
 * @property {Record<string, boolean>} rules
 * @typedef {Object} Config
 * @property {Palette} palette
 * @property {Categories} categories
 * @property {{org: string, repos: RepoSpec[]}} registry
 * @typedef {Object} BuiltBadge
 * @property {string} type
 * @property {'static'|'dynamic'} kind
 * @property {string} label
 * @property {string|null} value
 * @property {string|null} color
 * @property {string} markdown
 * @typedef {Object} GeneratedRepo
 * @property {string} repo
 * @property {'public'|'private'} visibility
 * @property {BuiltBadge[]} badges
 * @property {string} line
 * @typedef {'success'|'failure'|'waiting'|'unknown'} Semantic
 * @typedef {{status?: string|null, conclusion?: string|null}|null} WorkflowRun
 * @typedef {(org: string, repo: string, workflow: string) => Promise<Semantic>} StatusResolver
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** @param {string} [baseDir] @returns {Config} */
export function loadConfig(baseDir = HERE) {
  /** @param {string} name */
  const read = (name) => JSON.parse(fs.readFileSync(path.join(baseDir, name), 'utf8'));
  return {
    palette: read('palette.json'),
    categories: read('categories.json'),
    registry: read('registry.json'),
  };
}

/** @param {string} value @returns {string} */
const enc = (value) => encodeURIComponent(value);

/**
 * Map a real GitHub Actions run to one of the four legal dynamic semantics.
 * @param {WorkflowRun} run
 * @returns {Semantic}
 */
export function resolveSemantic(run) {
  if (!run || !run.status) return 'unknown';
  if (run.status === 'completed') {
    return run.conclusion === 'success' ? 'success' : 'failure';
  }
  if (['in_progress', 'queued', 'waiting', 'pending', 'requested'].includes(run.status)) {
    return 'waiting';
  }
  return 'unknown';
}

/**
 * Fetch the latest run of a workflow on the default branch. Errors resolve to
 * 'unknown' so a badge can never fall back to a non-approved color.
 * @param {string} org
 * @param {string} repo
 * @param {string} workflow
 * @returns {Promise<WorkflowRun>}
 */
export async function fetchLatestRun(org, repo, workflow) {
  try {
    /** @type {Record<string, string>} */
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'fongap-labs-badge-governance' };
    const token = process.env.GITHUB_TOKEN;
    if (token) headers.Authorization = `Bearer ${token}`;
    const url = `https://api.github.com/repos/${org}/${repo}/actions/workflows/${enc(workflow)}/runs?per_page=1`;
    const response = await fetch(url, { headers });
    if (!response.ok) return null;
    const body = await response.json();
    const run = body?.workflow_runs?.[0];
    if (!run) return null;
    return { status: run.status ?? null, conclusion: run.conclusion ?? null };
  } catch {
    return null;
  }
}

/** @type {StatusResolver} */
export const liveStatusResolver = async (org, repo, workflow) =>
  resolveSemantic(await fetchLatestRun(org, repo, workflow));

/**
 * @param {string} org
 * @param {string} repoName
 * @param {BadgeSpec} badge
 * @param {Palette} palette
 * @param {Categories} categories
 * @param {string|null} [ciColor] exact palette color resolved from real state
 * @returns {BuiltBadge}
 */
export function buildBadge(org, repoName, badge, palette, categories, ciColor = null) {
  const def = categories.categories[badge.type];
  if (!def) throw new Error(`Unknown badge type: ${badge.type}`);
  const params = `style=${palette.style}&labelColor=${palette.labelColor}`;

  if (badge.type === 'ci') {
    if (!badge.workflow) throw new Error(`${repoName}: ci badge requires workflow`);
    if (!ciColor || !Object.values(palette.dynamic).includes(ciColor)) {
      throw new Error(`${repoName}: CI color must come from the central dynamic palette`);
    }
    const img = `https://img.shields.io/github/actions/workflow/status/${org}/${repoName}/${badge.workflow}?${params}&label=CI&color=${ciColor}`;
    const link = `https://github.com/${org}/${repoName}/actions/workflows/${badge.workflow}`;
    return {
      type: 'ci',
      kind: 'dynamic',
      label: 'CI',
      value: null,
      color: ciColor,
      markdown: `[![CI](${img})](${link})`,
    };
  }

  if (!badge.value || !badge.link) {
    throw new Error(`${repoName}: ${badge.type} badge requires value and link`);
  }
  const color = palette.static[def.paletteKey ?? ''];
  if (!color) throw new Error(`${repoName}: missing palette entry for ${def.paletteKey}`);
  const img = `https://img.shields.io/badge/${enc(def.label)}-${enc(badge.value)}-${color}?${params}`;
  return {
    type: badge.type,
    kind: 'static',
    label: def.label,
    value: badge.value,
    color,
    markdown: `[![${def.label}](${img})](${badge.link})`,
  };
}

/** @param {string} hexA @param {string} hexB @returns {number} */
export function contrastRatio(hexA, hexB) {
  /** @param {string} hex @returns {number} */
  const lum = (hex) => {
    const c = hex.replace('#', '');
    const channels = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255);
    const r = (channels[0] ?? 0) <= 0.03928 ? (channels[0] ?? 0) / 12.92 : (((channels[0] ?? 0) + 0.055) / 1.055) ** 2.4;
    const g = (channels[1] ?? 0) <= 0.03928 ? (channels[1] ?? 0) / 12.92 : (((channels[1] ?? 0) + 0.055) / 1.055) ** 2.4;
    const b = (channels[2] ?? 0) <= 0.03928 ? (channels[2] ?? 0) / 12.92 : (((channels[2] ?? 0) + 0.055) / 1.055) ** 2.4;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = lum(hexA);
  const l2 = lum(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** @param {string} value @returns {boolean} */
const hasNonAscii = (value) => /[^\x00-\x7F]/.test(value);

/** @param {Config} config @returns {string[]} */
export function validate(config) {
  const issues = [];
  const { palette, categories, registry } = config;
  const order = categories.order;

  if (palette.labelColor.length !== 6 || palette.text.length !== 6) {
    issues.push('labelColor and text must be 6-digit hex without #');
  }
  for (const [key, color] of Object.entries({ ...palette.static, ...palette.dynamic })) {
    if (!/^[0-9A-Fa-f]{6}$/.test(color)) issues.push(`invalid hex for ${key}: ${color}`);
  }
  if (contrastRatio(palette.text, palette.labelColor) < 4.5) {
    issues.push('label text contrast below WCAG AA 4.5:1');
  }
  for (const [key, color] of Object.entries({ ...palette.static, ...palette.dynamic })) {
    if (contrastRatio(palette.text, color) < 4.5) {
      issues.push(`${key} contrast below WCAG AA 4.5:1`);
    }
  }
  if (new Set(Object.values(palette.dynamic)).size !== 4) {
    issues.push('dynamic palette must contain exactly four distinct colors');
  }

  const seenRepos = new Set();
  for (const entry of registry.repos) {
    if (seenRepos.has(entry.repo)) issues.push(`${entry.repo}: duplicate registry entry`);
    seenRepos.add(entry.repo);
    if (entry.badges.length > categories.max_badges) {
      issues.push(`${entry.repo}: more than ${categories.max_badges} badges`);
    }
    const sorted = [...entry.badges].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
    if (sorted.map((b) => b.type).join(',') !== entry.badges.map((b) => b.type).join(',')) {
      issues.push(`${entry.repo}: badges are not in canonical order`);
    }
    /** @type {BuiltBadge[]} */
    const badges = entry.badges.map((b) => buildBadge(registry.org, entry.repo, b, palette, categories, palette.dynamic.unknown));
    const statics = badges.filter((b) => b.kind === 'static');
    for (let i = 1; i < statics.length; i += 1) {
      const previous = statics[i - 1];
      const current = statics[i];
      if (previous && current && previous.color?.toLowerCase() === current.color?.toLowerCase()) {
        issues.push(`${entry.repo}: adjacent static badges share color ${current.color}`);
      }
    }
    for (const badge of badges) {
      if (badge.type === 'ci' && entry.visibility !== 'public') {
        issues.push(`${entry.repo}: CI badge is not available for private repositories`);
      }
      if (categories.rules.englishTextOnly && hasNonAscii(badge.value ?? '')) {
        issues.push(`${entry.repo}: badge value is not English: ${badge.value}`);
      }
    }
  }

  /** @type {Map<string, string>} */
  const colorByType = new Map();
  for (const entry of registry.repos) {
    for (const badge of entry.badges) {
      const built = buildBadge(registry.org, entry.repo, badge, palette, categories, palette.dynamic.unknown);
      if (built.kind !== 'static' || !built.color) continue;
      const previous = colorByType.get(built.type);
      if (previous && previous !== built.color.toLowerCase()) {
        issues.push(`${built.type}: color differs across repositories`);
      }
      colorByType.set(built.type, built.color.toLowerCase());
    }
  }
  return issues;
}

/**
 * @param {Config} [config]
 * @param {StatusResolver} [statusResolver]
 * @returns {Promise<GeneratedRepo[]>}
 */
export async function generate(config = loadConfig(), statusResolver = liveStatusResolver) {
  const issues = validate(config);
  if (issues.length) throw new Error(`Invalid badge governance config:\n- ${issues.join('\n- ')}`);
  const org = config.registry.org;
  /** @type {Map<string, string>} */
  const ciColors = new Map();
  for (const entry of config.registry.repos) {
    for (const badge of entry.badges) {
      if (badge.type !== 'ci' || !badge.workflow) continue;
      const semantic = await statusResolver(org, entry.repo, badge.workflow);
      if (!(semantic in config.palette.dynamic)) {
        throw new Error(`${entry.repo}: invalid dynamic semantic ${semantic}`);
      }
      const color = config.palette.dynamic[semantic];
      if (!color) throw new Error(`${entry.repo}: missing palette color for ${semantic}`);
      ciColors.set(`${entry.repo}/${badge.workflow}`, color);
    }
  }
  return config.registry.repos.map((entry) => ({
    repo: entry.repo,
    visibility: entry.visibility,
    badges: entry.badges.map((b) =>
      buildBadge(org, entry.repo, b, config.palette, config.categories, ciColors.get(`${entry.repo}/${b.workflow}`) ?? null),
    ),
    line: entry.badges
      .map((b) =>
        buildBadge(org, entry.repo, b, config.palette, config.categories, ciColors.get(`${entry.repo}/${b.workflow}`) ?? null).markdown,
      )
      .join(' '),
  }));
}

const PROVENANCE = '<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->';
/** @param {GeneratedRepo} result @returns {string} */
export function annotatedLine(result) {
  return `${PROVENANCE}\n${result.line}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const args = process.argv.slice(2);
  let resolver = liveStatusResolver;
  const statusIndex = args.indexOf('--status-json');
  if (statusIndex >= 0) {
    const statusPath = args[statusIndex + 1];
    if (!statusPath) throw new Error('--status-json requires a file path');
    const statuses = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    /** @type {StatusResolver} */
    resolver = async (org, repo) => resolveSemantic(statuses[repo] ?? null);
  }
  const results = await generate(config, resolver);
  if (args[0] === '--repo') {
    const found = results.find((r) => r.repo === args[1]);
    if (!found) {
      console.error(`Unknown repo: ${args[1]}`);
      process.exitCode = 1;
    } else {
      console.log(annotatedLine(found));
    }
  } else if (args[0] === '--json') {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const result of results) {
      console.log(`\n### ${result.repo} (${result.visibility})`);
      console.log(annotatedLine(result));
    }
  }
}
