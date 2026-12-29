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
import { maintenanceLockEndpoint, stateMaintenanceIsFree } from '../../scripts/state-maintenance-contract.ts';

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
const STATE_CAS_ATTEMPTS = 5;

export class GitHubApiError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
  }
}

// A non-fast-forward response means a different writer moved the ref. Only
// that class of 422 (or a ref-update 409) should restart the state transaction;
// other 422 responses can indicate invalid input or a repository rule.
/** @param {unknown} error */
export function isRefConflict(error) {
  return error instanceof GitHubApiError &&
    (error.status === 409 ||
      (error.status === 422 && /not a fast forward|non[- ]fast[- ]forward|ref moved/i.test(error.message)));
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
    // A ref update is the CAS commit point. Retrying a rejected commit SHA
    // against a moved ref can never repair the transaction.
    const refUpdate = method === 'PATCH' && url.includes('/git/refs/heads/');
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
        if (response.status === 404 && !refUpdate) return null;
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
        if (refUpdate && error instanceof GitHubApiError &&
            (isRefConflict(error) || error.status === 422)) throw error;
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
 * @param {boolean} pushOnly
 * @returns {Promise<import('./generate.mjs').Semantic|null>}
 */
export async function fetchSemantic(api, org, repo, workflow, ref, statusSemantics, pushOnly = false) {
  try {
    const body = await api.get(
      `/repos/${org}/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(ref)}&per_page=1${pushOnly ? '&event=push' : ''}`,
    );
    // A successful empty run list means unknown; a missing/malformed
    // response means the observation failed and must retain old state.
    if (!Array.isArray(body?.workflow_runs)) return null;
    const run = body.workflow_runs[0];
    return resolveSemantic(run ? { status: run.status, conclusion: run.conclusion } : null, statusSemantics);
  } catch {
    return null;
  }
}

/**
 * Resolve the exact parent and tree of the configured data branch.
 * A missing or unreadable ref is not an empty state branch.
 * @param {GitHubApi} api
 * @param {import('./generate.mjs').Config['registry']['state']} state
 * @returns {Promise<{sha: string, treeSha: string}>}
 */
async function readStateHead(api, state) {
  const ref = await api.get(`/repos/${state.repository}/git/ref/heads/${state.branch}`);
  const sha = ref?.object?.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('State branch head is missing or invalid.');
  }
  const commit = await api.get(`/repos/${state.repository}/git/commits/${sha}`);
  const treeSha = commit?.tree?.sha;
  if (typeof treeSha !== 'string' || !/^[0-9a-f]{40}$/.test(treeSha)) {
    throw new Error('State branch tree is missing or invalid.');
  }
  return { sha, treeSha };
}

/**
 * Read every managed state document from the exact tree being compared.
 * An incomplete tree/blob read must not be mistaken for absent state.
 * @param {GitHubApi} api
 * @param {import('./generate.mjs').Config['registry']['state']} state
 * @param {{sha: string, treeSha: string}} [head]
 * @param {string} [onlyPath]
 * @returns {Promise<Map<string, {sha: string, text: string}>>}
 */
export async function readCurrentState(api, state, head, onlyPath) {
  const snapshot = head ?? await readStateHead(api, state);
  const tree = await api.get(`/repos/${state.repository}/git/trees/${snapshot.treeSha}?recursive=1`);
  if (!Array.isArray(tree?.tree) || tree.truncated !== false) {
    throw new Error('State branch tree is missing, invalid or truncated.');
  }
  const current = new Map();
  for (const entry of tree.tree) {
    if (entry.type !== 'blob' || !entry.path.startsWith(`${state.base_path}/`) ||
        (onlyPath !== undefined && entry.path !== onlyPath)) continue;
    const blob = await api.get(`/repos/${state.repository}/git/blobs/${entry.sha}`);
    if (!blob || typeof blob.content !== 'string' || !['base64', 'utf8', 'utf-8'].includes(blob.encoding)) {
      throw new Error(`State document is missing or unreadable: ${entry.path}`);
    }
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
 *   semantics: Map<string, import('./generate.mjs').Semantic|null>,
 *   onlyPath?: string
 * }} input
 * @returns {{writes: Array<{path: string, text: string}>, deletes: string[]}}
 */
export function planState({ config, current, semantics, onlyPath }) {
  const desired = new Map();
  for (const target of targetEntries(config.registry)) {
    for (const badge of target.badges) {
      if (badge.type !== 'ci' || !badge.workflow) continue;
      const file = statePath(config.registry, target.repo, target.ref, badge.workflow);
      if (onlyPath !== undefined && file !== onlyPath) continue;
      let semantic = semantics.get(file);
      if (semantic === null || semantic === undefined) {
        const previous = current.get(file);
        if (previous) {
          // Include the retained document in desired; otherwise the stale
          // document cleanup would delete the very state we meant to keep.
          desired.set(file, previous.text);
          continue;
        }
        semantic = 'unknown';
      }
      desired.set(file, serializeStateDocument(buildStateDocument(semantic, config)));
    }
  }
  const writes = [];
  for (const [file, text] of desired) {
    if (current.get(file)?.text !== text) writes.push({ path: file, text });
  }
  const deletes = onlyPath === undefined ? [...current.keys()].filter((file) => !desired.has(file)).sort() : [];
  return { writes, deletes };
}

/**
 * Commit freshly planned state as one tree update. As with the shared
 * state ledger CAS, a conflict restarts the whole read/compare transaction,
 * not just the write. The base tree and sole parent always come from the
 * same snapshot, preserving other central writers' files.
 * @param {GitHubApi} api
 * @param {import('./generate.mjs').Config['registry']['state']} state
 * @param {(head: {sha: string, treeSha: string}) => Promise<{writes: Array<{path: string, text: string}>, deletes: string[]}>} buildPlan
 * @param {{message?: string, wait?: (ms: number) => Promise<void>, log?: (line: string) => void}} [options]
 * @returns {Promise<{plan: {writes: Array<{path: string, text: string}>, deletes: string[]}, commit: string|null}>}
 */
export async function applyPlan(api, state, buildPlan, { message = COMMIT_MESSAGE, wait = delay, log = console.log } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const head = await readStateHead(api, state);
    const plan = await buildPlan(head);
    if (plan.writes.length === 0 && plan.deletes.length === 0) {
      return { plan, commit: null };
    }
    const entries = [];
    for (const write of plan.writes) {
      const blob = await api.post(`/repos/${state.repository}/git/blobs`, { content: write.text, encoding: 'utf-8' });
      entries.push({ path: write.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    for (const removed of plan.deletes) {
      entries.push({ path: removed, mode: '100644', type: 'blob', sha: null });
    }
    const tree = await api.post(`/repos/${state.repository}/git/trees`, { base_tree: head.treeSha, tree: entries });
    const commit = await api.post(`/repos/${state.repository}/git/commits`, {
      message,
      tree: tree.sha,
      parents: [head.sha],
    });
    // Same maintenance fence as encrypted state writes; the conditional
    // fast-forward remains the final commit-point guard.
    const locks = await api.get(`/${maintenanceLockEndpoint(state.repository)}`);
    if (!stateMaintenanceIsFree(locks)) {
      throw new Error('State maintenance lock is held or unreadable; retry later.');
    }
    try {
      const updated = await api.request('PATCH', `/repos/${state.repository}/git/refs/heads/${state.branch}`, {
        sha: commit.sha,
        force: false,
      });
      if (updated?.object?.sha !== commit.sha) {
        throw new Error('State ref update returned no matching commit proof.');
      }
      return { plan, commit: commit.sha };
    } catch (error) {
      if (!isRefConflict(error) || attempt >= STATE_CAS_ATTEMPTS) throw error;
      log(`state ref moved; refreshing snapshot and CI observations (CAS attempt ${attempt + 1}/${STATE_CAS_ATTEMPTS})`);
      // Bound retries and spread concurrent refreshers instead of repeatedly
      // racing on the same parent (three writer types share this branch).
      await wait(200 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100));
    }
  }
}

/**
 * @param {{
 *   config?: import('./generate.mjs').Config,
 *   actionsApi: GitHubApi,
 *   stateApi: GitHubApi,
 *   dryRun?: boolean,
 *   controlCiRef?: string,
 *   log?: (line: string) => void,
 *   wait?: (ms: number) => Promise<void>
 * }} options
 */
export async function refresh({ config = loadConfig(), actionsApi, stateApi, dryRun = false, controlCiRef, log = console.log, wait = delay }) {
  const { org, state } = config.registry;
  const controlRepo = state.repository.split('/')[1] ?? '';
  if (!controlRepo) throw new Error('Control repository identity is missing.');
  // A scoped wake is valid only for one existing registered control CI badge.
  // Other documents and retired badges are not touched in this narrow run.
  const matches = targetEntries(config.registry).filter((target) =>
    target.repo === controlRepo && target.ref === controlCiRef &&
    target.badges.some((badge) => badge.type === 'ci' && badge.workflow === 'validate-ci.yml'));
  if (controlCiRef !== undefined && matches.length !== 1) throw new Error('Control CI badge scope is not registered.');
  const onlyPath = controlCiRef === undefined ? undefined :
    statePath(config.registry, controlRepo, controlCiRef, 'validate-ci.yml');
  /** @param {{sha: string, treeSha: string}} head */
  const buildPlan = async (head) => {
    const current = await readCurrentState(stateApi, state, head, onlyPath);
    const semantics = new Map();
    // Observe CI after reading the snapshot, on every CAS attempt. In
    // particular, do not overwrite a newer badge value using an earlier
    // observation when another refresher moved the ref.
    for (const target of targetEntries(config.registry)) {
      for (const badge of target.badges) {
        if (badge.type !== 'ci' || !badge.workflow) continue;
        const file = statePath(config.registry, target.repo, target.ref, badge.workflow);
        if (onlyPath !== undefined && file !== onlyPath) continue;
        const semantic = await fetchSemantic(
          actionsApi,
          org,
          target.repo,
          badge.workflow,
          target.ref,
          config.categories.statusSemantics,
          target.repo === controlRepo && badge.workflow === 'validate-ci.yml',
        );
        semantics.set(file, semantic);
        log(`${target.repo}@${target.ref} ${badge.workflow}: ${semantic ?? 'unreadable (keep previous)'}`);
      }
    }
    const plan = planState({ config, current, semantics, onlyPath });
    log(`planned writes: ${plan.writes.length}, deletes: ${plan.deletes.length}`);
    return plan;
  };
  if (dryRun) {
    const plan = await buildPlan(await readStateHead(stateApi, state));
    log(JSON.stringify({ writes: plan.writes.map((write) => write.path), deletes: plan.deletes }, null, 2));
    return { plan, commit: null };
  }
  const result = await applyPlan(stateApi, state, buildPlan, { log, wait });
  log(result.commit ? `committed ${result.commit}` : 'no changes');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const scoped = args.includes('--control-ci-only');
  if (args.some((arg) => !['--dry-run', '--control-ci-only'].includes(arg))) throw new Error('Unsupported badge refresh argument.');
  const config = loadConfig();
  const controlCiRef = scoped ? process.env.AW_BADGE_REF : undefined;
  if (scoped && (process.env.GITHUB_REPOSITORY !== config.registry.state.repository || !controlCiRef)) {
    throw new Error('Scoped badge refresh requires the registered control repository and branch.');
  }
  const actionsToken = process.env.AW_ACTIONS_READ_TOKEN;
  const stateToken = process.env.AW_STATE_WRITE_TOKEN;
  if (!actionsToken || (!stateToken && !dryRun)) {
    console.error('AW_ACTIONS_READ_TOKEN and AW_STATE_WRITE_TOKEN are required (state token optional with --dry-run).');
    process.exitCode = 1;
  } else {
    const result = await refresh({
      config,
      actionsApi: new GitHubApi(actionsToken),
      stateApi: new GitHubApi(stateToken ?? actionsToken),
      dryRun,
      controlCiRef,
    });
    process.exitCode = result ? 0 : 1;
  }
}
