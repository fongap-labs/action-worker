// Zero-dependency refresher for README endpoint badge state.
// Reads the real workflow state of every registered repository branch, maps it
// through the central semantics, and commits only changed JSON documents to the
// aw-state data branch. It never edits repository README files, so dynamic CI
// colors update without touching protected branches.
//
// Required environment for a real run:
//   AW_ACTIONS_READ_TOKEN  App token with Actions: read on registered repositories
//   AW_STATE_WRITE_TOKEN   App token with Contents: write on the state repository
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildStateDocument,
  loadConfig,
  resolveSemantic,
  serializeStateDocument,
  statePath,
  targetEntries,
} from './generate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMMIT_MESSAGE = 'chore(readme-badges): refresh badge state';

export class GitHubApiError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

/** @param {number} ms */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class GitHubApi {
  /**
   * @param {string} token
   * @param {{baseUrl?: string, fetchImpl?: typeof fetch, retries?: number}} [options]
   */
  constructor(token, { baseUrl = 'https://api.github.com', fetchImpl = fetch, retries = 3 } = {}) {
    this.token = token;
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.retries = retries;
  }

  /**
   * @param {string} method
   * @param {string} endpoint
   * @param {unknown} [body]
   * @returns {Promise<any>}
   */
  async request(method, endpoint, body) {
    const url = endpoint.startsWith('http') ? endpoint : `${this.baseUrl}${endpoint}`;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await this.fetchImpl(url, {
          method,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${this.token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'fongap-labs-readme-badges',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (response.status === 404) return null;
        if (!response.ok) {
          const text = await response.text();
          throw new GitHubApiError(response.status, `${method} ${url}: ${response.status} ${text.slice(0, 300)}`);
        }
        if (response.status === 204) return null;
        return await response.json();
      } catch (error) {
        const retryable =
          error instanceof GitHubApiError
            ? [403, 409, 422, 429, 500, 502, 503, 504].includes(error.status)
            : error instanceof TypeError;
        if (!retryable || attempt >= this.retries) throw error;
        await delay(500 * 2 ** (attempt - 1));
      }
    }
  }

  /** @param {string} endpoint */
  get(endpoint) {
    return this.request('GET', endpoint);
  }

  /** @param {string} endpoint @param {unknown} body */
  post(endpoint, body) {
    return this.request('POST', endpoint, body);
  }
}

/**
 * Latest run of one workflow on one branch, resolved to a semantic.
 * Returns null when the real state could not be read, so the caller can keep
 * the previous valid state instead of flapping to unknown.
 * @param {GitHubApi} api
 * @param {string} org
 * @param {string} repo
 * @param {string} workflow
 * @param {string} ref
 * @param {Record<string, string>} statusSemantics
 * @returns {Promise<import('./generate.mjs').Semantic|null>}
 */
export async function fetchSemantic(api, org, repo, workflow, ref, statusSemantics) {
  try {
    const body = await api.get(
      `/repos/${org}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(ref)}&per_page=1`,
    );
    const run = body?.workflow_runs?.[0];
    return resolveSemantic(run ? { status: run.status, conclusion: run.conclusion } : null, statusSemantics);
  } catch {
    return null;
  }
}

/**
 * Read every managed state document currently on the data branch.
 * @param {GitHubApi} api
 * @param {import('./generate.mjs').Config['registry']['state']} state
 * @returns {Promise<Map<string, {sha: string, text: string}>>}
 */
export async function readCurrentState(api, state) {
  const ref = await api.get(`/repos/${state.repository}/git/ref/heads/${state.branch}`);
  if (!ref) return new Map();
  const commit = await api.get(`/repos/${state.repository}/git/commits/${ref.object.sha}`);
  const tree = await api.get(`/repos/${state.repository}/git/trees/${commit.tree.sha}?recursive=1`);
  const current = new Map();
  for (const entry of tree?.tree ?? []) {
    if (entry.type !== 'blob' || !entry.path.startsWith(`${state.base_path}/`)) continue;
    const blob = await api.get(`/repos/${state.repository}/git/blobs/${entry.sha}`);
    if (!blob) continue;
    const text = Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    current.set(entry.path, { sha: entry.sha, text });
  }
  return current;
}

/**
 * Pure diff between desired state documents and what the branch holds.
 * A failed status read keeps the previous document; a missing one becomes unknown.
 * @param {{
 *   config: import('./generate.mjs').Config,
 *   current: Map<string, {sha: string, text: string}>,
 *   semantics: Map<string, import('./generate.mjs').Semantic|null>
 * }} input
 * @returns {{writes: Array<{path: string, text: string}>, deletes: string[]}}
 */
export function planState({ config, current, semantics }) {
  const desired = new Map();
  for (const target of targetEntries(config.registry)) {
    for (const badge of target.badges) {
      if (badge.type !== 'ci' || !badge.workflow) continue;
      const file = statePath(config.registry, target.repo, target.ref, badge.workflow);
      let semantic = semantics.get(file);
      if (semantic === null || semantic === undefined) {
        if (current.has(file)) continue;
        semantic = 'unknown';
      }
      desired.set(file, serializeStateDocument(buildStateDocument(semantic, config)));
    }
  }
  const writes = [];
  for (const [file, text] of desired) {
    if (current.get(file)?.text !== text) writes.push({ path: file, text });
  }
  const deletes = [...current.keys()].filter((file) => !desired.has(file)).sort();
  return { writes, deletes };
}

/**
 * Commit a plan as one tree update on the data branch, retrying when another
 * governance writer moved the branch in between.
 * @param {GitHubApi} api
 * @param {import('./generate.mjs').Config['registry']['state']} state
 * @param {{writes: Array<{path: string, text: string}>, deletes: string[]}} plan
 * @param {string} [message]
 * @returns {Promise<string|null>}
 */
export async function applyPlan(api, state, plan, message = COMMIT_MESSAGE) {
  if (plan.writes.length === 0 && plan.deletes.length === 0) return null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const ref = await api.get(`/repos/${state.repository}/git/ref/heads/${state.branch}`);
    const headSha = ref.object.sha;
    const head = await api.get(`/repos/${state.repository}/git/commits/${headSha}`);
    const entries = [];
    for (const write of plan.writes) {
      const blob = await api.post(`/repos/${state.repository}/git/blobs`, { content: write.text, encoding: 'utf-8' });
      entries.push({ path: write.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    for (const removed of plan.deletes) {
      entries.push({ path: removed, mode: '100644', type: 'blob', sha: null });
    }
    const tree = await api.post(`/repos/${state.repository}/git/trees`, { base_tree: head.tree.sha, tree: entries });
    const commit = await api.post(`/repos/${state.repository}/git/commits`, {
      message,
      tree: tree.sha,
      parents: [headSha],
    });
    try {
      await api.request('PATCH', `/repos/${state.repository}/git/refs/heads/${state.branch}`, {
        sha: commit.sha,
        force: false,
      });
      return commit.sha;
    } catch (error) {
      if (!(error instanceof GitHubApiError) || ![409, 422].includes(error.status) || attempt === 3) throw error;
      await delay(500 * attempt);
    }
  }
  return null;
}

/**
 * @param {{
 *   config?: import('./generate.mjs').Config,
 *   actionsApi: GitHubApi,
 *   stateApi: GitHubApi,
 *   dryRun?: boolean,
 *   log?: (line: string) => void
 * }} options
 */
export async function refresh({ config = loadConfig(), actionsApi, stateApi, dryRun = false, log = console.log }) {
  const { org, state } = config.registry;
  const semantics = new Map();
  for (const target of targetEntries(config.registry)) {
    for (const badge of target.badges) {
      if (badge.type !== 'ci' || !badge.workflow) continue;
      const file = statePath(config.registry, target.repo, target.ref, badge.workflow);
      const semantic = await fetchSemantic(
        actionsApi,
        org,
        target.repo,
        badge.workflow,
        target.ref,
        config.categories.statusSemantics,
      );
      semantics.set(file, semantic);
      log(`${target.repo}@${target.ref} ${badge.workflow}: ${semantic ?? 'unreadable (keep previous)'}`);
    }
  }
  const current = await readCurrentState(stateApi, state);
  const plan = planState({ config, current, semantics });
  log(`planned writes: ${plan.writes.length}, deletes: ${plan.deletes.length}`);
  if (dryRun) {
    log(JSON.stringify({ writes: plan.writes.map((write) => write.path), deletes: plan.deletes }, null, 2));
    return { plan, commit: null };
  }
  const commit = await applyPlan(stateApi, state, plan);
  log(commit ? `committed ${commit}` : 'no changes');
  return { plan, commit };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dryRun = process.argv.slice(2).includes('--dry-run');
  const actionsToken = process.env.AW_ACTIONS_READ_TOKEN;
  const stateToken = process.env.AW_STATE_WRITE_TOKEN;
  if (!actionsToken || (!stateToken && !dryRun)) {
    console.error('AW_ACTIONS_READ_TOKEN and AW_STATE_WRITE_TOKEN are required (state token optional with --dry-run).');
    process.exitCode = 1;
  } else {
    const result = await refresh({
      actionsApi: new GitHubApi(actionsToken),
      stateApi: new GitHubApi(stateToken ?? actionsToken),
      dryRun,
    });
    process.exitCode = result ? 0 : 1;
  }
}
