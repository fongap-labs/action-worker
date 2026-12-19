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
 * @typedef {Object} TargetSpec
 * @property {string} ref
 * @property {BadgeSpec[]} badges
 * @typedef {Object} RepoSpec
 * @property {string} repo
 * @property {'public'|'private'} visibility
 * @property {TargetSpec[]} targets
 * @typedef {Object} StateLocation
 * @property {string} repository
 * @property {string} branch
 * @property {string} base_path
 * @typedef {Object} Palette
 * @property {string} style
 * @property {string} labelColor
 * @property {string} text
 * @property {Record<string, string>} static
 * @property {Record<string, string>} dynamic
 * @typedef {Object} Categories
 * @property {string[]} order
 * @property {number} max_badges
 * @property {Record<string, {kind: string, label: string, paletteKey: string|null, values?: string[], separator?: string}>} categories
 * @property {Record<string, string>} statusSemantics
 * @property {Record<string, string>} semanticMessages
 * @property {Record<string, boolean>} rules
 * @typedef {Object} Config
 * @property {Palette} palette
 * @property {Categories} categories
 * @property {{org: string, state: StateLocation, frozen_ref_patterns?: string[], repos: RepoSpec[]}} registry
 * @typedef {Object} Target
 * @property {string} repo
 * @property {'public'|'private'} visibility
 * @property {string} ref
 * @property {BadgeSpec[]} badges
 * @typedef {Object} BuiltBadge
 * @property {string} type
 * @property {'static'|'dynamic'} kind
 * @property {string} label
 * @property {string|null} value
 * @property {string|null} color
 * @property {string|null} statePath
 * @property {string} markdown
 * @typedef {Object} GeneratedTarget
 * @property {string} repo
 * @property {string} ref
 * @property {'public'|'private'} visibility
 * @property {BuiltBadge[]} badges
 * @property {string} line
 * @typedef {'success'|'failure'|'waiting'|'unknown'} Semantic
 * @typedef {{status?: string|null, conclusion?: string|null}|null} WorkflowRun
 * @typedef {Object} StateDocument
 * @property {number} schemaVersion
 * @property {string} label
 * @property {string} message
 * @property {string} color
 * @property {string} labelColor
 * @property {string} style
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HEX = /^[0-9A-F]{6}$/;
const REF_NAME = /^[A-Za-z0-9._/-]+$/;
const PATH_NAME = /^[A-Za-z0-9._/-]+$/;
const REPOSITORY = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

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

/**
 * Shields.io badge path segment. A single '-' separates fields and a single '_'
 * renders as a space, so literal characters must be doubled first.
 * @param {string} value
 * @returns {string}
 */
export function badgeSegment(value) {
  return encodeURIComponent(value.replaceAll('_', '__').replaceAll('-', '--'));
}

/**
 * Flatten repositories into one entry per governed long-lived branch.
 * @param {Config['registry']} registry
 * @returns {Target[]}
 */
export function targetEntries(registry) {
  return registry.repos.flatMap((entry) =>
    entry.targets.map((target) => ({
      repo: entry.repo,
      visibility: entry.visibility,
      ref: target.ref,
      badges: target.badges,
    })),
  );
}

/** @param {string} ref @returns {string} */
export function refSlug(ref) {
  return ref.replace(/[^A-Za-z0-9._-]+/g, '-');
}

/** @param {string} workflow @returns {string} */
export function workflowSlug(workflow) {
  return workflow.replace(/[^A-Za-z0-9._-]+/g, '-');
}

/**
 * @param {Config['registry']} registry
 * @param {string} repo
 * @param {string} ref
 * @param {string} workflow
 * @returns {string}
 */
export function statePath(registry, repo, ref, workflow) {
  return `${registry.state.base_path}/${repo}/${refSlug(ref)}/${workflowSlug(workflow)}.json`;
}

/**
 * @param {Config['registry']} registry
 * @param {string} repo
 * @param {string} ref
 * @param {string} workflow
 * @returns {string}
 */
export function stateUrl(registry, repo, ref, workflow) {
  const { repository, branch } = registry.state;
  return `https://raw.githubusercontent.com/${repository}/${branch}/${statePath(registry, repo, ref, workflow)}`;
}

/**
 * Map a real GitHub Actions run to one semantic using the central mapping.
 * @param {WorkflowRun} run
 * @param {Record<string, string>} [statusSemantics]
 * @returns {Semantic}
 */
export function resolveSemantic(run, statusSemantics = {}) {
  const status = run?.status ?? 'none';
  const conclusion = run?.conclusion ?? '';
  for (const key of [`${status}:${conclusion}`, `${status}:*`, status, 'default']) {
    const semantic = statusSemantics[key];
    if (semantic) return /** @type {Semantic} */ (semantic);
  }
  return 'unknown';
}

/**
 * Normalize a platform declaration against the central vocabulary, in canonical order.
 * @param {string} value
 * @param {Categories} categories
 * @returns {string}
 */
export function normalizePlatform(value, categories) {
  const definition = categories.categories.platform;
  const values = definition?.values ?? [];
  const separator = definition?.separator ?? ' | ';
  const parts = String(value)
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error('platform value is empty');
  for (const part of parts) {
    if (!values.includes(part)) throw new Error(`platform value not allowed: ${part}`);
  }
  if (new Set(parts).size !== parts.length) throw new Error('platform value repeats a platform');
  return values.filter((item) => parts.includes(item)).join(separator);
}

/**
 * @param {string} org
 * @param {Target} target
 * @param {BadgeSpec} badge
 * @param {Config} config
 * @returns {BuiltBadge}
 */
export function buildBadge(org, target, badge, config) {
  const { palette, categories, registry } = config;
  const definition = categories.categories[badge.type];
  if (!definition) throw new Error(`Unknown badge type: ${badge.type}`);
  const where = `${target.repo}@${target.ref}`;

  if (definition.kind === 'dynamic') {
    if (badge.type !== 'ci' || !badge.workflow) throw new Error(`${where}: CI badge requires a workflow`);
    const encoded = encodeURIComponent(stateUrl(registry, target.repo, target.ref, badge.workflow));
    const image = `https://img.shields.io/endpoint?url=${encoded}`;
    const link = `https://github.com/${org}/${target.repo}/actions/workflows/${badge.workflow}`;
    return {
      type: badge.type,
      kind: 'dynamic',
      label: definition.label,
      value: null,
      color: null,
      statePath: statePath(registry, target.repo, target.ref, badge.workflow),
      markdown: `[![${definition.label}](${image})](${link})`,
    };
  }

  if (!badge.value || !badge.link) throw new Error(`${where}: ${badge.type} badge requires value and link`);
  const value = badge.type === 'platform' ? normalizePlatform(badge.value, categories) : badge.value;
  const color = palette.static[definition.paletteKey ?? ''];
  if (!color) throw new Error(`${where}: missing palette entry for ${definition.paletteKey}`);
  const image = `https://img.shields.io/badge/${badgeSegment(definition.label)}-${badgeSegment(value)}-${color}?style=${palette.style}&labelColor=${palette.labelColor}`;
  return {
    type: badge.type,
    kind: 'static',
    label: definition.label,
    value,
    color,
    statePath: null,
    markdown: `[![${definition.label}](${image})](${badge.link})`,
  };
}

/**
 * Shields.io endpoint document for one CI semantic. The document is the only
 * place a dynamic color lives, so README files never change with CI state.
 * @param {string} semantic
 * @param {Config} config
 * @returns {StateDocument}
 */
export function buildStateDocument(semantic, config) {
  const { palette, categories } = config;
  const color = palette.dynamic[semantic];
  if (!color) throw new Error(`Unknown semantic: ${semantic}`);
  const message = categories.semanticMessages[semantic];
  if (!message) throw new Error(`Missing message for semantic: ${semantic}`);
  return {
    schemaVersion: 1,
    label: categories.categories.ci?.label ?? 'CI',
    message,
    color,
    labelColor: palette.labelColor,
    style: palette.style,
  };
}

/** @param {StateDocument} document @returns {string} */
export function serializeStateDocument(document) {
  return `${JSON.stringify(document, null, 2)}\n`;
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

/**
 * @param {string} pattern glob with '**' and '*'
 * @param {string} value
 * @returns {boolean}
 */
export function globMatches(pattern, value) {
  const source = pattern
    .split('**')
    .map((part) => part.split('*').map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`).test(value);
}

/** @param {Config} config @returns {string[]} */
export function validate(config) {
  const issues = [];
  const { palette, categories, registry } = config;
  const order = categories.order;

  if (!HEX.test(palette.labelColor)) issues.push('labelColor must be six uppercase hex digits');
  if (!HEX.test(palette.text)) issues.push('text must be six uppercase hex digits');
  if (palette.style !== 'flat-square') issues.push('style must be flat-square');
  for (const [key, color] of Object.entries({ ...palette.static, ...palette.dynamic })) {
    if (!HEX.test(color)) issues.push(`invalid hex for ${key}: ${color}`);
    if (contrastRatio(palette.text, color) < 4.5) issues.push(`${key} contrast below WCAG AA 4.5:1`);
  }
  if (contrastRatio(palette.text, palette.labelColor) < 4.5) {
    issues.push('label text contrast below WCAG AA 4.5:1');
  }
  const dynamicColors = Object.values(palette.dynamic);
  if (new Set(dynamicColors).size !== dynamicColors.length) {
    issues.push('dynamic palette must contain distinct colors');
  }
  for (const [key, semantic] of Object.entries(categories.statusSemantics)) {
    if (!(semantic in palette.dynamic)) issues.push(`statusSemantics ${key} points to unknown semantic ${semantic}`);
  }
  for (const semantic of Object.keys(palette.dynamic)) {
    if (!categories.semanticMessages[semantic]) issues.push(`missing semantic message for ${semantic}`);
  }
  const platform = categories.categories.platform;
  if (!platform?.values?.length) issues.push('platform vocabulary is empty');
  if (new Set(platform?.values ?? []).size !== (platform?.values ?? []).length) {
    issues.push('platform vocabulary contains duplicates');
  }

  const state = registry.state;
  if (!state || !REPOSITORY.test(state.repository)) issues.push('state.repository must be owner/name');
  if (!state?.branch || !REF_NAME.test(state.branch)) issues.push('state.branch is invalid');
  if (!state?.base_path || !PATH_NAME.test(state.base_path) || state.base_path.includes('..')) {
    issues.push('state.base_path is invalid');
  }

  const seenTargets = new Set();
  const seenPaths = new Set();
  /** @type {Map<string, BuiltBadge[]>} */
  const builtByTarget = new Map();
  for (const entry of registry.repos) {
    if (!entry.targets?.length) issues.push(`${entry.repo}: no targets`);
    for (const target of entry.targets) {
      const where = `${entry.repo}@${target.ref}`;
      if (seenTargets.has(where)) issues.push(`${where}: duplicate target`);
      seenTargets.add(where);
      if (!REF_NAME.test(target.ref) || target.ref.includes('..')) issues.push(`${where}: invalid ref`);
      for (const pattern of registry.frozen_ref_patterns ?? []) {
        if (globMatches(pattern, target.ref)) issues.push(`${where}: frozen ref must not be registered`);
      }
      if (target.badges.length === 0 || target.badges.length > categories.max_badges) {
        issues.push(`${where}: badge count must be 1..${categories.max_badges}`);
      }
      const sorted = [...target.badges].sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
      if (sorted.map((b) => b.type).join(',') !== target.badges.map((b) => b.type).join(',')) {
        issues.push(`${where}: badges are not in canonical order`);
      }
      if (new Set(target.badges.map((b) => b.type)).size !== target.badges.length) {
        issues.push(`${where}: duplicate badge category`);
      }
      /** @type {BuiltBadge[]} */
      const built = [];
      for (const badge of target.badges) {
        try {
          const item = buildBadge(registry.org, { ...target, repo: entry.repo, visibility: entry.visibility }, badge, config);
          built.push(item);
          if (item.statePath) {
            if (seenPaths.has(item.statePath)) issues.push(`${where}: duplicate state path ${item.statePath}`);
            seenPaths.add(item.statePath);
          }
          if (item.kind === 'dynamic' && entry.visibility !== 'public') {
            issues.push(`${where}: CI badge is not available for private repositories`);
          }
          if (categories.rules.englishTextOnly && hasNonAscii(item.value ?? '')) {
            issues.push(`${where}: badge value is not English: ${item.value}`);
          }
        } catch (error) {
          issues.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      builtByTarget.set(where, built);
      const statics = built.filter((b) => b.kind === 'static');
      for (let i = 1; i < statics.length; i += 1) {
        const previous = statics[i - 1];
        const current = statics[i];
        if (previous && current && previous.color?.toLowerCase() === current.color?.toLowerCase()) {
          issues.push(`${where}: adjacent static badges share color ${current.color}`);
        }
      }
    }
  }

  /** @type {Map<string, string>} */
  const colorByType = new Map();
  for (const [where, built] of builtByTarget) {
    for (const badge of built) {
      if (badge.kind !== 'static' || !badge.color) continue;
      const previous = colorByType.get(badge.type);
      if (previous && previous !== badge.color.toLowerCase()) {
        issues.push(`${badge.type}: color differs across targets (${where})`);
      }
      colorByType.set(badge.type, badge.color.toLowerCase());
    }
  }
  return issues;
}

/**
 * Deterministic README output. No network access: dynamic CI colors live in
 * the endpoint state documents, not in the README.
 * @param {Config} [config]
 * @returns {GeneratedTarget[]}
 */
export function generate(config = loadConfig()) {
  const issues = validate(config);
  if (issues.length) throw new Error(`Invalid badge governance config:\n- ${issues.join('\n- ')}`);
  const org = config.registry.org;
  return targetEntries(config.registry).map((target) => {
    const badges = target.badges.map((badge) => buildBadge(org, target, badge, config));
    return {
      repo: target.repo,
      ref: target.ref,
      visibility: target.visibility,
      badges,
      line: badges.map((badge) => badge.markdown).join(' '),
    };
  });
}

const PROVENANCE =
  '<!-- README badges: generated centrally at fongap-labs/action-worker/governance/readme-badges. Do not edit colors locally. -->';

/** @param {GeneratedTarget} result @returns {string} */
export function annotatedLine(result) {
  return `${PROVENANCE}\n${result.line}`;
}

/**
 * Desired state documents for every dynamic badge, given resolved semantics.
 * @param {Config} config
 * @param {Map<string, Semantic>} semantics keyed by state path
 * @returns {Map<string, StateDocument>}
 */
export function stateDocuments(config, semantics) {
  const documents = new Map();
  for (const target of targetEntries(config.registry)) {
    for (const badge of target.badges) {
      if (badge.type !== 'ci' || !badge.workflow) continue;
      const file = statePath(config.registry, target.repo, target.ref, badge.workflow);
      const semantic = semantics.get(file) ?? 'unknown';
      documents.set(file, buildStateDocument(semantic, config));
    }
  }
  return documents;
}

/** @param {Config} config @returns {string} */
export function publicRepositoriesCsv(config) {
  const names = new Set(
    targetEntries(config.registry)
      .filter((target) => target.visibility === 'public')
      .map((target) => target.repo),
  );
  return [...names].join(',');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  const args = process.argv.slice(2);
  const outputIndex = args.indexOf('--github-output');
  const results = generate(config);
  if (args[0] === '--repo') {
    const selected = results.filter((result) => result.repo === args[1]);
    const byRef = args[2] === '--ref' ? selected.filter((result) => result.ref === args[3]) : selected;
    if (!byRef.length) {
      console.error(`Unknown repo: ${args[1]}`);
      process.exitCode = 1;
    } else {
      for (const result of byRef) console.log(annotatedLine(result));
    }
  } else if (args[0] === '--json') {
    console.log(JSON.stringify(results, null, 2));
  } else if (args[0] === '--public-repositories-csv') {
    const value = publicRepositoriesCsv(config);
    if (outputIndex >= 0) {
      const outputPath = args[outputIndex + 1];
      if (!outputPath) throw new Error('--github-output requires a file path');
      fs.appendFileSync(outputPath, `repositories_csv=${value}\n`);
    } else {
      console.log(value);
    }
  } else {
    for (const result of results) {
      console.log(`\n### ${result.repo}@${result.ref} (${result.visibility})`);
      console.log(annotatedLine(result));
    }
  }
}
